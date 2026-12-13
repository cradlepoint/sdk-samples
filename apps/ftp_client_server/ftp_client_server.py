#!/usr/bin/env python3
"""
FTP Server with web UI.

Runs a basic FTP server (pyftpdlib) on the router and a web UI to manage it:
choose where files are stored (USB storage under /var/media, or the app's
internal storage), manage users, and watch connections and transfers.

Settings live in appdata (see readme.md), so they survive redeploys and can be
set per group in NCM. The web port is chosen by cp.start_web_server().
"""

import base64
import collections
import configparser
import hashlib
import ftplib
import functools
import hmac
import http.server
import json
import logging
import os
import re
import shutil
import signal
import ssl
import sys
import threading
import time
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

import cp
import remote_ftp

from pyftpdlib.authorizers import AuthenticationFailed, DummyAuthorizer
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.ioloop import IOLoop
from pyftpdlib.servers import FTPServer

from tftp_server import TftpServer

ON_ROUTER = os.path.exists('/var/tmp/cs.sock')

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')

# Where the router mounts USB storage
USB_ROOT = '/var/media'
# App-private storage (relative path, per the SDK rules)
INTERNAL_DIR = os.path.join('tmp', 'ftp_files')

# Appdata fields (all optional; the defaults live in code)
F_PORT = 'ftp_port'
F_STORAGE = 'ftp_storage'
F_ANON = 'ftp_anonymous'
F_PASSIVE = 'ftp_passive_ports'
F_USERS = 'ftp_users'
F_AUTOSTART = 'ftp_autostart'
F_WEB_USER = 'ftp_web_user'
F_WEB_PASS = 'ftp_web_password'
F_MIN_FREE = 'ftp_min_free_mb'
F_SERVERS = 'ftp_servers'
F_TFTP = 'tftp_enabled'
F_TFTP_PORT = 'tftp_port'
F_TFTP_WRITE = 'tftp_write'

DEFAULT_PORT = 2121
DEFAULT_TFTP_PORT = 6969
DEFAULT_MIN_FREE_MB = 20
PERM_READ = 'elr'
PERM_WRITE = 'elradfmwM'
PERMS = {'r': PERM_READ, 'rw': PERM_WRITE}

USERNAME_RE = re.compile(r'^[A-Za-z0-9_.-]{1,32}$')
PBKDF2_ROUNDS = 20000
MAX_BODY = 64 * 1024
WEB_PORT = None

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


# ---------------------------------------------------------------------------
# Passwords
# ---------------------------------------------------------------------------

def hash_password(password: str) -> str:
    """Return a salted PBKDF2 hash string for storing in appdata."""
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), salt, PBKDF2_ROUNDS)
    return 'pbkdf2_sha256${}${}${}'.format(PBKDF2_ROUNDS, salt.hex(), digest.hex())


def check_password(password: str, entry: Dict[str, Any]) -> bool:
    """Check a password against a stored user entry.

    Entries made in the web UI carry a 'hash'. An entry written by hand in NCM
    may carry a plain 'password' instead.
    """
    try:
        stored = entry.get('hash')
        if stored:
            _, rounds, salt, digest = str(stored).split('$')
            calc = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'),
                                       bytes.fromhex(salt), int(rounds))
            return hmac.compare_digest(calc.hex(), digest)
        plain = entry.get('password')
        if plain is not None:
            return hmac.compare_digest(str(plain).encode('utf-8'), password.encode('utf-8'))
    except Exception:
        pass
    return False


# ---------------------------------------------------------------------------
# Storage detection
# ---------------------------------------------------------------------------

def _disk_usage(path: str) -> Tuple[Optional[int], Optional[int]]:
    """Return (total_bytes, free_bytes) for a path, or (None, None)."""
    try:
        st = os.statvfs(path)
        return st.f_blocks * st.f_frsize, st.f_bavail * st.f_frsize
    except Exception:
        return None, None


def detect_usb(mounts_file: str = '/proc/mounts', root: str = USB_ROOT) -> List[Dict[str, Any]]:
    """Find USB storage mounted at (or under) /var/media.

    Returns a list of dicts: path, label, device, fstype, readonly, total, free.
    """
    found = {}  # type: Dict[str, Dict[str, Any]]
    try:
        with open(mounts_file, 'r') as f:
            for line in f:
                parts = line.split()
                if len(parts) < 4:
                    continue
                device, mount, fstype, opts = parts[0], parts[1], parts[2], parts[3]
                mount = mount.replace('\\040', ' ')
                if mount != root and not mount.startswith(root + '/'):
                    continue
                if not device.startswith('/dev/'):
                    continue
                found[mount] = {
                    'path': mount,
                    'label': os.path.basename(mount) or 'USB storage',
                    'device': device,
                    'fstype': fstype,
                    'readonly': 'ro' in opts.split(','),
                }
    except Exception:
        pass

    # Fallback for mounts that /proc/mounts does not describe
    if not found and os.path.isdir(root):
        try:
            for name in sorted(os.listdir(root)):
                sub = os.path.join(root, name)
                if os.path.isdir(sub) and os.path.ismount(sub):
                    found[sub] = {'path': sub, 'label': name, 'device': '',
                                  'fstype': '', 'readonly': False}
        except Exception:
            pass

    result = []
    for mount in sorted(found):
        entry = found[mount]
        entry['total'], entry['free'] = _disk_usage(mount)
        result.append(entry)
    return result


def internal_path() -> str:
    return os.path.abspath(INTERNAL_DIR)


