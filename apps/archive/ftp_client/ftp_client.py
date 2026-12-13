#!/usr/bin/env python3
"""
ftp_client - web file manager for router storage plus an FTP/FTPS client.

* Files live in the app's own tmp/files folder on the router.
* Anyone who can reach the web UI can upload and download over plain HTTP
  (browser, or curl: curl -T file http://router:port/files/name).
* The UI can also connect to a remote FTP/FTPS server, browse it, and copy
  files between the server and router storage.

The port comes from cp.start_web_server(): appdata "ftp_client_web_port" when
set, otherwise the first free port from 8000.
"""

import calendar
import configparser
import errno
import ftplib
import hmac
import http.server
import json
import os
import re
import shutil
import ssl
import sys
import threading
import time
import uuid
from base64 import b64decode
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, quote, unquote, urlsplit

import cp

APP_NAME = 'ftp_client'
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')
STORAGE_DIR = os.path.join(_SCRIPT_DIR, 'tmp', 'files')

CHUNK = 64 * 1024
FTP_TIMEOUT = 30
MAX_JOBS_KEPT = 50
MAX_PARALLEL_JOBS = 2
DEFAULT_MIN_FREE_MB = 20

# Appdata field names (all optional)
FIELD_SERVERS = 'ftp_client_servers'
FIELD_WEB_USER = 'ftp_client_web_user'
FIELD_WEB_PASSWORD = 'ftp_client_web_password'
FIELD_MIN_FREE = 'ftp_client_min_free_mb'

# Settings loaded once at start (changing appdata restarts the app anyway)
WEB_PORT = None  # type: Optional[int]
MIN_FREE_BYTES = DEFAULT_MIN_FREE_MB * 1024 * 1024
WEB_USER = ''
WEB_PASSWORD = ''
PROFILES = []  # type: List[Dict[str, Any]]

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.json': 'application/json',
}


class ApiError(Exception):
    """An error to report to the client as JSON with an HTTP status."""

    def __init__(self, status: int, message: str):
        Exception.__init__(self, message)
        self.status = status
        self.message = message


class Cancelled(Exception):
    """Raised inside a transfer callback when the user cancels the job."""


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------

def _read_package_ini() -> Tuple[str, str]:
    """Return (app_name, 'major.minor.patch') from package.ini."""
    app_name, version = APP_NAME, '0.0.0'
    try:
        config = configparser.ConfigParser()
        config.read(os.path.join(_SCRIPT_DIR, 'package.ini'))
        for section in config.sections():
            app_name = section
            version = '{}.{}.{}'.format(
                config.get(section, 'version_major', fallback='0'),
                config.get(section, 'version_minor', fallback='0'),
                config.get(section, 'version_patch', fallback='0'))
            break
    except Exception as e:
        cp.log('Could not read package.ini: {}'.format(e))
    return app_name, version


