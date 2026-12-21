#!/usr/bin/env python3
"""GPS_NMEA_converter - receive NMEA sentences, convert GN talker IDs to GP, forward to a server.

Listens for NMEA text on a TCP and/or UDP port (default 10000), rewrites the
talker ID to GP (for example GNRMC -> GPRMC) with a recalculated checksum for
the sentence types in the sentence_types setting (default RMC), and forwards
the result to a TCP or UDP server. A web UI shows status, recent sentences, and
the settings.

Settings live in SDK appdata (see readme.md); anything not set uses the
default in CONFIG_SPEC below.
"""

import collections
import configparser
import http.server
import json
import os
import queue
import re
import signal
import socket
import sys
import threading
import time
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

import cp

try:
    from pynmeagps import NMEAReader, VALCKSUM
except Exception:  # pragma: no cover - library is bundled with the app
    NMEAReader = None
    VALCKSUM = 1

ON_ROUTER = os.path.exists('/var/tmp/cs.sock')
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# name -> (type, default, description). Types: int, str, bool.
CONFIG_SPEC = {
    'listen_port': ('int', 10000),
    'listen_protocol': ('str', 'both'),      # tcp | udp | both
    'server_host': ('str', ''),              # empty = do not forward
    'server_port': ('int', 10001),
    'server_protocol': ('str', 'tcp'),       # tcp | udp
    'source_talkers': ('str', 'GN'),         # talkers to convert, or *
    'sentence_types': ('str', 'RMC'),        # sentence types to convert, or *
    'drop_no_fix': ('bool', False),          # drop GGA quality 0 / RMC status V
    'keep_prefix': ('bool', True),           # keep a leading "hostname," on output
    'min_interval': ('int', 0),              # seconds between sends of each sentence type, 0 = all
    'line_ending': ('str', 'crlf'),          # crlf | lf | none
    'history_size': ('int', 50),             # recent sentences kept per list
}
CHOICES = {
    'listen_protocol': ('tcp', 'udp', 'both'),
    'server_protocol': ('tcp', 'udp'),
    'line_ending': ('crlf', 'lf', 'none'),
}
INT_RANGES = {
    'listen_port': (1, 65535),
    'server_port': (1, 65535),
    'min_interval': (0, 3600),
    'history_size': (10, 500),
}
HOST_RE = re.compile(r'^[A-Za-z0-9]([A-Za-z0-9.\-]{0,251}[A-Za-z0-9])?$')
TALKER_RE = re.compile(r'^[A-Z]{2}$')
LINE_ENDINGS = {'crlf': b'\r\n', 'lf': b'\n', 'none': b''}

_cfg_lock = threading.Lock()
CFG = {k: v[1] for k, v in CONFIG_SPEC.items()}   # effective settings
CFG_FROM_APPDATA = set()                          # keys set by the user


def _parse_value(name, raw):
    """Convert a raw appdata/JSON value to the setting's type, or raise."""
    kind = CONFIG_SPEC[name][0]
    if kind == 'bool':
        if isinstance(raw, bool):
            return raw
        text = str(raw).strip().lower()
        if text in ('1', 'true', 'yes', 'on'):
            return True
        if text in ('0', 'false', 'no', 'off', ''):
            return False
        raise ValueError('must be true or false')
    if kind == 'int':
        if isinstance(raw, bool):
            raise ValueError('must be a number')
        value = int(str(raw).strip())
        lo, hi = INT_RANGES[name]
        if value < lo or value > hi:
            raise ValueError('must be between {} and {}'.format(lo, hi))
        return value
    value = str(raw).strip()
    if name in CHOICES:
        value = value.lower()
        if value not in CHOICES[name]:
            raise ValueError('must be one of: ' + ', '.join(CHOICES[name]))
    elif name == 'server_host':
        if value and not HOST_RE.match(value):
            raise ValueError('not a valid host name or IP address')
    elif name == 'sentence_types':
        value = value.upper().replace(' ', '')
        if value != '*':
            parts = [p for p in value.split(',') if p]
            if not parts or not all(re.match(r'^[A-Z0-9]{3}$', p) for p in parts):
                raise ValueError('use 3-letter types such as RMC,GGA, or *')
            value = ','.join(parts)
    elif name == 'source_talkers':
        value = value.upper().replace(' ', '')
        if value != '*':
            parts = [p for p in value.split(',') if p]
            if not parts or not all(TALKER_RE.match(p) for p in parts):
                raise ValueError('use 2-letter talker IDs separated by commas, or *')
            value = ','.join(parts)
    return value