def resolve_storage(setting: str, usb: List[Dict[str, Any]]) -> Tuple[Optional[str], str, str]:
    """Turn the storage setting into (path, label, error).

    setting is 'auto' (USB if present, else internal), 'internal', or the
    mount path of a USB device. path is None when it cannot be served.
    """
    if setting == 'internal':
        return internal_path(), 'Internal storage', ''
    if setting in ('', 'auto'):
        if usb:
            return usb[0]['path'], 'USB: ' + usb[0]['label'], ''
        return internal_path(), 'Internal storage', ''
    for entry in usb:
        if entry['path'] == setting:
            return entry['path'], 'USB: ' + entry['label'], ''
    return None, setting, 'Selected USB storage ({}) is not connected.'.format(setting)


# ---------------------------------------------------------------------------
# Settings (appdata)
# ---------------------------------------------------------------------------

def _truthy(value: Optional[str]) -> bool:
    return str(value or '').strip().lower() in ('1', 'true', 'yes', 'on')


def parse_passive(value: str) -> Optional[Tuple[int, int]]:
    """Parse '60000-60010' into (60000, 60010). Raises ValueError if invalid."""
    value = (value or '').strip()
    if not value:
        return None
    m = re.match(r'^(\d{4,5})\s*-\s*(\d{4,5})$', value)
    if not m:
        raise ValueError('Passive ports must look like 60000-60010.')
    lo, hi = int(m.group(1)), int(m.group(2))
    if not (1024 <= lo <= hi <= 65535) or hi - lo > 1000:
        raise ValueError('Passive ports must be within 1024-65535 and span at most 1000 ports.')
    return lo, hi


def load_users() -> Dict[str, Dict[str, Any]]:
    """Read the ftp_users appdata JSON, dropping malformed entries."""
    users = {}
    try:
        raw = cp.get_appdata(F_USERS)
        data = json.loads(raw) if raw else {}
        if isinstance(data, dict):
            for name, entry in data.items():
                if (USERNAME_RE.match(str(name)) and isinstance(entry, dict)
                        and entry.get('perm', 'r') in PERMS
                        and (entry.get('hash') or entry.get('password') is not None)):
                    users[str(name)] = entry
    except Exception as e:
        cp.log('Error reading {}: {}'.format(F_USERS, e))
    return users


def load_settings() -> Dict[str, Any]:
    """Read all settings from appdata, applying code defaults."""
    port = DEFAULT_PORT
    try:
        raw = cp.get_appdata(F_PORT)
        if raw and str(raw).strip():
            port = int(str(raw).strip())
    except Exception:
        cp.log('Invalid {}; using {}'.format(F_PORT, DEFAULT_PORT))
    passive = None
    try:
        passive = parse_passive(cp.get_appdata(F_PASSIVE) or '')
    except ValueError as e:
        cp.log('Ignoring {}: {}'.format(F_PASSIVE, e))
    tftp_port = DEFAULT_TFTP_PORT
    try:
        raw = cp.get_appdata(F_TFTP_PORT)
        if raw and str(raw).strip():
            tftp_port = int(str(raw).strip())
    except Exception:
        cp.log('Invalid {}; using {}'.format(F_TFTP_PORT, DEFAULT_TFTP_PORT))
    min_free_mb = DEFAULT_MIN_FREE_MB
    try:
        raw = cp.get_appdata(F_MIN_FREE)
        if raw and str(raw).strip():
            min_free_mb = max(0, int(float(str(raw).strip())))
    except Exception:
        cp.log('Invalid {}; using {}'.format(F_MIN_FREE, DEFAULT_MIN_FREE_MB))
    return {
        'autostart': _truthy(cp.get_appdata(F_AUTOSTART)),
        'web_user': cp.get_appdata(F_WEB_USER) or '',
        'web_password': cp.get_appdata(F_WEB_PASS) or '',
        'min_free_mb': min_free_mb,
        'tftp': _truthy(cp.get_appdata(F_TFTP)),
        'tftp_port': tftp_port,
        'tftp_write': _truthy(cp.get_appdata(F_TFTP_WRITE)),
        'port': port,
        'storage': (cp.get_appdata(F_STORAGE) or 'auto').strip() or 'auto',
        'anonymous': _truthy(cp.get_appdata(F_ANON)),
        'passive': passive,
        'users': load_users(),
    }


def store_appdata(name: str, value: Optional[str]) -> None:
    """Write an appdata field, or delete it when value is None.

    Skips the write when nothing changed, because any appdata change makes the
    SDK restart the app.
    """
    current = cp.get_appdata(name)
    if value is None:
        if current is not None:
            cp.delete_appdata(name)
    elif current != value:
        cp.put_appdata(name, value)


def store_users(users: Dict[str, Dict[str, Any]]) -> None:
    store_appdata(F_USERS, json.dumps(users, sort_keys=True) if users else None)


def load_profiles() -> List[Dict[str, Any]]:
    """Saved remote FTP servers (appdata JSON list)."""
    profiles = []
    try:
        raw = cp.get_appdata(F_SERVERS)
        for item in (json.loads(raw) if raw else []):
            clean = remote_ftp.clean_profile(item) if isinstance(item, dict) else None
            if clean and clean['name']:
                profiles.append(clean)
    except Exception as e:
        cp.log('Error reading {}: {}'.format(F_SERVERS, e))
    return profiles


def store_profiles(profiles: List[Dict[str, Any]]) -> None:
    store_appdata(F_SERVERS, json.dumps(profiles, separators=(',', ':')) if profiles else None)


