"""
FTP/FTPS client helpers for ftp_client_server.

Connects to other FTP servers, lists folders, and runs background transfers
between the router's served storage and a remote server. This module knows
nothing about the web UI or where local files live: callers pass absolute
local paths.
"""

import calendar
import ftplib
import os
import re
import ssl
import threading
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

import cp

CHUNK = 64 * 1024
FTP_TIMEOUT = 30
MAX_JOBS_KEPT = 50
MAX_PARALLEL_JOBS = 2


class ClientError(Exception):
    """A problem to show the user as-is. status is an HTTP status code."""

    def __init__(self, status: int, message: str):
        Exception.__init__(self, message)
        self.status = status
        self.message = message


class Cancelled(Exception):
    """Raised inside a transfer callback when the user cancels the job."""


# ---------------------------------------------------------------------------
# Connection
# ---------------------------------------------------------------------------

def clean_profile(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Validate connection settings. Returns None if unusable."""
    try:
        host = str(raw.get('host', '')).strip()
        if not host:
            return None
        port = int(raw.get('port') or 21)
        if not 1 <= port <= 65535:
            return None
        return {
            'name': str(raw.get('name', '')).strip()[:60],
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


class Session:
    """The server the web UI is connected to (shared by everyone using it)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.params = None  # type: Optional[Dict[str, Any]]

    def get(self) -> Dict[str, Any]:
        with self.lock:
            if not self.params:
                raise ClientError(409, 'Not connected to an FTP server.')
            return dict(self.params)

    def peek(self) -> Optional[Dict[str, Any]]:
        with self.lock:
            return dict(self.params) if self.params else None

    def set(self, params: Optional[Dict[str, Any]]) -> None:
        with self.lock:
            self.params = params


SESSION = Session()


def ftp_open(params: Dict[str, Any]) -> ftplib.FTP:
    """Open and log in an FTP or explicit-FTPS connection."""
    if params.get('tls'):
        ctx = ssl.create_default_context()
        if not params.get('verify', True):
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


def error_text(exc: Exception) -> str:
    """Short, user-facing text for an FTP or network exception."""
    if isinstance(exc, ssl.SSLCertVerificationError):
        return ('Certificate check failed: {}. Untick "Verify certificate" '
                'for a self-signed server.'.format(getattr(exc, 'verify_message', exc)))
    if isinstance(exc, ClientError):
        return exc.message
    if isinstance(exc, ftplib.Error):
        return str(exc)
    if isinstance(exc, OSError):
        return exc.strerror or str(exc)
    return str(exc)


# ---------------------------------------------------------------------------
# Listing
# ---------------------------------------------------------------------------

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
            for year in (now.tm_year, now.tm_year - 1):
                t = time.strptime('{} {} {} {}'.format(parts[0], parts[1], year, parts[2]),
                                  '%b %d %Y %H:%M')
                ts = calendar.timegm(t)
                if ts <= time.time() + 86400:  # a date "in the future" is last year's
                    return ts
            return 0
        return calendar.timegm(time.strptime(value, '%b %d %Y'))
    except Exception:
        return 0


def list_dir(ftp: ftplib.FTP, path: str) -> Tuple[str, List[Dict[str, Any]]]:
    """Change to path and return (absolute cwd, entries)."""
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
                'dir': kind == 'dir',
                'size': 0 if kind == 'dir' else int(facts.get('size') or 0),
                'mtime': _parse_mlsd_time(facts.get('modify', '')),
            })
    except (ftplib.error_perm, ftplib.error_reply):
        # No MLSD on this server: parse a Unix-style LIST instead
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
                'dir': kind in ('d', 'l'),
                'size': int(size) if kind == '-' else 0,
                'mtime': _parse_ls_time(when),
            })
    entries.sort(key=lambda x: (not x['dir'], x['name'].lower()))
    return cwd, entries


def valid_name(name: str) -> bool:
    """True if name is a safe single path component."""
    if not name or name in ('.', '..') or len(name) > 200:
        return False
    if any(c in name for c in ('/', '\\', '\0', '\r', '\n')):
        return False
    return not name.endswith('.part')


# ---------------------------------------------------------------------------
# Background transfers
# ---------------------------------------------------------------------------

JOBS = {}  # type: Dict[str, Dict[str, Any]]
JOBS_LOCK = threading.Lock()
_SLOTS = threading.Semaphore(MAX_PARALLEL_JOBS)
_CANCEL = {}  # type: Dict[str, threading.Event]


def _trim_jobs() -> None:
    """Forget the oldest finished jobs. Call with JOBS_LOCK held."""
    finished = [j for j in JOBS.values() if j['state'] in ('done', 'error', 'cancelled')]
    finished.sort(key=lambda j: j['created'])
    while len(JOBS) > MAX_JOBS_KEPT and finished:
        old = finished.pop(0)
        JOBS.pop(old['id'], None)
        _CANCEL.pop(old['id'], None)