def load_config():
    """Read settings from appdata; unset or invalid fields keep the default."""
    cfg = {k: v[1] for k, v in CONFIG_SPEC.items()}
    from_appdata = set()
    try:
        entries = cp.get_appdata() or []
        stored = {str(e.get('name', '')).lower(): e.get('value') for e in entries}
        for name in CONFIG_SPEC:
            if name in stored and stored[name] is not None:
                try:
                    cfg[name] = _parse_value(name, stored[name])
                    from_appdata.add(name)
                except Exception as e:
                    cp.log('Ignoring appdata {}={!r}: {}'.format(name, stored[name], e))
    except Exception as e:
        cp.log('Error reading appdata: {}'.format(e))
    with _cfg_lock:
        CFG.clear()
        CFG.update(cfg)
        CFG_FROM_APPDATA.clear()
        CFG_FROM_APPDATA.update(from_appdata)


def get_cfg():
    with _cfg_lock:
        return dict(CFG)


def save_config(incoming):
    """Validate and store settings. Returns (ok, errors, changed_names).

    Values equal to the default are not stored (the appdata entry is removed
    instead) so NCM group settings are never overridden by written defaults.
    """
    errors = {}
    clean = {}
    for name in CONFIG_SPEC:
        if name not in incoming:
            continue
        try:
            clean[name] = _parse_value(name, incoming[name])
        except Exception as e:
            errors[name] = str(e)
    if errors:
        return False, errors, []

    with _cfg_lock:
        current = dict(CFG)
        stored = set(CFG_FROM_APPDATA)
    changed = []
    for name, value in clean.items():
        default = CONFIG_SPEC[name][1]
        if value == current[name] and (name in stored or value == default):
            continue
        changed.append(name)
        if value == default:
            if name in stored:
                cp.delete_appdata(name)
        else:
            text = ('true' if value else 'false') if isinstance(value, bool) else str(value)
            cp.put_appdata(name, text)
    if changed:
        load_config()
    return True, {}, changed


# ---------------------------------------------------------------------------
# Shared state
# ---------------------------------------------------------------------------

STOP = threading.Event()
_state_lock = threading.Lock()
RX_HISTORY = collections.deque(maxlen=500)
TX_HISTORY = collections.deque(maxlen=500)
STATS = {
    'received': 0, 'converted': 0, 'passed': 0, 'ignored': 0,
    'invalid': 0, 'filtered': 0, 'sent': 0, 'send_failed': 0, 'not_sent': 0,
    'last_rx': 0.0, 'last_tx': 0.0,
}
LISTENER = {'state': 'starting', 'detail': '', 'clients': {}}   # clients: addr -> since
SENDER = {'state': 'idle', 'detail': ''}
LAST_FIX = {}
_last_sent_at = {}     # sentence type -> time of last send
WEB_PORT = None
SEND_Q = queue.Queue(maxsize=200)


def _stamp(t):
    return datetime.fromtimestamp(t).strftime('%H:%M:%S')


def _add_history(dq, entry, limit):
    with _state_lock:
        dq.appendleft(entry)
        while len(dq) > limit:
            dq.pop()


# ---------------------------------------------------------------------------
# Sentence processing
# ---------------------------------------------------------------------------

def _checksum(body):
    value = 0
    for ch in body.encode('ascii', 'replace'):
        value ^= ch
    return '{:02X}'.format(value)


def _sentence_info(sentence, msg_id):
    """Parse a GGA or RMC sentence with pynmeagps for display and filtering.

    Returns a dict with 'kind' and 'valid' (has a fix), or None.
    """
    if NMEAReader is None or msg_id not in ('GGA', 'RMC'):
        return None
    try:
        msg = NMEAReader.parse(sentence, validate=VALCKSUM)
        if msg_id == 'GGA':
            quality = int(msg.quality) if str(msg.quality) != '' else 0
            return {'kind': 'GGA', 'valid': quality != 0, 'quality': quality,
                    'lat': msg.lat, 'lon': msg.lon, 'alt': msg.alt,
                    'numSV': msg.numSV}
        return {'kind': 'RMC', 'valid': msg.status == 'A', 'status': msg.status,
                'lat': msg.lat, 'lon': msg.lon, 'spd': msg.spd, 'cog': msg.cog}
    except Exception:
        return None