# ---------------------------------------------------------------------------
# FTP server management
# ---------------------------------------------------------------------------

class HashedAuthorizer(DummyAuthorizer):
    """DummyAuthorizer that verifies salted password hashes."""

    def __init__(self):
        super().__init__()
        self.entries = {}  # type: Dict[str, Dict[str, Any]]

    def add_app_user(self, username: str, entry: Dict[str, Any], home: str) -> None:
        self.add_user(username, '', home, perm=PERMS[entry.get('perm', 'r')])
        self.entries[username] = entry

    def validate_authentication(self, username, password, handler):
        if username == 'anonymous':
            if not self.has_user('anonymous'):
                raise AuthenticationFailed('Anonymous access not allowed.')
            return
        entry = self.entries.get(username)
        if entry is None or not check_password(password, entry):
            raise AuthenticationFailed('Authentication failed.')


class _CpLogHandler(logging.Handler):
    """Send pyftpdlib warnings and errors to the router log."""

    def emit(self, record):
        try:
            cp.log('ftpd: ' + record.getMessage())
        except Exception:
            pass


class AppHandler(FTPHandler):
    """FTP handler that reports sessions and transfers to the controller."""

    def on_connect(self):
        CTRL.session_open(self)

    def on_disconnect(self):
        CTRL.session_close(self)

    def on_login(self, username):
        CTRL.session_login(self, username)

    def on_login_failed(self, username, password):
        CTRL.add_event('warn', 'Failed login for "{}" from {}'.format(
            str(username)[:32], self.remote_ip))

    def on_file_sent(self, file):
        CTRL.add_event('download', '{} downloaded {}'.format(
            self.username, CTRL.rel(file)))

    def on_file_received(self, file):
        CTRL.add_event('upload', '{} uploaded {}'.format(
            self.username, CTRL.rel(file)))