def _clean_profile(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Validate and normalise one saved server profile. None if unusable."""
    try:
        name = str(raw.get('name', '')).strip()
        host = str(raw.get('host', '')).strip()
        if not name or not host:
            return None
        port = int(raw.get('port') or 21)
        if not 1 <= port <= 65535:
            return None
        return {
            'name': name[:60],
            'host': host,
            'port': port,
            'user': str(raw.get('user', '')),
            'password': str(raw.get('password', '')),
            'tls': bool(raw.get('tls', False)),
            'verify': bool(raw.get('verify', True)),
            'passive': bool(raw.get('passive', True)),
        }
    except Exception:
        return None


def load_settings() -> None:
    """Read optional appdata fields into module globals."""
    global MIN_FREE_BYTES, WEB_USER, WEB_PASSWORD, PROFILES
    try:
        value = cp.get_appdata(FIELD_MIN_FREE)
        if value not in (None, ''):
            MIN_FREE_BYTES = max(0, int(float(value))) * 1024 * 1024
    except Exception as e:
        cp.log('Ignoring bad {}: {}'.format(FIELD_MIN_FREE, e))
    try:
        WEB_USER = cp.get_appdata(FIELD_WEB_USER) or ''
        WEB_PASSWORD = cp.get_appdata(FIELD_WEB_PASSWORD) or ''
    except Exception as e:
        cp.log('Could not read web login settings: {}'.format(e))
    try:
        raw = cp.get_appdata(FIELD_SERVERS)
        profiles = []
        for item in (json.loads(raw) if raw else []):
            clean = _clean_profile(item)
            if clean:
                profiles.append(clean)
        PROFILES = profiles
    except Exception as e:
        cp.log('Ignoring bad {}: {}'.format(FIELD_SERVERS, e))


def save_profiles(profiles: List[Dict[str, Any]]) -> None:
    """Persist server profiles to appdata (deletes the field when empty)."""
    global PROFILES
    PROFILES = profiles
    if profiles:
        cp.put_appdata(FIELD_SERVERS, json.dumps(profiles, separators=(',', ':')))
    else:
        cp.delete_appdata(FIELD_SERVERS)


# ---------------------------------------------------------------------------
# Local storage helpers
# ---------------------------------------------------------------------------

def _valid_name(name: str) -> bool:
    """True if name is a safe single path component."""
    if not name or name in ('.', '..') or len(name) > 200:
        return False
    if any(c in name for c in ('/', '\\', '\0', '\r', '\n')):
        return False
    return not name.endswith('.part')


def resolve_local(rel: str) -> Tuple[str, str]:
    """Map a client path to (absolute path, clean relative path).

    Raises ApiError(400) if it would leave the storage folder.
    """
    parts = [p for p in (rel or '').replace('\\', '/').split('/') if p not in ('', '.')]
    for p in parts:
        if p == '..' or '\0' in p:
            raise ApiError(400, 'Invalid path')
    full = os.path.join(STORAGE_DIR, *parts) if parts else STORAGE_DIR
    root = os.path.realpath(STORAGE_DIR)
    real = os.path.realpath(full)
    if real != root and not real.startswith(root + os.sep):
        raise ApiError(400, 'Invalid path')
    return full, '/'.join(parts)


def disk_space() -> Dict[str, int]:
    """Return total/free/used bytes of the filesystem holding the storage."""
    os.makedirs(STORAGE_DIR, exist_ok=True)
    st = os.statvfs(STORAGE_DIR)
    total = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    return {'total': total, 'free': free, 'used': total - st.f_bfree * st.f_frsize}


def storage_used() -> int:
    """Total bytes of all files in the storage folder."""
    size = 0
    for base, _dirs, files in os.walk(STORAGE_DIR):
        for f in files:
            try:
                size += os.path.getsize(os.path.join(base, f))
            except OSError:
                pass
    return size


def check_space(needed: int, replacing: int = 0) -> None:
    """Raise ApiError(507) unless `needed` bytes fit while keeping the reserve."""
    free = disk_space()['free'] + replacing
    if needed + MIN_FREE_BYTES > free:
        raise ApiError(507, 'Not enough free space ({} MB free, {} MB kept in reserve)'.format(
            max(0, free) // (1024 * 1024), MIN_FREE_BYTES // (1024 * 1024)))


def list_local(rel: str) -> Dict[str, Any]:
    """List one storage folder."""
    full, clean = resolve_local(rel)
    if not os.path.isdir(full):
        raise ApiError(404, 'Folder not found')
    entries = []
    with os.scandir(full) as it:
        for e in it:
            if e.name.endswith('.part'):
                continue  # upload still in progress
            try:
                st = e.stat()
                entries.append({
                    'name': e.name,
                    'type': 'dir' if e.is_dir() else 'file',
                    'size': 0 if e.is_dir() else st.st_size,
                    'mtime': int(st.st_mtime),
                })
            except OSError:
                continue
    entries.sort(key=lambda x: (x['type'] != 'dir', x['name'].lower()))
    space = disk_space()
    return {
        'path': clean,
        'entries': entries,
        'space': space,
        'stored': storage_used(),
        'reserve': MIN_FREE_BYTES,
    }


# ---------------------------------------------------------------------------
# FTP client
# ---------------------------------------------------------------------------

class FtpSession:
    """Remembered connection settings (shared by everyone using the UI)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.params = None  # type: Optional[Dict[str, Any]]

    def get(self) -> Dict[str, Any]:
        with self.lock:
            if not self.params:
                raise ApiError(409, 'Not connected to an FTP server')
            return dict(self.params)

    def set(self, params: Optional[Dict[str, Any]]) -> None:
        with self.lock:
            self.params = params


SESSION = FtpSession()


def ftp_open(params: Dict[str, Any]) -> ftplib.FTP:
    """Open and log in an FTP or explicit-FTPS connection."""
    if params.get('tls'):
        if params.get('verify', True):
            ctx = ssl.create_default_context()
        else:
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        ftp = ftplib.FTP_TLS(context=ctx, timeout=FTP_TIMEOUT)  # type: ftplib.FTP
    else:
        ftp = ftplib.FTP(timeout=FTP_TIMEOUT)
    ftp.encoding = 'utf-8'
    try:
        ftp.connect(params['host'], int(params.get('port') or 21))
        user = params.get('user') or 'anonymous'
        password = params.get('password') or ('anonymous@' if user == 'anonymous' else '')
        ftp.login(user, password)
        if params.get('tls'):
            ftp.prot_p()
        ftp.set_pasv(bool(params.get('passive', True)))
    except Exception:
        try:
            ftp.close()
        except Exception:
            pass
        raise
    return ftp


def ftp_error_text(exc: Exception) -> str:
    """Short, user-facing text for an FTP/network exception."""
    if isinstance(exc, ssl.SSLCertVerificationError):
        return 'Certificate check failed: {}. Untick "Verify certificate" for a self-signed server.'.format(
            getattr(exc, 'verify_message', exc))
    if isinstance(exc, ftplib.error_perm) or isinstance(exc, ftplib.Error):
        return str(exc)
    if isinstance(exc, OSError):
        return exc.strerror or str(exc)
    return str(exc)


_UNIX_LS = re.compile(
    r'^([\-dl])[rwxsStT\-]{9}[+@.]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+'
    r'(\w{3}\s+\d+\s+(?:\d{4}|\d\d:\d\d))\s+(.+)$')


def _parse_mlsd_time(value: str) -> int:
    try:
        return calendar.timegm(time.strptime(value[:14], '%Y%m%d%H%M%S'))
    except Exception:
        return 0


def _parse_ls_time(value: str) -> int:
    try:
        now = time.gmtime()
        parts = value.split()
        if ':' in parts[2]:
            t = time.strptime('{} {} {} {}'.format(parts[0], parts[1], now.tm_year, parts[2]),
                              '%b %d %Y %H:%M')
            ts = calendar.timegm(t)
            if ts > time.time() + 86400:  # a date "in the future" is last year's
                t = time.strptime('{} {} {} {}'.format(parts[0], parts[1], now.tm_year - 1,
                                                       parts[2]), '%b %d %Y %H:%M')
                ts = calendar.timegm(t)
            return ts
        return calendar.timegm(time.strptime(value, '%b %d %Y'))
    except Exception:
        return 0


def ftp_list(ftp: ftplib.FTP, path: str) -> Tuple[str, List[Dict[str, Any]]]:
    """Change to `path` and return (absolute cwd, entries)."""
    if path:
        ftp.cwd(path)
    cwd = ftp.pwd()
    entries = []  # type: List[Dict[str, Any]]
    try:
        for name, facts in ftp.mlsd(facts=['type', 'size', 'modify']):
            kind = facts.get('type', '').lower()
            if kind in ('cdir', 'pdir') or name in ('.', '..'):
                continue
            entries.append({
                'name': name,
                'type': 'dir' if kind == 'dir' else 'file',
                'size': int(facts.get('size') or 0) if kind != 'dir' else 0,
                'mtime': _parse_mlsd_time(facts.get('modify', '')),
            })
    except (ftplib.error_perm, ftplib.error_reply):
        # Server has no MLSD: fall back to parsing a Unix-style LIST
        entries = []
        lines = []  # type: List[str]
        ftp.retrlines('LIST', lines.append)
        for line in lines:
            m = _UNIX_LS.match(line.strip())
            if not m:
                continue
            kind, size, when, name = m.groups()
            if kind == 'l':
                name = name.split(' -> ')[0]
            if name in ('.', '..'):
                continue
            entries.append({
                'name': name,
                'type': 'dir' if kind in ('d', 'l') else 'file',
                'size': int(size) if kind == '-' else 0,
                'mtime': _parse_ls_time(when),
            })
    entries.sort(key=lambda x: (x['type'] != 'dir', x['name'].lower()))
    return cwd, entries


# ---------------------------------------------------------------------------
# Background transfers (router storage <-> FTP server)
# ---------------------------------------------------------------------------

JOBS = {}  # type: Dict[str, Dict[str, Any]]
JOBS_LOCK = threading.Lock()
_JOB_SLOTS = threading.Semaphore(MAX_PARALLEL_JOBS)
_CANCEL = {}  # type: Dict[str, threading.Event]


def _trim_jobs() -> None:
    """Forget the oldest finished jobs (call with JOBS_LOCK held)."""
    finished = [j for j in JOBS.values() if j['state'] in ('done', 'error', 'cancelled')]
    finished.sort(key=lambda j: j['created'])
    while len(JOBS) > MAX_JOBS_KEPT and finished:
        old = finished.pop(0)
        JOBS.pop(old['id'], None)
        _CANCEL.pop(old['id'], None)


def start_job(kind: str, params: Dict[str, Any], remote_path: str, local_rel: str) -> Dict[str, Any]:
    """Queue a download (server -> router) or upload (router -> server)."""
    job = {
        'id': uuid.uuid4().hex[:10],
        'kind': kind,
        'name': remote_path.rsplit('/', 1)[-1] or remote_path,
        'server': '{}:{}'.format(params['host'], params.get('port') or 21),
        'remote': remote_path,
        'local': local_rel,
        'done': 0,
        'total': 0,
        'state': 'queued',
        'error': '',
        'created': time.time(),
        'started': 0.0,
        'finished': 0.0,
    }
    with JOBS_LOCK:
        JOBS[job['id']] = job
        _CANCEL[job['id']] = threading.Event()
        _trim_jobs()
    threading.Thread(target=_run_job, args=(job['id'], params), daemon=True).start()
    return job


def _run_job(job_id: str, params: Dict[str, Any]) -> None:
    job = JOBS[job_id]
    cancel = _CANCEL[job_id]
    _JOB_SLOTS.acquire()
    ftp = None
    part = None
    try:
        if cancel.is_set():
            raise Cancelled()
        job['state'] = 'running'
        job['started'] = time.time()
        ftp = ftp_open(params)
        if job['kind'] == 'download':
            part = _do_download(job, ftp, cancel)
        else:
            _do_upload(job, ftp, cancel)
        job['state'] = 'done'
        cp.log('FTP {} finished: {}'.format(job['kind'], job['name']))
    except Cancelled:
        job['state'] = 'cancelled'
        job['error'] = 'Cancelled'
    except ApiError as e:
        job['state'] = 'error'
        job['error'] = e.message
    except Exception as e:
        job['state'] = 'error'
        job['error'] = ftp_error_text(e)
        cp.log('FTP {} failed for {}: {}'.format(job['kind'], job['name'], job['error']))
    finally:
        job['finished'] = time.time()
        if job['state'] != 'done':
            part = part or job.get('_part')
            if part:
                try:
                    os.remove(part)
                except OSError:
                    pass
        job.pop('_part', None)
        if ftp is not None:
            try:
                ftp.close()  # close, not quit(): an aborted transfer leaves it unusable
            except Exception:
                pass
        _JOB_SLOTS.release()


def _do_download(job: Dict[str, Any], ftp: ftplib.FTP, cancel: threading.Event) -> str:
    remote = job['remote']
    directory, _, name = remote.rpartition('/')
    if not _valid_name(name):
        raise ApiError(400, 'Cannot store a file named "{}"'.format(name))
    if directory:
        ftp.cwd(directory)
    try:
        ftp.voidcmd('TYPE I')
        job['total'] = ftp.size(name) or 0
    except Exception:
        job['total'] = 0  # SIZE is optional
    dest_dir, _ = resolve_local(job['local'])
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, name)
    if os.path.isdir(dest):
        raise ApiError(409, 'A folder named "{}" already exists here'.format(name))
    replacing = os.path.getsize(dest) if os.path.isfile(dest) else 0
    check_space(job['total'], replacing)
    part = '{}.{}.part'.format(dest, uuid.uuid4().hex[:8])
    job['_part'] = part

    with open(part, 'wb') as fh:
        def on_data(chunk: bytes) -> None:
            if cancel.is_set():
                raise Cancelled()
            fh.write(chunk)
            before = job['done']
            job['done'] += len(chunk)
            if job['done'] // (16 * 1024 * 1024) != before // (16 * 1024 * 1024):
                # SIZE is optional, so re-check the reserve every 16 MB
                if disk_space()['free'] < MIN_FREE_BYTES // 2:
                    raise ApiError(507, 'Ran out of free space')
        ftp.retrbinary('RETR ' + name, on_data, blocksize=CHUNK)
    os.replace(part, dest)
    job.pop('_part', None)
    return part