def _type_ok(msg_id, cfg):
    wanted = cfg['sentence_types']
    return wanted == '*' or msg_id in wanted.split(',')


def _talker_ok(talker, cfg):
    allowed = cfg['source_talkers']
    return allowed == '*' or talker in allowed.split(',')


def process_line(line, cfg, now):
    """Convert one received line.

    Returns (outcome, output_sentence_or_None, note, gga_info_or_None).
    Outcomes: converted, passed, ignored, invalid, filtered.
    """
    text = line.strip()
    if text.startswith('\ufeff'):
        text = text[1:]
    # The router may put its hostname in front: "Bus1234,$GNGGA,...*77"
    prefix = ''
    start = text.find('$')
    if 0 < start <= 64 and '*' not in text[:start]:
        prefix, text = text[:start], text[start:]
    if not text.startswith('$'):
        return 'invalid', None, 'Not an NMEA sentence', None
    body, star, given = text[1:].partition('*')
    if star:
        given = given.strip().upper()
        if not re.match(r'^[0-9A-F]{2}$', given):
            return 'invalid', None, 'Malformed checksum', None
        if given != _checksum(body):
            return 'invalid', None, 'Bad checksum (expected {})'.format(_checksum(body)), None
    if body.startswith('P'):
        return 'ignored', None, 'Proprietary sentence', None
    if not re.match(r'^[A-Z]{2}[A-Z0-9]{3}(,|$)', body):
        return 'invalid', None, 'Unrecognized sentence header', None

    talker, msg_id = body[:2], body[2:5]
    if not _talker_ok(talker, cfg):
        return 'ignored', None, 'Talker {} not in source talkers'.format(talker), None
    if not _type_ok(msg_id, cfg):
        return 'ignored', None, '{} not in sentence types'.format(msg_id), None

    new_body = 'GP' + body[2:]
    out = '${}*{}'.format(new_body, _checksum(new_body))
    if prefix and cfg['keep_prefix']:
        out = prefix + out
    outcome = 'converted' if talker != 'GP' else 'passed'
    info = _sentence_info(out[len(prefix):] if prefix and cfg['keep_prefix'] else out,
                          msg_id)
    if cfg['drop_no_fix'] and info is not None and not info['valid']:
        return 'filtered', None, 'No fix', info
    gap = cfg['min_interval']
    if gap and now - _last_sent_at.get(msg_id, 0.0) < gap:
        return 'filtered', None, 'Rate limited ({}s)'.format(gap), info
    _last_sent_at[msg_id] = now
    note = ''
    if prefix:
        note = 'Prefix "{}" {}'.format(prefix, 'kept' if cfg['keep_prefix'] else 'removed')
    return outcome, out, note, info


def handle_line(line, src):
    """Process one received line, record it, and queue the result for sending."""
    if not line.strip():
        return
    cfg = get_cfg()
    now = time.time()
    outcome, out, note, info = process_line(line, cfg, now)
    with _state_lock:
        STATS['received'] += 1
        STATS['last_rx'] = now
        STATS[outcome] += 1
        if info and info.get('lat') not in (None, ''):
            LAST_FIX.clear()
            LAST_FIX.update(info)
            LAST_FIX['at'] = now
    _add_history(RX_HISTORY, {
        't': now, 'src': src, 'raw': line.strip()[:200],
        'outcome': outcome, 'note': note, 'out': out,
    }, cfg['history_size'])
    if out is None:
        return
    if not cfg['server_host']:
        with _state_lock:
            STATS['not_sent'] += 1
        return
    try:
        SEND_Q.put_nowait(out)
    except queue.Full:
        try:
            SEND_Q.get_nowait()      # drop the oldest; stale fixes are worthless
        except queue.Empty:
            pass
        try:
            SEND_Q.put_nowait(out)
        except queue.Full:
            pass