class FtpController:
    """Owns the FTP server thread and keeps it matching the settings."""

    def __init__(self):
        self.lock = threading.RLock()  # serializes start/stop/settings changes
        self.data_lock = threading.Lock()  # guards sessions and events (FTP thread)
        self.wake = threading.Event()
        self.settings = None  # type: Optional[Dict[str, Any]]
        self.reload_requested = True
        self.desired = None  # type: Optional[bool]  # FTP server wanted running
        self.server = None
        self.thread = None  # type: Optional[threading.Thread]
        self.stop_evt = None  # type: Optional[threading.Event]
        self.running_sig = None
        self.tftp = None  # type: Optional[TftpServer]
        self.tftp_sig = None
        self.tftp_error = ''
        self.root = ''
        self.root_label = ''
        self.error = ''
        self.sessions = {}  # type: Dict[int, Dict[str, Any]]
        self.events = collections.deque(maxlen=40)

    # -- events and sessions (called from the FTP thread) --

    def add_event(self, kind: str, text: str) -> None:
        with self.data_lock:
            self.events.append({'t': time.time(), 'kind': kind, 'text': text})
        cp.log('ftp: ' + text)

    def rel(self, path: str) -> str:
        try:
            return os.path.relpath(path, self.root)
        except Exception:
            return os.path.basename(path)

    def session_open(self, handler) -> None:
        with self.data_lock:
            self.sessions[id(handler)] = {'ip': handler.remote_ip, 'user': '', 't': time.time()}

    def session_login(self, handler, username: str) -> None:
        with self.data_lock:
            if id(handler) in self.sessions:
                self.sessions[id(handler)]['user'] = username
        self.add_event('login', '{} logged in from {}'.format(username, handler.remote_ip))

    def session_close(self, handler) -> None:
        with self.data_lock:
            self.sessions.pop(id(handler), None)

    # -- control (called from the main thread and web threads) --

    def reload(self) -> None:
        """Re-read settings and apply them on the next tick."""
        self.reload_requested = True
        self.wake.set()

    def _signature(self, path: str) -> Tuple:
        s = self.settings
        return (path, s['port'], s['passive'], s['anonymous'],
                json.dumps(s['users'], sort_keys=True))

    def _set_error(self, message: str) -> None:
        if message != self.error and message:
            cp.log('FTP server: ' + message)
        self.error = message

    def tick(self) -> None:
        """Make the running server match the settings and available storage."""
        with self.lock:
            if self.reload_requested:
                self.reload_requested = False
                self.settings = load_settings()
            if self.desired is None:
                self.desired = self.settings['autostart']
            path, label, err = resolve_storage(self.settings['storage'], detect_usb())

            if path is not None and path == internal_path():
                try:
                    os.makedirs(path, exist_ok=True)
                except Exception as e:
                    path, err = None, 'Cannot create internal storage: {}'.format(e)
            if path is not None and not os.path.isdir(path):
                path, err = None, 'Storage {} is not available.'.format(path)

            # The storage folder is known whether or not the FTP server runs,
            # so the Files page and the FTP client keep working when it is stopped.
            self.root = path or ''
            self.root_label = label if path else ''

            if path is None:
                if self.server is not None:
                    self._stop()
                self._tick_tftp(None)
                self._set_error(err)
                return

            sig = self._signature(path)
            if self.server is not None and (sig != self.running_sig or not self.desired):
                self._stop()
            if self.server is None and self.desired:
                self._start(path, label, sig)
            elif not self.desired:
                self._set_error('')
            self._tick_tftp(path)

    def set_desired(self, wanted: bool) -> None:
        """Start or stop the FTP server until the app restarts."""
        self.desired = wanted
        self.wake.set()

    def _tick_tftp(self, path: Optional[str]) -> None:
        """Start, stop or restart the TFTP server to match the settings."""
        s = self.settings
        want = (path, s['tftp_port'], s['tftp_write']) if (s['tftp'] and path) else None
        if self.tftp is not None and want != self.tftp_sig:
            self.tftp.stop()
            self.tftp = None
            self.tftp_sig = None
            self.add_event('info', 'TFTP server stopped')
        if want is None:
            self.tftp_error = '' if not s['tftp'] else 'Waiting for storage.'
            return
        if self.tftp is None:
            server = TftpServer(path, s['tftp_port'], s['tftp_write'], s['min_free_mb'] * 1024 * 1024, self.add_event)
            try:
                server.start()
            except Exception as e:
                msg = 'Cannot start TFTP server on UDP port {}: {}'.format(s['tftp_port'], e)
                if msg != self.tftp_error:
                    cp.log(msg)
                self.tftp_error = msg
                return
            self.tftp = server
            self.tftp_sig = want
            self.tftp_error = ''
            self.add_event('info', 'TFTP server started on UDP port {}{}'.format(
                s['tftp_port'], ' (uploads allowed)' if s['tftp_write'] else ' (read-only)'))

    def _start(self, path: str, label: str, sig: Tuple) -> None:
        s = self.settings
        try:
            authorizer = HashedAuthorizer()
            for name, entry in s['users'].items():
                authorizer.add_app_user(name, entry, path)
            if s['anonymous']:
                authorizer.add_anonymous(path, perm=PERM_READ)

            attrs = {
                'authorizer': authorizer,
                'banner': 'FTP server ready.',
                'timeout': 300,
                'max_login_attempts': 3,
                'permit_foreign_addresses': False,
            }
            if s['passive']:
                attrs['passive_ports'] = list(range(s['passive'][0], s['passive'][1] + 1))
            handler = type('Handler', (AppHandler,), attrs)

            server = FTPServer(('0.0.0.0', s['port']), handler, ioloop=IOLoop())
            server.max_cons = 50
            server.max_cons_per_ip = 5
        except Exception as e:
            self._set_error('Cannot start FTP server on port {}: {}'.format(s['port'], e))
            return

        self.server = server
        self.running_sig = sig
        self.stop_evt = threading.Event()
        self.thread = threading.Thread(target=self._serve, args=(server, self.stop_evt),
                                       daemon=True)
        self.thread.start()
        self._set_error('')
        self.add_event('info', 'FTP server started on port {} serving {}'.format(
            s['port'], label))

    @staticmethod
    def _serve(server, stop_evt) -> None:
        try:
            while not stop_evt.is_set():
                server.serve_forever(timeout=0.5, blocking=False, handle_exit=False)
        except Exception as e:
            cp.log('FTP server loop error: {}'.format(e))
        finally:
            try:
                server.close_all()
            except Exception:
                pass

    def _stop(self) -> None:
        if self.server is None:
            return
        self.stop_evt.set()
        if self.thread is not None:
            self.thread.join(5)
        self.server = None
        self.thread = None
        self.running_sig = None
        with self.data_lock:
            self.sessions.clear()
        self.add_event('info', 'FTP server stopped')

    def shutdown(self) -> None:
        with self.lock:
            self._stop()
            if self.tftp is not None:
                self.tftp.stop()
                self.tftp = None

    # -- status for the web UI --

    def status(self) -> Dict[str, Any]:
        usb = detect_usb()
        s = self.settings or load_settings()
        running = self.server is not None
        now = time.time()
        total, free = _disk_usage(self.root) if self.root else (None, None)
        with self.data_lock:
            sessions = [{'ip': x['ip'], 'user': x['user'] or '(not logged in)',
                         'age': int(now - x['t'])} for x in self.sessions.values()]
            events = [{'ago': int(now - e['t']), 'kind': e['kind'], 'text': e['text']}
                      for e in reversed(self.events)]
        return {
            'running': running,
            'desired': bool(self.desired),
            'autostart': s['autostart'],
            'error': self.error,
            'port': s['port'],
            'storage_label': self.root_label,
            'storage_total': total,
            'storage_free': free,
            'anonymous': s['anonymous'],
            'tftp': {'enabled': s['tftp'], 'running': self.tftp is not None,
                     'port': s['tftp_port'], 'write': s['tftp_write'],
                     'error': self.tftp_error,
                     'transfers': self.tftp.transfers if self.tftp else 0},
            'user_count': len(s['users']),
            'usb': usb,
            'internal': {'path': internal_path()},
            'sessions': sessions,
            'events': events,
        }

    def settings_view(self) -> Dict[str, Any]:
        s = self.settings or load_settings()
        return {
            'autostart': s['autostart'],
            'web_user': s['web_user'],
            'web_password_set': bool(s['web_password']),
            'min_free_mb': s['min_free_mb'],
            'default_min_free_mb': DEFAULT_MIN_FREE_MB,
            'port': s['port'],
            'default_port': DEFAULT_PORT,
            'storage': s['storage'],
            'anonymous': s['anonymous'],
            'tftp': s['tftp'],
            'tftp_port': s['tftp_port'],
            'default_tftp_port': DEFAULT_TFTP_PORT,
            'tftp_write': s['tftp_write'],
            'passive': '{}-{}'.format(*s['passive']) if s['passive'] else '',
            'users': [{'username': n, 'perm': e.get('perm', 'r'),
                       'managed_in_ncm': not e.get('hash')}
                      for n, e in sorted(s['users'].items())],
        }