def _do_upload(job: Dict[str, Any], ftp: ftplib.FTP, cancel: threading.Event) -> None:
    src, clean = resolve_local(job['local'])
    if not os.path.isfile(src):
        raise ApiError(404, 'File not found on the router')
    job['total'] = os.path.getsize(src)
    directory = job['remote'].rpartition('/')[0]
    name = job['remote'].rpartition('/')[2]
    if directory:
        ftp.cwd(directory)

    def on_sent(block: bytes) -> None:
        if cancel.is_set():
            raise Cancelled()
        job['done'] += len(block)

    with open(src, 'rb') as fh:
        ftp.storbinary('STOR ' + name, fh, blocksize=CHUNK, callback=on_sent)


def public_job(job: Dict[str, Any]) -> Dict[str, Any]:
    """Job fields safe to send to the browser, with a transfer rate."""
    out = {k: v for k, v in job.items() if not k.startswith('_')}
    elapsed = (job['finished'] or time.time()) - job['started'] if job['started'] else 0
    out['rate'] = int(job['done'] / elapsed) if elapsed > 0.5 else 0
    return out


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------

class AppRequestHandler(http.server.BaseHTTPRequestHandler):
    """Static files, the JSON API, and raw file upload/download under /files/."""

    protocol_version = 'HTTP/1.1'
    server_version = 'ftp_client'

    # -- plumbing ----------------------------------------------------------

    def log_message(self, format, *args):  # noqa: A002 (name fixed by base class)
        pass  # per-request logging would flood the router log during polling

    def _send_bytes(self, status: int, body: bytes, ctype: str,
                    extra: Optional[Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)
        self.close_connection = True

    def _json(self, data: Any, status: int = 200) -> None:
        self._send_bytes(status, json.dumps(data).encode('utf-8'),
                         'application/json; charset=utf-8')

    def _body_json(self) -> Dict[str, Any]:
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            raise ApiError(400, 'Bad Content-Length')
        if length > 1024 * 1024:
            raise ApiError(413, 'Request too large')
        if not length:
            return {}
        try:
            data = json.loads(self.rfile.read(length).decode('utf-8'))
        except Exception:
            raise ApiError(400, 'Invalid JSON')
        if not isinstance(data, dict):
            raise ApiError(400, 'Invalid JSON')
        return data

    def _authorized(self) -> bool:
        """HTTP Basic check, only when a web login is set in appdata."""
        if not WEB_USER and not WEB_PASSWORD:
            return True
        header = self.headers.get('Authorization', '')
        if header.lower().startswith('basic '):
            try:
                user, _, password = b64decode(header[6:]).decode('utf-8').partition(':')
                ok_user = hmac.compare_digest(user.encode(), WEB_USER.encode())
                ok_pass = hmac.compare_digest(password.encode(), WEB_PASSWORD.encode())
                if ok_user and ok_pass:
                    return True
            except Exception:
                pass
        self._send_bytes(401, b'Login required', 'text/plain; charset=utf-8',
                         {'WWW-Authenticate': 'Basic realm="ftp_client", charset="UTF-8"'})
        return False

    def _dispatch(self, routes) -> None:
        """Common entry point: auth, routing, and uniform error handling."""
        try:
            if not self._authorized():
                return
            split = urlsplit(self.path)
            path = unquote(split.path)
            query = {k: v[0] for k, v in parse_qs(split.query, keep_blank_values=True).items()}
            for prefix, exact, handler in routes:
                if (exact and path == prefix) or (not exact and path.startswith(prefix)):
                    handler(path, query)
                    return
            self._json({'error': 'Not found'}, 404)
        except ApiError as e:
            self._error(e.status, e.message)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception as e:
            cp.log('Request error on {} {}: {}'.format(self.command, self.path, e))
            self._error(500, 'Internal error: {}'.format(e))

    def _error(self, status: int, message: str) -> None:
        try:
            self._json({'error': message}, status)
        except Exception:
            self.close_connection = True

    # -- verbs -------------------------------------------------------------

    def do_GET(self):
        self._dispatch([
            ('/api/files', True, self._api_list),
            ('/api/info', True, self._api_info),
            ('/api/help', True, self._api_help),
            ('/api/ftp/state', True, self._api_ftp_state),
            ('/api/ftp/list', True, self._api_ftp_list),
            ('/api/jobs', True, self._api_jobs),
            ('/files/', False, self._file_download),
            ('/static/', False, self._static),
            ('/', True, lambda p, q: self._page()),
            ('/index.html', True, lambda p, q: self._page()),
        ])

    do_HEAD = do_GET

    def do_PUT(self):
        self._dispatch([('/files/', False, self._file_upload)])

    def do_POST(self):
        self._dispatch([
            ('/api/mkdir', True, self._api_mkdir),
            ('/api/rename', True, self._api_rename),
            ('/api/ftp/connect', True, self._api_ftp_connect),
            ('/api/ftp/disconnect', True, self._api_ftp_disconnect),
            ('/api/ftp/profile', True, self._api_profile_save),
            ('/api/ftp/profile/delete', True, self._api_profile_delete),
            ('/api/ftp/download', True, self._api_ftp_download),
            ('/api/ftp/upload', True, self._api_ftp_upload),
            ('/api/ftp/mkdir', True, self._api_ftp_mkdir),
            ('/api/ftp/delete', True, self._api_ftp_delete),
            ('/api/jobs/cancel', True, self._api_job_cancel),
            ('/api/jobs/clear', True, self._api_jobs_clear),
        ])

    def do_DELETE(self):
        self._dispatch([('/files/', False, self._file_delete)])

    # -- static / page -----------------------------------------------------

    def _page(self) -> None:
        self._serve_disk(os.path.join(_SCRIPT_DIR, 'index.html'), 'text/html; charset=utf-8')

    def _static(self, path: str, query: Dict[str, str]) -> None:
        rel = path[len('/static/'):]
        full = os.path.realpath(os.path.join(_STATIC_DIR, rel))
        if not full.startswith(os.path.realpath(_STATIC_DIR) + os.sep) or not os.path.isfile(full):
            raise ApiError(404, 'Not found')
        ctype = _MIME_TYPES.get(os.path.splitext(full)[1].lower(), 'application/octet-stream')
        self._serve_disk(full, ctype)

    def _serve_disk(self, full: str, ctype: str) -> None:
        try:
            with open(full, 'rb') as f:
                body = f.read()
        except OSError:
            raise ApiError(404, 'Not found')
        self._send_bytes(200, body, ctype)

    # -- info / help -------------------------------------------------------

    def _api_help(self, path, query) -> None:
        text = 'Help documentation not available.'
        for candidate in (os.path.join(_SCRIPT_DIR, 'readme.md'), '/app/readme.md'):
            try:
                with open(candidate, 'r', encoding='utf-8') as f:
                    text = f.read()
                break
            except OSError:
                continue
        self._send_bytes(200, text.encode('utf-8'), 'text/plain; charset=utf-8')

    def _api_info(self, path, query) -> None:
        _, version = _read_package_ini()
        info = {
            'router_model': 'N/A', 'serial_number': 'N/A', 'mac_address': 'N/A',
            'firmware_version': 'N/A', 'app_version': version, 'web_port': WEB_PORT,
            'login_required': bool(WEB_USER or WEB_PASSWORD),
        }
        for key, api in (('router_model', 'status/product_info/product_name'),
                         ('serial_number', 'status/product_info/manufacturing/serial_num'),
                         ('mac_address', 'status/product_info/mac0')):
            try:
                value = cp.get(api)
                if value:
                    info[key] = str(value)
            except Exception:
                pass
        try:
            parts = [cp.get('status/fw_info/' + k) for k in
                     ('major_version', 'minor_version', 'patch_version')]
            if parts[0] is not None and parts[1] is not None:
                info['firmware_version'] = '.'.join(str(p) for p in parts if p is not None)
        except Exception:
            pass
        self._json(info)

    # -- local files -------------------------------------------------------

    def _api_list(self, path, query) -> None:
        self._json(list_local(query.get('path', '')))

    def _file_download(self, path: str, query: Dict[str, str]) -> None:
        full, clean = resolve_local(path[len('/files/'):])
        if not clean or not os.path.isfile(full):
            raise ApiError(404, 'File not found')
        name = os.path.basename(full)
        size = os.path.getsize(full)
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(size))
        self.send_header('Content-Disposition', 'attachment; filename="{}"; filename*=UTF-8\'\'{}'.format(
            re.sub(r'[^\x20-\x7e]|["\\]', '_', name), quote(name)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        if self.command == 'HEAD':
            return
        with open(full, 'rb') as f:
            while True:
                chunk = f.read(CHUNK)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _file_upload(self, path: str, query: Dict[str, str]) -> None:
        full, clean = resolve_local(path[len('/files/'):])
        if not clean:
            raise ApiError(400, 'File name missing')
        name = clean.rsplit('/', 1)[-1]
        if not _valid_name(name):
            raise ApiError(400, 'Invalid file name "{}"'.format(name))
        if self.headers.get('Transfer-Encoding', '').lower() == 'chunked':
            raise ApiError(411, 'Content-Length required (chunked uploads are not supported)')
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            raise ApiError(411, 'Content-Length required')
        if length < 0:
            raise ApiError(400, 'Bad Content-Length')
        if os.path.isdir(full):
            raise ApiError(409, 'A folder with that name exists')
        if query.get('overwrite') == '0' and os.path.exists(full):
            raise ApiError(409, 'File already exists')
        replacing = os.path.getsize(full) if os.path.isfile(full) else 0
        check_space(length, replacing)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        part = '{}.{}.part'.format(full, uuid.uuid4().hex[:8])
        received = 0
        try:
            with open(part, 'wb') as fh:
                while received < length:
                    chunk = self.rfile.read(min(CHUNK, length - received))
                    if not chunk:
                        break
                    fh.write(chunk)
                    received += len(chunk)
            if received != length:
                raise ApiError(400, 'Upload interrupted ({} of {} bytes)'.format(received, length))
            os.replace(part, full)
        except OSError as e:
            if e.errno == errno.ENOSPC:
                raise ApiError(507, 'Ran out of free space')
            raise
        finally:
            if os.path.exists(part):
                try:
                    os.remove(part)
                except OSError:
                    pass
        cp.log('Uploaded {} ({} bytes)'.format(clean, received))
        self._json({'ok': True, 'path': clean, 'size': received}, 201)

    def _file_delete(self, path: str, query: Dict[str, str]) -> None:
        full, clean = resolve_local(path[len('/files/'):])
        if not clean:
            raise ApiError(400, 'Refusing to delete the storage root')
        if os.path.isdir(full) and not os.path.islink(full):
            shutil.rmtree(full)
        elif os.path.exists(full):
            os.remove(full)
        else:
            raise ApiError(404, 'Not found')
        cp.log('Deleted {}'.format(clean))
        self._json({'ok': True})

    def _api_mkdir(self, path, query) -> None:
        data = self._body_json()
        parent, clean_parent = resolve_local(str(data.get('path', '')))
        name = str(data.get('name', '')).strip()
        if not _valid_name(name):
            raise ApiError(400, 'Invalid folder name')
        if not os.path.isdir(parent):
            raise ApiError(404, 'Folder not found')
        target = os.path.join(parent, name)
        if os.path.exists(target):
            raise ApiError(409, 'Already exists')
        os.makedirs(target)
        self._json({'ok': True})

    def _api_rename(self, path, query) -> None:
        data = self._body_json()
        src, clean = resolve_local(str(data.get('path', '')))
        new_name = str(data.get('name', '')).strip()
        if not clean or not os.path.exists(src):
            raise ApiError(404, 'Not found')
        if not _valid_name(new_name):
            raise ApiError(400, 'Invalid name')
        dest = os.path.join(os.path.dirname(src), new_name)
        if os.path.exists(dest):
            raise ApiError(409, '"{}" already exists'.format(new_name))
        os.rename(src, dest)
        self._json({'ok': True})

    # -- FTP ---------------------------------------------------------------

    def _api_ftp_state(self, path, query) -> None:
        try:
            p = SESSION.get()
            connected = {'host': p['host'], 'port': p['port'], 'user': p['user'],
                         'profile': p.get('profile', '')}
        except ApiError:
            connected = None
        profiles = [{k: v for k, v in pr.items() if k != 'password'}
                    for pr in PROFILES]
        for pr, full in zip(profiles, PROFILES):
            pr['has_password'] = bool(full.get('password'))
        self._json({'connected': connected, 'profiles': profiles})

    def _connection_from_request(self, data: Dict[str, Any]) -> Dict[str, Any]:
        """Build connection params from the form, filling a saved password."""
        saved = None
        profile_name = str(data.get('profile', '')).strip()
        if profile_name:
            saved = next((p for p in PROFILES if p['name'] == profile_name), None)
        params = {
            'host': str(data.get('host', '')).strip(),
            'user': str(data.get('user', '')),
            'password': str(data.get('password', '')),
            'tls': bool(data.get('tls', False)),
            'verify': bool(data.get('verify', True)),
            'passive': bool(data.get('passive', True)),
            'profile': profile_name,
        }
        try:
            params['port'] = int(data.get('port') or 21)
        except (TypeError, ValueError):
            raise ApiError(400, 'Port must be a number')
        if not params['host']:
            raise ApiError(400, 'Server address is required')
        if not 1 <= params['port'] <= 65535:
            raise ApiError(400, 'Port must be 1-65535')
        if not params['password'] and saved and saved['host'] == params['host'] \
                and saved['user'] == params['user']:
            params['password'] = saved['password']
        return params

    def _api_ftp_connect(self, path, query) -> None:
        data = self._body_json()
        params = self._connection_from_request(data)
        try:
            ftp = ftp_open(params)
        except Exception as e:
            raise ApiError(502, ftp_error_text(e))
        try:
            start = str(data.get('path', '') or '')
            try:
                cwd, entries = ftp_list(ftp, start)
            except Exception:
                cwd, entries = ftp_list(ftp, '')  # remembered folder may be gone
            welcome = ftp.getwelcome()
        except Exception as e:
            raise ApiError(502, ftp_error_text(e))
        finally:
            try:
                ftp.close()
            except Exception:
                pass
        SESSION.set(params)
        cp.log('Connected to FTP server {}:{}'.format(params['host'], params['port']))
        self._json({'ok': True, 'path': cwd, 'entries': entries, 'welcome': welcome})

    def _api_ftp_disconnect(self, path, query) -> None:
        SESSION.set(None)
        self._json({'ok': True})

    def _with_ftp(self, fn):
        """Run fn(ftp) on a fresh connection to the current server."""
        params = SESSION.get()
        try:
            ftp = ftp_open(params)
        except Exception as e:
            raise ApiError(502, ftp_error_text(e))
        try:
            return fn(ftp)
        except ApiError:
            raise
        except Exception as e:
            raise ApiError(502, ftp_error_text(e))
        finally:
            try:
                ftp.close()
            except Exception:
                pass

    def _api_ftp_list(self, path, query) -> None:
        remote = query.get('path', '')
        cwd, entries = self._with_ftp(lambda ftp: ftp_list(ftp, remote))
        self._json({'path': cwd, 'entries': entries})

    def _api_ftp_mkdir(self, path, query) -> None:
        data = self._body_json()
        name = str(data.get('name', '')).strip()
        if not name or '/' in name:
            raise ApiError(400, 'Invalid folder name')
        directory = str(data.get('path', ''))

        def run(ftp):
            if directory:
                ftp.cwd(directory)
            ftp.mkd(name)
        self._with_ftp(run)
        self._json({'ok': True})

    def _api_ftp_delete(self, path, query) -> None:
        data = self._body_json()
        remote = str(data.get('path', ''))
        if not remote or remote == '/':
            raise ApiError(400, 'Invalid path')

        def run(ftp):
            if data.get('type') == 'dir':
                ftp.rmd(remote)
            else:
                ftp.delete(remote)
        self._with_ftp(run)
        self._json({'ok': True})

    def _api_ftp_download(self, path, query) -> None:
        data = self._body_json()
        remote = str(data.get('remote', ''))
        if not remote or remote.endswith('/'):
            raise ApiError(400, 'Remote file path required')
        _, clean = resolve_local(str(data.get('local', '')))
        job = start_job('download', SESSION.get(), remote, clean)
        self._json({'ok': True, 'job': public_job(job)}, 202)

    def _api_ftp_upload(self, path, query) -> None:
        data = self._body_json()
        local = str(data.get('local', ''))
        full, clean = resolve_local(local)
        if not clean or not os.path.isfile(full):
            raise ApiError(404, 'File not found on the router')
        remote_dir = str(data.get('remote_dir', '')).rstrip('/')
        remote = '{}/{}'.format(remote_dir, os.path.basename(full))
        job = start_job('upload', SESSION.get(), remote, clean)
        self._json({'ok': True, 'job': public_job(job)}, 202)

    def _api_profile_save(self, path, query) -> None:
        data = self._body_json()
        params = self._connection_from_request(data)
        name = str(data.get('name', '')).strip() or params['host']
        entry = _clean_profile({
            'name': name, 'host': params['host'], 'port': params['port'],
            'user': params['user'], 'password': params['password'],
            'tls': params['tls'], 'verify': params['verify'], 'passive': params['passive'],
        })
        if not entry:
            raise ApiError(400, 'Invalid server settings')
        profiles = [p for p in PROFILES if p['name'] != entry['name']] + [entry]
        profiles.sort(key=lambda p: p['name'].lower())
        save_profiles(profiles)  # NCOS restarts SDK apps when appdata changes
        self._json({'ok': True, 'name': entry['name']})

    def _api_profile_delete(self, path, query) -> None:
        name = str(self._body_json().get('name', ''))
        if not any(p['name'] == name for p in PROFILES):
            raise ApiError(404, 'No such saved server')
        save_profiles([p for p in PROFILES if p['name'] != name])
        self._json({'ok': True})

    # -- jobs --------------------------------------------------------------

    def _api_jobs(self, path, query) -> None:
        with JOBS_LOCK:
            jobs = sorted(JOBS.values(), key=lambda j: j['created'], reverse=True)
            self._json({'jobs': [public_job(j) for j in jobs]})

    def _api_job_cancel(self, path, query) -> None:
        job_id = str(self._body_json().get('id', ''))
        event = _CANCEL.get(job_id)
        if event is None:
            raise ApiError(404, 'No such transfer')
        event.set()
        self._json({'ok': True})

    def _api_jobs_clear(self, path, query) -> None:
        with JOBS_LOCK:
            for job_id in [i for i, j in JOBS.items()
                           if j['state'] in ('done', 'error', 'cancelled')]:
                JOBS.pop(job_id, None)
                _CANCEL.pop(job_id, None)
        self._json({'ok': True})


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def _clean_stale_parts() -> None:
    """Remove half-written uploads left behind by a restart or crash."""
    for base, _dirs, files in os.walk(STORAGE_DIR):
        for f in files:
            if f.endswith('.part'):
                try:
                    os.remove(os.path.join(base, f))
                except OSError:
                    pass


def main() -> None:
    global WEB_PORT
    app_name, version = _read_package_ini()
    cp.log('Starting {} v{}...'.format(app_name, version))
    os.makedirs(STORAGE_DIR, exist_ok=True)
    _clean_stale_parts()
    load_settings()

    httpd = cp.start_web_server(AppRequestHandler)
    if httpd is None:
        sys.exit(1)  # local run only; the reason is already printed
    WEB_PORT = httpd.server_port
    space = disk_space()
    cp.log('Web UI on port {}. Storage: {} ({} MB free, {} MB reserved){}'.format(
        WEB_PORT, STORAGE_DIR, space['free'] // (1024 * 1024), MIN_FREE_BYTES // (1024 * 1024),
        ', login required' if (WEB_USER or WEB_PASSWORD) else ''))

    try:
        while True:
            time.sleep(60)
    except KeyboardInterrupt:
        httpd.shutdown()
        httpd.server_close()


if __name__ == '__main__':
    main()