# ---------------------------------------------------------------------------
# Receiving (TCP + UDP)
# ---------------------------------------------------------------------------

def _split_lines(data):
    return data.replace(b'\r', b'\n').split(b'\n')


def _tcp_client(conn, addr, stop):
    label = '{}:{}'.format(addr[0], addr[1])
    with _state_lock:
        LISTENER['clients'][label] = time.time()
    buf = b''
    try:
        conn.settimeout(1.0)
        while not stop.is_set() and not STOP.is_set():
            try:
                data = conn.recv(4096)
            except socket.timeout:
                continue
            except OSError:
                break
            if not data:
                break
            buf += data
            lines = _split_lines(buf)
            buf = lines.pop()
            if len(buf) > 4096:
                buf = b''            # no line ending in sight; discard
            for raw in lines:
                handle_line(raw.decode('ascii', 'replace'), 'tcp ' + label)
    finally:
        try:
            conn.close()
        except Exception:
            pass
        with _state_lock:
            LISTENER['clients'].pop(label, None)


def _tcp_accept(srv, stop):
    srv.settimeout(1.0)
    while not stop.is_set() and not STOP.is_set():
        try:
            conn, addr = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        threading.Thread(target=_tcp_client, args=(conn, addr, stop), daemon=True).start()


def _udp_loop(sock, stop):
    sock.settimeout(1.0)
    while not stop.is_set() and not STOP.is_set():
        try:
            data, addr = sock.recvfrom(4096)
        except socket.timeout:
            continue
        except OSError:
            break
        src = 'udp {}:{}'.format(addr[0], addr[1])
        for raw in _split_lines(data):
            handle_line(raw.decode('ascii', 'replace'), src)


class Listeners(object):
    """The TCP and/or UDP sockets for one (port, protocol) setting."""

    def __init__(self, port, proto):
        self.port, self.proto = port, proto
        self.stop = threading.Event()
        self.socks = []

    def start(self):
        try:
            if self.proto in ('tcp', 'both'):
                srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                srv.bind(('0.0.0.0', self.port))
                srv.listen(8)
                self.socks.append(srv)
                threading.Thread(target=_tcp_accept, args=(srv, self.stop), daemon=True).start()
            if self.proto in ('udp', 'both'):
                usock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                usock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                usock.bind(('0.0.0.0', self.port))
                self.socks.append(usock)
                threading.Thread(target=_udp_loop, args=(usock, self.stop), daemon=True).start()
        except Exception:
            self.close()
            raise

    def close(self):
        self.stop.set()
        for s in self.socks:
            try:
                s.close()
            except Exception:
                pass
        self.socks = []


def listener_manager():
    """Keep the listeners matching the current settings; retry if the bind fails."""
    current = None
    active_key = None
    while not STOP.is_set():
        cfg = get_cfg()
        key = (cfg['listen_port'], cfg['listen_protocol'])
        if key != active_key:
            if current:
                current.close()
                current = None
            with _state_lock:
                LISTENER['clients'].clear()
            try:
                current = Listeners(*key)
                current.start()
                active_key = key
                with _state_lock:
                    LISTENER['state'] = 'listening'
                    LISTENER['detail'] = '{} {}'.format(key[1].upper(), key[0])
                cp.log('Listening on {} port {}'.format(key[1], key[0]))
            except Exception as e:
                current = None
                active_key = None
                with _state_lock:
                    LISTENER['state'] = 'error'
                    LISTENER['detail'] = 'Cannot bind port {}: {}'.format(key[0], e)
                cp.log(LISTENER['detail'])
                STOP.wait(10)
                continue
        STOP.wait(1)
    if current:
        current.close()


# ---------------------------------------------------------------------------
# Sending (TCP client or UDP datagrams)
# ---------------------------------------------------------------------------

def _close(sock):
    if sock is not None:
        try:
            sock.close()
        except Exception:
            pass


def _transmit(sock, cfg, payload):
    """Send payload; return the (possibly new) socket. Raises on failure."""
    host, port = cfg['server_host'], cfg['server_port']
    if cfg['server_protocol'] == 'udp':
        if sock is None:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.sendto(payload, (host, port))
    else:
        if sock is None:
            sock = socket.create_connection((host, port), timeout=5)
            sock.settimeout(5)
        sock.sendall(payload)
    return sock