CTRL = FtpController()


# ---------------------------------------------------------------------------
# Web UI
# ---------------------------------------------------------------------------

def _read_package_ini() -> Tuple[str, str]:
    app_name, version = 'ftp_client_server', '0.0.0'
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
    except Exception:
        pass
    return app_name, version


def _device_info() -> Dict[str, Any]:
    info = {'router_model': 'N/A', 'serial_number': 'N/A', 'mac_address': 'N/A',
            'firmware_version': 'N/A', 'app_version': _read_package_ini()[1],
            'web_port': WEB_PORT}
    for key, path in (('router_model', 'status/product_info/product_name'),
                      ('serial_number', 'status/product_info/manufacturing/serial_num'),
                      ('mac_address', 'status/product_info/mac0')):
        try:
            value = cp.get(path)
            if value:
                info[key] = str(value)
        except Exception:
            pass
    try:
        parts = [cp.get('status/fw_info/' + k) for k in
                 ('major_version', 'minor_version', 'patch_version')]
        if parts[0] and parts[1]:
            info['firmware_version'] = '.'.join(str(p) for p in parts if p not in (None, ''))
    except Exception:
        pass
    return info


def _read_help() -> str:
    for name in ('readme.md', 'README.md'):
        try:
            with open(os.path.join(_SCRIPT_DIR, name), 'r') as f:
                return f.read()
        except (IOError, OSError):
            continue
    return 'Help documentation not available.'


class ApiError(Exception):
    """A request problem that is reported to the user as-is."""

    def __init__(self, message: str, code: int = 400):
        super().__init__(message)
        self.code = code


def apply_settings(body: Dict[str, Any]) -> None:
    """Validate and save the settings form."""
    try:
        port = int(str(body.get('port') or DEFAULT_PORT).strip())
    except ValueError:
        raise ApiError('Port must be a number.')
    if not 1024 <= port <= 65535:
        raise ApiError('Port must be between 1024 and 65535.')
    if port == WEB_PORT:
        raise ApiError('Port {} is used by this web UI.'.format(port))

    storage = str(body.get('storage') or 'auto')
    if storage not in ('auto', 'internal'):
        clean = os.path.normpath(storage)
        if clean != storage or not (clean == USB_ROOT or clean.startswith(USB_ROOT + '/')):
            raise ApiError('Invalid storage selection.')

    try:
        passive = parse_passive(str(body.get('passive') or ''))
    except ValueError as e:
        raise ApiError(str(e))

    try:
        tftp_port = int(str(body.get('tftp_port') or DEFAULT_TFTP_PORT).strip())
    except ValueError:
        raise ApiError('TFTP port must be a number.')
    if not 1024 <= tftp_port <= 65535:
        raise ApiError('TFTP port must be between 1024 and 65535.')

    try:
        min_free = int(str(body.get('min_free_mb') if body.get('min_free_mb') not in (None, '')
                           else DEFAULT_MIN_FREE_MB).strip())
    except ValueError:
        raise ApiError('Free-space reserve must be a number of MB.')
    if not 0 <= min_free <= 100000:
        raise ApiError('Free-space reserve must be 0-100000 MB.')

    web_user = str(body.get('web_user') or '').strip()
    web_pass = str(body.get('web_password') or '')
    if web_user:
        if not web_pass and not cp.get_appdata(F_WEB_PASS):
            raise ApiError('Enter a password for the web login.')
        if ':' in web_user:
            raise ApiError('The web login username cannot contain a colon.')

    store_appdata(F_AUTOSTART, 'true' if body.get('autostart') else None)
    store_appdata(F_MIN_FREE, None if min_free == DEFAULT_MIN_FREE_MB else str(min_free))
    if web_user:
        store_appdata(F_WEB_USER, web_user)
        if web_pass:
            store_appdata(F_WEB_PASS, web_pass)
    else:
        store_appdata(F_WEB_USER, None)
        store_appdata(F_WEB_PASS, None)
    store_appdata(F_TFTP, 'true' if body.get('tftp') else None)
    store_appdata(F_TFTP_PORT, None if tftp_port == DEFAULT_TFTP_PORT else str(tftp_port))
    store_appdata(F_TFTP_WRITE, 'true' if body.get('tftp_write') else None)
    store_appdata(F_PORT, None if port == DEFAULT_PORT else str(port))
    store_appdata(F_STORAGE, None if storage == 'auto' else storage)
    store_appdata(F_ANON, 'true' if body.get('anonymous') else None)
    store_appdata(F_PASSIVE, '{}-{}'.format(*passive) if passive else None)
    CTRL.reload()


def apply_user(body: Dict[str, Any]) -> None:
    """Add a user, or change an existing user's access or password."""
    name = str(body.get('username') or '').strip()
    password = str(body.get('password') or '')
    perm = str(body.get('perm') or 'r')
    if not USERNAME_RE.match(name):
        raise ApiError('Username may use letters, digits, . _ - (up to 32 characters).')
    if name.lower() == 'anonymous':
        raise ApiError('"anonymous" is controlled by the Allow anonymous setting.')
    if perm not in PERMS:
        raise ApiError('Invalid access level.')
    users = load_users()
    existing = users.get(name)
    if existing is None and len(password) < 4:
        raise ApiError('Password must be at least 4 characters.')
    if password and len(password) < 4:
        raise ApiError('Password must be at least 4 characters.')
    if len(password) > 128:
        raise ApiError('Password is too long.')
    entry = {'hash': hash_password(password)} if password else dict(existing or {})
    entry['perm'] = perm
    users[name] = entry
    store_users(users)
    CTRL.reload()