def start_job(kind: str, params: Dict[str, Any], remote: str, local: str,
              min_free: int = 0) -> Dict[str, Any]:
    """Queue a transfer.

    kind 'download': remote is a file path on the server, local is the
    absolute folder to save into.
    kind 'upload': local is the absolute path of a file on the router, remote
    is the folder on the server to put it in.
    """
    name = remote.rsplit('/', 1)[-1] if kind == 'download' else os.path.basename(local)
    job = {
        'id': uuid.uuid4().hex[:10],
        'kind': kind,
        'name': name,
        'server': '{}:{}'.format(params['host'], params.get('port') or 21),
        'done': 0,
        'total': 0,
        'state': 'queued',
        'error': '',
        'created': time.time(),
        'started': 0.0,
        'finished': 0.0,
        '_remote': remote,
        '_local': local,
        '_min_free': min_free,
    }
    with JOBS_LOCK:
        JOBS[job['id']] = job
        _CANCEL[job['id']] = threading.Event()
        _trim_jobs()
    threading.Thread(target=_run_job, args=(job['id'], params), daemon=True).start()
    return job


def cancel_job(job_id: str) -> None:
    event = _CANCEL.get(job_id)
    if event is None:
        raise ClientError(404, 'No such transfer.')
    event.set()


def clear_finished() -> None:
    with JOBS_LOCK:
        for jid in [j['id'] for j in JOBS.values()
                    if j['state'] in ('done', 'error', 'cancelled')]:
            JOBS.pop(jid, None)
            _CANCEL.pop(jid, None)


def public_jobs() -> List[Dict[str, Any]]:
    """Jobs for the browser, newest first, with a transfer rate."""
    now = time.time()
    with JOBS_LOCK:
        jobs = sorted(JOBS.values(), key=lambda j: j['created'], reverse=True)
        out = []
        for job in jobs:
            item = {k: v for k, v in job.items() if not k.startswith('_')}
            elapsed = (job['finished'] or now) - job['started'] if job['started'] else 0
            item['rate'] = int(job['done'] / elapsed) if elapsed > 0.5 else 0
            item['ago'] = int(now - job['created'])
            for k in ('created', 'started', 'finished'):
                item.pop(k, None)
            out.append(item)
    return out


def _free_bytes(path: str) -> int:
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize


def _run_job(job_id: str, params: Dict[str, Any]) -> None:
    job = JOBS[job_id]
    cancel = _CANCEL[job_id]
    _SLOTS.acquire()
    ftp = None
    try:
        if cancel.is_set():
            raise Cancelled()
        job['state'] = 'running'
        job['started'] = time.time()
        ftp = ftp_open(params)
        if job['kind'] == 'download':
            _download(job, ftp, cancel)
        else:
            _upload(job, ftp, cancel)
        job['state'] = 'done'
        cp.log('FTP {} finished: {}'.format(job['kind'], job['name']))
    except Cancelled:
        job['state'] = 'cancelled'
        job['error'] = 'Cancelled'
    except Exception as e:
        job['state'] = 'error'
        job['error'] = error_text(e)
        cp.log('FTP {} failed for {}: {}'.format(job['kind'], job['name'], job['error']))
    finally:
        job['finished'] = time.time()
        part = job.pop('_part', None)
        if part and job['state'] != 'done':
            try:
                os.remove(part)
            except OSError:
                pass
        if ftp is not None:
            try:
                ftp.close()  # close, not quit(): an aborted transfer leaves it unusable
            except Exception:
                pass
        _SLOTS.release()


def _download(job: Dict[str, Any], ftp: ftplib.FTP, cancel: threading.Event) -> None:
    directory, _, name = job['_remote'].rpartition('/')
    if not valid_name(name):
        raise ClientError(400, 'Cannot store a file named "{}".'.format(name))
    if directory:
        ftp.cwd(directory)
    try:
        ftp.voidcmd('TYPE I')
        job['total'] = ftp.size(name) or 0
    except Exception:
        job['total'] = 0  # SIZE is optional
    dest_dir = job['_local']
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, name)
    if os.path.isdir(dest):
        raise ClientError(409, 'A folder named "{}" already exists here.'.format(name))
    replacing = os.path.getsize(dest) if os.path.isfile(dest) else 0
    if job['total'] + job['_min_free'] > _free_bytes(dest_dir) + replacing:
        raise ClientError(507, 'Not enough free space on the router storage.')
    part = '{}.{}.part'.format(dest, uuid.uuid4().hex[:8])
    job['_part'] = part
    min_free = job['_min_free']

    with open(part, 'wb') as fh:
        def on_data(chunk: bytes) -> None:
            if cancel.is_set():
                raise Cancelled()
            fh.write(chunk)
            before = job['done']
            job['done'] += len(chunk)
            if job['done'] // (16 * 1024 * 1024) != before // (16 * 1024 * 1024):
                # SIZE is optional, so re-check the reserve every 16 MB
                if _free_bytes(dest_dir) < min_free // 2:
                    raise ClientError(507, 'Ran out of free space.')
        ftp.retrbinary('RETR ' + name, on_data, blocksize=CHUNK)
    os.replace(part, dest)
    job.pop('_part', None)


def _upload(job: Dict[str, Any], ftp: ftplib.FTP, cancel: threading.Event) -> None:
    src = job['_local']
    if not os.path.isfile(src):
        raise ClientError(404, 'File not found on the router.')
    job['total'] = os.path.getsize(src)
    if job['_remote']:
        ftp.cwd(job['_remote'])

    def on_sent(block: bytes) -> None:
        if cancel.is_set():
            raise Cancelled()
        job['done'] += len(block)

    with open(src, 'rb') as fh:
        ftp.storbinary('STOR ' + os.path.basename(src), fh, blocksize=CHUNK, callback=on_sent)