def sender_loop():
    sock = None
    key = None
    while not STOP.is_set():
        try:
            sentence = SEND_Q.get(timeout=1)
        except queue.Empty:
            continue
        cfg = get_cfg()
        if not cfg['server_host']:
            continue
        new_key = (cfg['server_host'], cfg['server_port'], cfg['server_protocol'])
        if new_key != key:
            _close(sock)
            sock, key = None, new_key
        payload = sentence.encode('ascii') + LINE_ENDINGS[cfg['line_ending']]
        error = ''
        for _attempt in range(2):        # a stale TCP connection gets one reconnect
            try:
                sock = _transmit(sock, cfg, payload)
                error = ''
                break
            except Exception as e:
                error = str(e) or e.__class__.__name__
                _close(sock)
                sock = None
        now = time.time()
        target = '{}://{}:{}'.format(cfg['server_protocol'], cfg['server_host'],
                                     cfg['server_port'])
        with _state_lock:
            if error:
                STATS['send_failed'] += 1
                SENDER['state'] = 'error'
                SENDER['detail'] = '{}: {}'.format(target, error)
            else:
                STATS['sent'] += 1
                STATS['last_tx'] = now
                SENDER['state'] = 'ok'
                SENDER['detail'] = target
        _add_history(TX_HISTORY, {
            't': now, 'text': sentence, 'target': target,
            'ok': not error, 'error': error,
        }, cfg['history_size'])
        if error:
            STOP.wait(2)                 # brief backoff before the next attempt
    _close(sock)


# ---------------------------------------------------------------------------
# Web UI
# ---------------------------------------------------------------------------

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8', '.png': 'image/png',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff': 'font/woff',
    '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.json': 'application/json',
}


def _read_package_ini():
    ini_path = os.path.join(_SCRIPT_DIR, 'package.ini')
    app_name, version = 'GPS_NMEA_converter', '0.0.0'
    try:
        config = configparser.ConfigParser()
        config.read(ini_path)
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


def _device_info():
    _, version = _read_package_ini()
    info = {'router_model': 'N/A', 'serial_number': 'N/A', 'mac_address': 'N/A',
            'firmware_version': 'N/A', 'app_version': version, 'web_port': WEB_PORT}
    paths = {'router_model': 'status/product_info/product_name',
             'serial_number': 'status/product_info/manufacturing/serial_num',
             'mac_address': 'status/product_info/mac0'}
    for key, path in paths.items():
        try:
            val = cp.get(path)
            if val:
                info[key] = str(val)
        except Exception:
            pass
    try:
        parts = [cp.get('status/fw_info/' + p) for p in ('major_version', 'minor_version',
                                                          'patch_version')]
        parts = [str(p) for p in parts if p not in (None, '')]
        if len(parts) >= 2:
            info['firmware_version'] = '.'.join(parts)
    except Exception:
        pass
    return info


GPS_CONN_PATH = 'config/system/gps/connections'
GPS_CONN_NAME = 'GPS_NMEA_converter'
LOOPBACK_HOSTS = ('127.0.0.1', 'localhost', '::1')
_gps_check = {'at': 0.0, 'result': None}


def check_gps_send_to_server(cfg):
    """Is a GPS send-to-server connection pointed at this app's listener?

    Returns True/False, or None when the router config could not be read.
    """
    try:
        conns = cp.get(GPS_CONN_PATH)
    except Exception as e:
        cp.log('Error reading GPS connections: {}'.format(e))
        return None
    if not isinstance(conns, list):
        return None
    for conn in conns:
        try:
            client = conn.get('client') or {}
            if not conn.get('enabled') or conn.get('language') != 'nmea':
                continue
            if client.get('destination') != 'server':
                continue
            if str(client.get('server', '')).strip().lower() not in LOOPBACK_HOSTS:
                continue
            if int(client.get('port', 0)) != cfg['listen_port']:
                continue
            proto = cfg['listen_protocol']
            if client.get('useudp'):
                if proto in ('udp', 'both'):
                    return True
            elif proto in ('tcp', 'both'):
                return True
        except Exception:
            continue
    return False