def remove_user(body: Dict[str, Any]) -> None:
    name = str(body.get('username') or '')
    users = load_users()
    if name not in users:
        raise ApiError('No such user.', 404)
    del users[name]
    store_users(users)
    CTRL.reload()


def safe_path(rel: str) -> str:
    """Resolve a path relative to the served root; refuse anything outside it."""
    root = CTRL.root
    if not root:
        raise ApiError(CTRL.error or 'No storage is available.', 409)
    root_real = os.path.realpath(root)
    full = os.path.realpath(os.path.join(root_real, (rel or '').lstrip('/')))
    if full != root_real and not full.startswith(root_real + os.sep):
        raise ApiError('Invalid path.', 400)
    return full


def list_files(rel: str) -> Dict[str, Any]:
    """List one folder of the served storage."""
    full = safe_path(rel)
    if not os.path.isdir(full):
        raise ApiError('Folder not found.', 404)
    root_real = os.path.realpath(CTRL.root)
    now = time.time()
    entries = []
    for name in os.listdir(full):
        try:
            st = os.stat(os.path.join(full, name))
        except OSError:
            continue
        entries.append({'name': name, 'dir': os.path.isdir(os.path.join(full, name)),
                        'size': st.st_size, 'ago': int(max(0, now - st.st_mtime))})
    entries.sort(key=lambda e: (not e['dir'], e['name'].lower()))
    total, free = _disk_usage(full)
    rel_out = os.path.relpath(full, root_real).replace(os.sep, '/')
    return {'path': '' if rel_out == '.' else rel_out,
            'entries': entries, 'free': free}


def _min_free_bytes() -> int:
    return ((CTRL.settings or {}).get('min_free_mb', DEFAULT_MIN_FREE_MB)) * 1024 * 1024


def _folder_name(body: Dict[str, Any], key: str = 'name') -> str:
    name = str(body.get(key) or '').strip()
    if not remote_ftp.valid_name(name):
        raise ApiError('Invalid name. Avoid slashes and names ending in .part.')
    return name


def files_mkdir(body: Dict[str, Any]) -> None:
    parent = safe_path(str(body.get('path') or ''))
    name = _folder_name(body)
    if not os.path.isdir(parent):
        raise ApiError('Folder not found.', 404)
    target = os.path.join(parent, name)
    if os.path.exists(target):
        raise ApiError('That name already exists.', 409)
    os.mkdir(target)


def files_rename(body: Dict[str, Any]) -> None:
    src = safe_path(str(body.get('path') or ''))
    if src == os.path.realpath(CTRL.root):
        raise ApiError('Cannot rename the storage root.')
    if not os.path.exists(src):
        raise ApiError('Not found.', 404)
    dst = os.path.join(os.path.dirname(src), _folder_name(body, 'new_name'))
    if os.path.exists(dst):
        raise ApiError('That name already exists.', 409)
    os.rename(src, dst)


def files_delete(body: Dict[str, Any]) -> None:
    target = safe_path(str(body.get('path') or ''))
    if target == os.path.realpath(CTRL.root):
        raise ApiError('Cannot delete the storage root.')
    if os.path.isdir(target):
        shutil.rmtree(target)
    elif os.path.isfile(target):
        os.remove(target)
    else:
        raise ApiError('Not found.', 404)
    CTRL.add_event('info', 'Deleted {} from the web UI'.format(CTRL.rel(target)))


def server_control(body: Dict[str, Any]) -> None:
    action = body.get('action')
    if action not in ('start', 'stop'):
        raise ApiError('Unknown action.')
    CTRL.set_desired(action == 'start')