def gps_config_status(force=False):
    """check_gps_send_to_server with a 10 s cache so UI polling stays cheap."""
    cfg = get_cfg()
    now = time.time()
    with _state_lock:
        cached = _gps_check['result']
        fresh = now - _gps_check['at'] < 10
    if cached is not None and fresh and not force and cached[0] == (
            cfg['listen_port'], cfg['listen_protocol']):
        return cached[1]
    result = check_gps_send_to_server(cfg)
    with _state_lock:
        _gps_check['at'] = now
        _gps_check['result'] = ((cfg['listen_port'], cfg['listen_protocol']), result)
    return result


def add_gps_config():
    """Create a send-to-server connection to 127.0.0.1:<listen_port>. Returns (ok, message)."""
    cfg = get_cfg()
    use_udp = cfg['listen_protocol'] in ('udp', 'both')
    entry = {
        'client': {
            'destination': 'server',
            'num_sentences': 1000,
            'port': cfg['listen_port'],
            'server': '127.0.0.1',
            'time_interval': {'enabled': False, 'end_time': '5:00 PM',
                              'start_time': '9:00 AM'},
            'useudp': use_udp,
        },
        'distance_interval_meters': 0,
        'enabled': True,
        'interval': 1,
        'language': 'nmea',
        'name': GPS_CONN_NAME,
        'nmea': {
            'custom_id': 'system_id', 'custom_string': '', 'include_id': True,
            'prepend_id': False, 'provide_gga': True, 'provide_gns': True,
            'provide_gsa': False, 'provide_gsv': False, 'provide_rmc': True,
            'provide_vtg': False,
        },
        'stationary_distance_threshold_meters': 20,
        'stationary_movement_event_threshold_seconds': 0,
        'stationary_time_interval_seconds': 0,
    }
    try:
        res = cp.post(GPS_CONN_PATH, entry)
    except Exception as e:
        return False, str(e)
    # On-router: {'status': 'ok'|'error'|...}; local REST: {'success': bool}.
    if not isinstance(res, dict):
        return False, 'No response from the router'
    if res.get('status') not in (None, 'ok') or res.get('success') is False:
        return False, str(res.get('data') or res.get('reason') or res)
    cp.log('Added GPS send-to-server connection to 127.0.0.1:{} ({})'.format(
        cfg['listen_port'], 'UDP' if use_udp else 'TCP'))
    return True, ''


def build_status():
    now = time.time()
    cfg = get_cfg()
    with _state_lock:
        stats = dict(STATS)
        listener = {'state': LISTENER['state'], 'detail': LISTENER['detail'],
                    'clients': [{'addr': a, 'since_ago': int(now - t)}
                                for a, t in LISTENER['clients'].items()]}
        sender = dict(SENDER)
        fix = dict(LAST_FIX)
        rx = list(RX_HISTORY)[:cfg['history_size']]
        tx = list(TX_HISTORY)[:cfg['history_size']]
    if not cfg['server_host']:
        sender = {'state': 'disabled', 'detail': 'No server configured'}
    stats['last_rx_ago'] = int(now - stats['last_rx']) if stats['last_rx'] else None
    stats['last_tx_ago'] = int(now - stats['last_tx']) if stats['last_tx'] else None
    del stats['last_rx'], stats['last_tx']
    if fix:
        fix['ago'] = int(now - fix.pop('at'))
    return {
        'listener': listener, 'sender': sender, 'stats': stats, 'fix': fix or None,
        'gps_send_configured': gps_config_status(), 'listen_port': cfg['listen_port'],
        'queue': SEND_Q.qsize(), 'server_time': datetime.now().strftime('%H:%M:%S'),
        'rx': [dict(e, time=_stamp(e['t']), ago=int(now - e['t'])) for e in rx],
        'tx': [dict(e, time=_stamp(e['t']), ago=int(now - e['t'])) for e in tx],
    }


def build_config():
    with _cfg_lock:
        values = dict(CFG)
        stored = sorted(CFG_FROM_APPDATA)
    return {'config': values, 'defaults': {k: v[1] for k, v in CONFIG_SPEC.items()},
            'stored': stored, 'web_port': WEB_PORT}