def remote_call(fn):
    """Turn FTP client and network errors into messages for the browser."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except remote_ftp.ClientError as e:
            raise ApiError(e.message, e.status)
        except (ftplib.Error, OSError, ssl.SSLError, EOFError) as e:
            raise ApiError(remote_ftp.error_text(e), 502)
    return wrapper


def _public_profile(p: Dict[str, Any]) -> Dict[str, Any]:
    out = {k: v for k, v in p.items() if k != 'password'}
    out['has_password'] = bool(p.get('password'))
    return out


def client_state() -> Dict[str, Any]:
    session = remote_ftp.SESSION.peek()
    return {
        'connected': session is not None,
        'server': ('{}@{}:{}'.format(session['user'] or 'anonymous', session['host'],
                                     session['port']) if session else ''),
        'tls': bool(session and session.get('tls')),
        'profiles': [_public_profile(p) for p in load_profiles()],
    }


def _params_from_body(body: Dict[str, Any]) -> Dict[str, Any]:
    """Validate connection fields; fill a blank password from the saved server."""
    params = remote_ftp.clean_profile(body)
    if params is None:
        raise ApiError('Enter a server address and a valid port.')
    if not params['password'] and params['name']:
        for saved in load_profiles():
            if (saved['name'] == params['name'] and saved['host'] == params['host']
                    and saved['user'] == params['user']):
                params['password'] = saved['password']
    return params


@remote_call
def client_connect(body: Dict[str, Any]) -> None:
    params = _params_from_body(body)
    ftp = remote_ftp.ftp_open(params)
    try:
        remote_ftp.list_dir(ftp, '')
    finally:
        ftp.close()
    remote_ftp.SESSION.set(params)
    CTRL.add_event('info', 'FTP client connected to {}:{}'.format(params['host'], params['port']))


def client_disconnect(body: Dict[str, Any]) -> None:
    remote_ftp.SESSION.set(None)


@remote_call
def client_list(rel: str) -> Dict[str, Any]:
    ftp = remote_ftp.ftp_open(remote_ftp.SESSION.get())
    try:
        cwd, entries = remote_ftp.list_dir(ftp, rel)
    finally:
        ftp.close()
    return {'path': cwd, 'entries': entries}


@remote_call
def client_download(body: Dict[str, Any]) -> None:
    remote = str(body.get('remote') or '')
    if not remote:
        raise ApiError('No remote file given.')
    dest = safe_path(str(body.get('dir') or ''))
    if not os.path.isdir(dest):
        raise ApiError('Destination folder not found.', 404)
    job = remote_ftp.start_job('download', remote_ftp.SESSION.get(), remote, dest,
                               _min_free_bytes())
    return {'job': job['id']}


@remote_call
def client_upload(body: Dict[str, Any]) -> None:
    local = safe_path(str(body.get('local') or ''))
    if not os.path.isfile(local):
        raise ApiError('File not found.', 404)
    job = remote_ftp.start_job('upload', remote_ftp.SESSION.get(),
                               str(body.get('remote_dir') or ''), local, _min_free_bytes())
    return {'job': job['id']}


@remote_call
def client_mkdir(body: Dict[str, Any]) -> None:
    name = _folder_name(body)
    ftp = remote_ftp.ftp_open(remote_ftp.SESSION.get())
    try:
        if body.get('path'):
            ftp.cwd(str(body['path']))
        ftp.mkd(name)
    finally:
        ftp.close()


@remote_call
def client_delete(body: Dict[str, Any]) -> None:
    name = _folder_name(body)
    ftp = remote_ftp.ftp_open(remote_ftp.SESSION.get())
    try:
        if body.get('path'):
            ftp.cwd(str(body['path']))
        if body.get('dir'):
            ftp.rmd(name)
        else:
            ftp.delete(name)
    finally:
        ftp.close()


def profile_save(body: Dict[str, Any]) -> None:
    params = _params_from_body(body)
    if not params['name']:
        raise ApiError('Give the saved server a name.')
    profiles = [p for p in load_profiles() if p['name'] != params['name']]
    if len(profiles) >= 20:
        raise ApiError('Too many saved servers (limit 20).')
    profiles.append(params)
    store_profiles(sorted(profiles, key=lambda p: p['name'].lower()))


def profile_delete(body: Dict[str, Any]) -> None:
    name = str(body.get('name') or '')
    profiles = load_profiles()
    kept = [p for p in profiles if p['name'] != name]
    if len(kept) == len(profiles):
        raise ApiError('No such saved server.', 404)
    store_profiles(kept)


@remote_call
def job_cancel(body: Dict[str, Any]) -> None:
    remote_ftp.cancel_job(str(body.get('id') or ''))


def jobs_clear(body: Dict[str, Any]) -> None:
    remote_ftp.clear_finished()


class AppRequestHandler(http.server.BaseHTTPRequestHandler):
    """Web UI and JSON API."""

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _json(self, data: Any, code: int = 200) -> None:
        self._send(code, json.dumps(data).encode('utf-8'), 'application/json; charset=utf-8')

    def _file(self, path: str, base: str) -> None:
        real = os.path.realpath(path)
        if not real.startswith(os.path.realpath(base) + os.sep) or not os.path.isfile(real):
            self.send_error(404)
            return
        ctype = _MIME_TYPES.get(os.path.splitext(real)[1].lower(), 'application/octet-stream')
        try:
            with open(real, 'rb') as f:
                self._send(200, f.read(), ctype)
        except (IOError, OSError, BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if not self._authorized():
            return
        path = self.path.split('?')[0]
        try:
            if path in ('/', '/index.html'):
                self._file(os.path.join(_SCRIPT_DIR, 'index.html'), _SCRIPT_DIR)
            elif path.startswith('/static/'):
                self._file(os.path.join(_STATIC_DIR, path[len('/static/'):]), _STATIC_DIR)
            elif path == '/api/status':
                self._json(CTRL.status())
            elif path == '/api/settings':
                self._json(CTRL.settings_view())
            elif path == '/api/client/state':
                self._json(client_state())
            elif path == '/api/client/list':
                self._json(client_list(self._query().get('path', '')))
            elif path == '/api/jobs':
                self._json({'jobs': remote_ftp.public_jobs()})
            elif path == '/api/files':
                self._json(list_files(self._query().get('path', '')))
            elif path == '/download':
                self._download(self._query().get('path', ''))
            elif path == '/api/help':
                self._send(200, _read_help().encode('utf-8'), 'text/plain; charset=utf-8')
            elif path == '/api/info':
                self._json(_device_info())
            else:
                self.send_error(404)
        except ApiError as e:
            self._json({'error': str(e)}, e.code)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            cp.log('Web error on {}: {}'.format(path, e))
            self._json({'error': 'Internal error'}, 500)

    def _authorized(self) -> bool:
        """HTTP Basic check, only when a web login is set."""
        settings = CTRL.settings or {}
        user, password = settings.get('web_user', ''), settings.get('web_password', '')
        if not user:
            return True
        header = self.headers.get('Authorization', '')
        if header.lower().startswith('basic '):
            try:
                got_user, _, got_pass = base64.b64decode(header[6:]).decode('utf-8').partition(':')
                ok_user = hmac.compare_digest(got_user.encode(), user.encode())
                ok_pass = hmac.compare_digest(got_pass.encode(), password.encode())
                if ok_user and ok_pass:
                    return True
            except Exception:
                pass
        body = b'Login required'
        self.send_response(401)
        self.send_header('WWW-Authenticate', 'Basic realm="ftp_client_server", charset="UTF-8"')
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return False

    def _query(self) -> Dict[str, str]:
        query = urllib.parse.urlparse(self.path).query
        return {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}

    def _download(self, rel: str) -> None:
        full = safe_path(rel)
        if not os.path.isfile(full):
            raise ApiError('File not found.', 404)
        size = os.path.getsize(full)
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(size))
        self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" +
                         urllib.parse.quote(os.path.basename(full)))
        self.end_headers()
        with open(full, 'rb') as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)
        CTRL.add_event('download', 'Web download of {}'.format(CTRL.rel(full)))

    def _upload(self) -> None:
        """Save a raw request body as a file. Query: path (folder), name."""
        # A custom header forces a CORS preflight, which blocks cross-site posts
        if self.headers.get('X-Upload') != '1':
            raise ApiError('Missing upload header.', 400)
        query = self._query()
        name = query.get('name', '')
        if not name or name in ('.', '..') or '/' in name or '\\' in name or '\0' in name:
            raise ApiError('Invalid file name.')
        folder = safe_path(query.get('path', ''))
        if not os.path.isdir(folder):
            raise ApiError('Folder not found.', 404)
        target = os.path.join(folder, name)
        if os.path.isdir(target):
            raise ApiError('A folder with that name exists.', 409)
        length = int(self.headers.get('Content-Length') or 0)
        _, free = _disk_usage(folder)
        reserve = ((CTRL.settings or {}).get('min_free_mb', DEFAULT_MIN_FREE_MB)) * 1024 * 1024
        if free is not None and length + reserve > free:
            raise ApiError('Not enough free space.', 507)
        part = target + '.part'
        done = 0
        try:
            with open(part, 'wb') as f:
                while done < length:
                    chunk = self.rfile.read(min(65536, length - done))
                    if not chunk:
                        break
                    f.write(chunk)
                    done += len(chunk)
            if done != length:
                raise ApiError('Upload was interrupted.')
            os.replace(part, target)
        except Exception:
            try:
                os.remove(part)
            except OSError:
                pass
            raise
        CTRL.add_event('upload', 'Web upload of {} ({} bytes)'.format(CTRL.rel(target), done))
        self._json({'ok': True})

    def do_POST(self):
        if not self._authorized():
            return
        path = self.path.split('?')[0]
        routes = {'/api/settings': apply_settings, '/api/users': apply_user,
                  '/api/users/delete': remove_user, '/api/server': server_control,
                  '/api/files/mkdir': files_mkdir, '/api/files/rename': files_rename,
                  '/api/files/delete': files_delete,
                  '/api/client/connect': client_connect,
                  '/api/client/disconnect': client_disconnect,
                  '/api/client/profile': profile_save,
                  '/api/client/profile/delete': profile_delete,
                  '/api/client/download': client_download,
                  '/api/client/upload': client_upload,
                  '/api/client/mkdir': client_mkdir,
                  '/api/client/delete': client_delete,
                  '/api/jobs/cancel': job_cancel, '/api/jobs/clear': jobs_clear}
        try:
            if path == '/api/upload':
                self._upload()
                return
            if path not in routes:
                self.send_error(404)
                return
            # Requiring JSON blocks simple cross-site form posts
            if not self.headers.get('Content-Type', '').startswith('application/json'):
                raise ApiError('Content-Type must be application/json.', 415)
            length = int(self.headers.get('Content-Length') or 0)
            if length > MAX_BODY:
                raise ApiError('Request too large.', 413)
            body = json.loads(self.rfile.read(length).decode('utf-8') or '{}')
            if not isinstance(body, dict):
                raise ApiError('Expected a JSON object.')
            result = routes[path](body) or {}
            self._json(dict(result, ok=True))
        except ApiError as e:
            self._json({'error': str(e)}, e.code)
        except (ValueError, UnicodeDecodeError):
            self._json({'error': 'Invalid request body.'}, 400)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            cp.log('Web error on {}: {}'.format(path, e))
            self._json({'error': 'Internal error'}, 500)

    def log_message(self, format, *args):
        pass  # keep the router log free of per-request noise


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> None:
    global WEB_PORT
    app_name, version = _read_package_ini()
    cp.log('Starting {} v{}...'.format(app_name, version))

    ftp_log = logging.getLogger('pyftpdlib')
    ftp_log.addHandler(_CpLogHandler())
    ftp_log.setLevel(logging.WARNING)
    ftp_log.propagate = False

    def _on_term(signum, frame):
        raise KeyboardInterrupt()

    try:
        signal.signal(signal.SIGTERM, _on_term)
    except Exception:
        pass

    # Load settings first so the web login (if any) applies from the first request
    CTRL.settings = load_settings()
    CTRL.reload_requested = False

    httpd = cp.start_web_server(AppRequestHandler)
    if httpd is None:
        sys.exit(1)  # local run only; the reason is already printed
    WEB_PORT = httpd.server_port

    try:
        while True:
            try:
                CTRL.tick()
            except Exception as e:
                cp.log('FTP server error: {}'.format(e))
            CTRL.wake.wait(5)
            CTRL.wake.clear()
    except KeyboardInterrupt:
        pass
    finally:
        CTRL.shutdown()
        httpd.shutdown()
        httpd.server_close()


if __name__ == '__main__':
    main()