def clear_history():
    with _state_lock:
        RX_HISTORY.clear()
        TX_HISTORY.clear()
        for key in STATS:
            STATS[key] = 0 if key not in ('last_rx', 'last_tx') else 0.0
        LAST_FIX.clear()


class AppRequestHandler(http.server.BaseHTTPRequestHandler):
    """Static files plus the JSON API."""

    def _send(self, body, ctype, code=200):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(json.dumps(obj).encode('utf-8'), 'application/json; charset=utf-8', code)

    def _file(self, path):
        full = os.path.normpath(os.path.join(_SCRIPT_DIR, path))
        if not full.startswith(_STATIC_DIR + os.sep) and \
                full != os.path.join(_SCRIPT_DIR, 'index.html'):
            self.send_error(404)
            return
        try:
            with open(full, 'rb') as f:
                body = f.read()
        except (IOError, OSError):
            self.send_error(404)
            return
        ctype = _MIME_TYPES.get(os.path.splitext(full)[1].lower(), 'application/octet-stream')
        self._send(body, ctype)

    def do_GET(self):
        try:
            path = self.path.split('?')[0]
            if path in ('/', '/index.html'):
                self._file('index.html')
            elif path == '/api/status':
                self._json(build_status())
            elif path == '/api/config':
                self._json(build_config())
            elif path == '/api/info':
                self._json(_device_info())
            elif path == '/api/help':
                for name in ('readme.md', 'README.md'):
                    try:
                        with open(os.path.join(_SCRIPT_DIR, name), 'rb') as f:
                            self._send(f.read(), 'text/plain; charset=utf-8')
                            return
                    except (IOError, OSError):
                        continue
                self._send(b'Help not available.', 'text/plain; charset=utf-8')
            elif path.startswith('/static/'):
                self._file(path.lstrip('/'))
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            cp.log('Web GET error: {}'.format(e))

    def do_POST(self):
        try:
            path = self.path.split('?')[0]
            length = int(self.headers.get('Content-Length') or 0)
            if length > 16384:
                self._json({'ok': False, 'error': 'Request too large'}, 413)
                return
            raw = self.rfile.read(length) if length else b'{}'
            data = json.loads(raw.decode('utf-8') or '{}')
            if path == '/api/config':
                if not isinstance(data, dict):
                    self._json({'ok': False, 'error': 'Expected an object'}, 400)
                    return
                ok, errors, changed = save_config(data)
                if ok:
                    cp.log('Settings saved: {}'.format(', '.join(changed) or 'no changes'))
                    self._json({'ok': True, 'changed': changed, 'config': build_config()})
                else:
                    self._json({'ok': False, 'errors': errors}, 400)
            elif path == '/api/gps-config/add':
                if gps_config_status(force=True):
                    self._json({'ok': True, 'already': True})
                    return
                ok, err = add_gps_config()
                configured = gps_config_status(force=True) if ok else None
                self._json({'ok': ok, 'error': err, 'configured': configured},
                           200 if ok else 500)
            elif path == '/api/clear':
                clear_history()
                self._json({'ok': True})
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except ValueError:
            self._json({'ok': False, 'error': 'Invalid JSON'}, 400)
        except Exception as e:
            cp.log('Web POST error: {}'.format(e))
            self._json({'ok': False, 'error': str(e)}, 500)

    def log_message(self, format, *args):
        pass    # the UI polls every couple of seconds; do not flood the log


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    global WEB_PORT
    app_name, version = _read_package_ini()
    cp.log('Starting {} v{}...'.format(app_name, version))
    load_config()

    def _shutdown(signum, frame):
        STOP.set()
    try:
        signal.signal(signal.SIGTERM, _shutdown)
        signal.signal(signal.SIGINT, _shutdown)
    except Exception:
        pass

    httpd = cp.start_web_server(AppRequestHandler)
    if httpd is None:
        sys.exit(1)      # local run only; on the router a failure stops the app
    WEB_PORT = httpd.server_port

    threading.Thread(target=listener_manager, daemon=True).start()
    threading.Thread(target=sender_loop, daemon=True).start()

    while not STOP.is_set():
        STOP.wait(1)
    try:
        httpd.shutdown()
        httpd.server_close()
    except Exception:
        pass


if __name__ == '__main__':
    main()
