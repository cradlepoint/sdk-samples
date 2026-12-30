"""signal_alert - alert NetCloud when modem signal drops below thresholds.

Watches signal metrics (RSRP, RSRQ, SINR, ...) on every modem that reports
them. Sends one NCM alert, with GPS position when available, when a metric
crosses below its threshold, and one when it has stayed back above the
threshold for the recovery time. A web UI shows live status and alert
history and edits the settings.

Settings live in appdata, using the same fields as earlier versions so
existing NCM group SDK Data keeps working:
  signal_metrics                  comma-separated metric names (RSRP,RSRQ)
  <METRIC>                        threshold for that metric, e.g. RSRP=-111
  signal_alert_recovery_seconds   seconds above threshold before recovery (60)
  signal_alert_poll_interval      seconds between signal reads (5)
  signal_alert_web_port           web UI port (see cp.start_web_server)
Defaults are applied in code and never written to appdata.
"""
import collections
import configparser
import json
import os
import re
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import cp

APP_NAME = 'signal_alert'
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')
_STATE_DIR = 'tmp'
_HISTORY_FILE = os.path.join(_STATE_DIR, 'alert_history.json')

FIELD_METRICS = 'signal_metrics'
FIELD_RECOVERY = 'signal_alert_recovery_seconds'
FIELD_POLL = 'signal_alert_poll_interval'
FIELD_WEB_PORT = 'signal_alert_web_port'

DEFAULT_SIGNAL_METRICS = 'RSRP,RSRQ'
DEFAULT_THRESHOLDS = {'RSRP': -111.0, 'RSRQ': -12.0}
DEFAULT_RECOVERY = 60
DEFAULT_POLL = 5
RECOVERY_RANGE = (0, 3600)
POLL_RANGE = (1, 300)
THRESHOLD_RANGE = (-1000.0, 1000.0)

# Metrics the modem diagnostics can report, offered in the web UI.
# 5G SA reports only the _5G set, LTE only the plain set, 5G NSA both.
KNOWN_METRICS = collections.OrderedDict([
    ('RSRP', ('Reference Signal Received Power', 'dBm')),
    ('RSRQ', ('Reference Signal Received Quality', 'dB')),
    ('SINR', ('Signal to Interference plus Noise Ratio', 'dB')),
    ('DBM', ('Signal strength', 'dBm')),
    ('SS', ('Signal strength', '%')),
    ('RSRP_5G', ('5G Reference Signal Received Power', 'dBm')),
    ('RSRQ_5G', ('5G Reference Signal Received Quality', 'dB')),
    ('SINR_5G', ('5G Signal to Interference plus Noise Ratio', 'dB')),
])
_METRIC_NAME_RE = re.compile(r'^[A-Z][A-Z0-9_]{0,31}$')
_RESERVED_NAMES = {FIELD_METRICS.upper(), FIELD_RECOVERY.upper(),
                   FIELD_POLL.upper(), FIELD_WEB_PORT.upper()}

DISCOVERY_INTERVAL = 30  # seconds between full status/wan/devices reads
HISTORY_MAX = 100

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.json': 'application/json',
}

_shutdown = threading.Event()


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _app_version() -> str:
    try:
        parser = configparser.ConfigParser()
        parser.read(os.path.join(_SCRIPT_DIR, 'package.ini'))
        for section in parser.sections():
            return '%s.%s.%s' % (
                parser.get(section, 'version_major', fallback='0'),
                parser.get(section, 'version_minor', fallback='0'),
                parser.get(section, 'version_patch', fallback='0'))
    except Exception:
        pass
    return '0.0.0'


def _to_number(value: Any) -> Optional[float]:
    """Parse a diagnostics or appdata value. '', 'None', 'Unknown' -> None."""
    if value is None:
        return None
    text = str(value).strip()
    if not text or text.lower() in ('none', 'unknown', 'n/a'):
        return None
    try:
        return float(text)
    except (TypeError, ValueError):
        return None


def _fmt(number: Optional[float]) -> str:
    """-111.0 -> '-111', 15.2 -> '15.2'."""
    if number is None:
        return ''
    if float(number).is_integer():
        return str(int(number))
    return ('%.2f' % number).rstrip('0').rstrip('.')


def _local_time(ts: float) -> str:
    return time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(ts))


# ---------------------------------------------------------------------------
# Configuration (appdata)
# ---------------------------------------------------------------------------

def _read_appdata() -> Dict[str, Tuple[str, str]]:
    """All appdata as {lower_name: (stored_name, value)}. One API read."""
    result = {}
    try:
        entries = cp.get_appdata() or []
        for entry in entries:
            name = str(entry.get('name', ''))
            if name:
                result[name.lower()] = (name, str(entry.get('value', '')))
    except Exception as e:
        cp.log('Error reading appdata: %s' % e)
    return result


def _clamp_int(raw: Optional[str], bounds: Tuple[int, int], default: int) -> int:
    number = _to_number(raw)
    if number is None:
        return default
    return int(max(bounds[0], min(bounds[1], number)))


def load_config() -> Dict[str, Any]:
    """Effective config from appdata, with in-code defaults for gaps.

    Returns a dict with:
      metrics   OrderedDict name -> threshold (float), only metrics that have
                a usable threshold
      skipped   {name: reason} for listed metrics that are not monitored
      recovery_seconds, poll_interval  ints
      stored    set of lower-case appdata names this app reads that exist
    """
    appdata = _read_appdata()
    stored = set()

    def stored_value(field: str) -> Optional[str]:
        item = appdata.get(field.lower())
        if item is None:
            return None
        stored.add(field.lower())
        return item[1]

    raw_list = stored_value(FIELD_METRICS)
    if raw_list is None or not raw_list.strip():
        raw_list = DEFAULT_SIGNAL_METRICS
    names = []
    for part in raw_list.split(','):
        name = part.strip().upper()
        if name and name not in names:
            names.append(name)

    metrics = collections.OrderedDict()
    skipped = {}
    for name in names:
        raw = stored_value(name)
        if raw is None or not raw.strip():
            if name in DEFAULT_THRESHOLDS:
                metrics[name] = DEFAULT_THRESHOLDS[name]
            else:
                skipped[name] = 'no threshold set'
            continue
        number = _to_number(raw)
        if number is None:
            skipped[name] = 'invalid threshold %r' % raw
        else:
            metrics[name] = number

    recovery = _clamp_int(stored_value(FIELD_RECOVERY), RECOVERY_RANGE,
                          DEFAULT_RECOVERY)
    poll = _clamp_int(stored_value(FIELD_POLL), POLL_RANGE, DEFAULT_POLL)
    return {'metrics': metrics, 'skipped': skipped,
            'recovery_seconds': recovery, 'poll_interval': poll,
            'stored': stored}


def _config_signature(conf: Dict[str, Any]) -> Tuple:
    return (tuple(conf['metrics'].items()), tuple(sorted(conf['skipped'])),
            conf['recovery_seconds'], conf['poll_interval'])


def validate_submission(data: Dict[str, Any], current: Dict[str, Any],
                        reported: List[str]) -> Tuple[Optional[Dict], str]:
    """Check a settings submission from the web UI.

    Returns (clean, '') or (None, error message). Metric names are limited
    to known metrics, ones a modem reports, or ones already configured, so
    a typo cannot overwrite another app's appdata field.
    """
    raw_metrics = data.get('metrics')
    if not isinstance(raw_metrics, list) or not raw_metrics:
        return None, 'Add at least one metric to monitor.'
    allowed = set(KNOWN_METRICS) | set(reported) | set(current['metrics']) \
        | set(current['skipped'])
    metrics = collections.OrderedDict()
    for item in raw_metrics:
        if not isinstance(item, dict):
            return None, 'Invalid metric entry.'
        name = str(item.get('name', '')).strip().upper()
        if not _METRIC_NAME_RE.match(name) or name in _RESERVED_NAMES:
            return None, 'Invalid metric name %r.' % name
        if name not in allowed:
            return None, '%s is not a known modem signal metric.' % name
        if name in metrics:
            return None, '%s is listed twice.' % name
        threshold = _to_number(item.get('threshold'))
        if threshold is None:
            return None, 'Enter a numeric threshold for %s.' % name
        if not THRESHOLD_RANGE[0] <= threshold <= THRESHOLD_RANGE[1]:
            return None, 'Threshold for %s is out of range.' % name
        metrics[name] = round(threshold, 2)

    clean = {'metrics': metrics}
    for key, bounds in (('recovery_seconds', RECOVERY_RANGE),
                        ('poll_interval', POLL_RANGE)):
        number = _to_number(data.get(key))
        if number is None or not number.is_integer() \
                or not bounds[0] <= number <= bounds[1]:
            return None, '%s must be a whole number from %d to %d.' % (
                key.replace('_', ' ').capitalize(), bounds[0], bounds[1])
        clean[key] = int(number)
    return clean, ''


def save_config(clean: Dict[str, Any]) -> Tuple[bool, str]:
    """Write only the appdata fields that change the effective config.

    A value equal to its in-code default is removed from appdata instead
    of written, so defaults are never stored there.
    """
    appdata = _read_appdata()
    before = load_config()

    def write(field: str, value: str, default: Optional[str]) -> None:
        item = appdata.get(field.lower())
        if default is not None and value == default:
            if item is not None:
                cp.delete_appdata(item[0])
        elif item is None:
            cp.put_appdata(field, value)
        elif item[1].strip() != value:
            cp.put_appdata(item[0], value)

    write(FIELD_METRICS, ','.join(clean['metrics']), DEFAULT_SIGNAL_METRICS)
    for name, threshold in clean['metrics'].items():
        default = DEFAULT_THRESHOLDS.get(name)
        write(name, _fmt(threshold), _fmt(default) if default is not None else None)
    write(FIELD_RECOVERY, str(clean['recovery_seconds']), str(DEFAULT_RECOVERY))
    write(FIELD_POLL, str(clean['poll_interval']), str(DEFAULT_POLL))

    # Remove thresholds of metrics the user took out of the list.
    for name in list(before['metrics']) + list(before['skipped']):
        if name not in clean['metrics'] and name.lower() in appdata:
            cp.delete_appdata(appdata[name.lower()][0])

    # A config write can report success and not apply; read it back.
    after = load_config()
    if list(after['metrics'].items()) != list(clean['metrics'].items()) \
            or after['recovery_seconds'] != clean['recovery_seconds'] \
            or after['poll_interval'] != clean['poll_interval']:
        return False, 'The router did not keep the new settings.'
    return True, ''


# ---------------------------------------------------------------------------
# Monitor
# ---------------------------------------------------------------------------

class Monitor:
    """Signal threshold state per modem, plus a snapshot for the web UI."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self._reload_lock = threading.Lock()  # web thread and loop both reload
        self.wake = threading.Event()
        self.conf = load_config()
        self.modems = {}  # uid -> {'below': set, 'stabletime': {}, 'sim', 'port'}
        self.view = {}    # uid -> latest per-modem data for the UI
        self.reported = []  # known metric names any modem currently reports
        self.gps = (None, None)
        self.waiting_for_wan = True
        self.last_poll = None
        self.last_discovery = 0.0
        self.history = collections.deque(maxlen=HISTORY_MAX)
        self._load_history()
        self._log_config(self.conf)

    # -- persistence ------------------------------------------------------

    def _load_history(self) -> None:
        try:
            with open(_HISTORY_FILE, 'r') as handle:
                items = json.load(handle)
            if isinstance(items, list):
                for item in items[-HISTORY_MAX:]:
                    if isinstance(item, dict) and 'ts' in item:
                        self.history.append(item)
        except (IOError, OSError, ValueError):
            pass

    def _save_history(self) -> None:
        try:
            os.makedirs(_STATE_DIR, exist_ok=True)
            tmp_path = _HISTORY_FILE + '.tmp'
            with open(tmp_path, 'w') as handle:
                json.dump(list(self.history), handle)
            os.replace(tmp_path, _HISTORY_FILE)
        except (IOError, OSError) as e:
            cp.log('Could not save alert history: %s' % e)

    def clear_history(self) -> None:
        with self.lock:
            self.history.clear()
        self._save_history()

    # -- config -------------------------------------------------------------

    def _log_config(self, conf: Dict[str, Any]) -> None:
        cp.log('Monitoring %s; recovery %ss; poll every %ss' % (
            ', '.join('%s<%s' % (k, _fmt(v)) for k, v in conf['metrics'].items())
            or 'nothing', conf['recovery_seconds'], conf['poll_interval']))
        for name, reason in conf['skipped'].items():
            cp.log('Not monitoring %s: %s' % (name, reason))

    def reload_config(self) -> Dict[str, Any]:
        with self._reload_lock:
            return self._reload_config()

    def _reload_config(self) -> Dict[str, Any]:
        conf = load_config()
        changed = _config_signature(conf) != _config_signature(self.conf)
        with self.lock:
            old_names = set(self.conf['metrics'])
            self.conf = conf
            # Forget state for metrics no longer monitored, so re-adding one
            # starts clean.
            for state in self.modems.values():
                state['below'] &= set(conf['metrics'])
                for name in list(state['stabletime']):
                    if name not in conf['metrics']:
                        del state['stabletime'][name]
        if changed:
            cp.log('Settings changed.')
            self._log_config(conf)
            if set(conf['metrics']) - old_names:
                self.last_discovery = 0.0  # look for modems with new metrics
        return conf

    # -- modem discovery ------------------------------------------------------

    def discover(self) -> None:
        """Find modems that report any monitored metric.

        Reads the full status/wan/devices tree, so it only runs every
        DISCOVERY_INTERVAL seconds; polling reads per-modem sub-paths.
        """
        self.last_discovery = time.time()
        names = set(self.conf['metrics'])
        try:
            devices = cp.get('status/wan/devices') or {}
        except Exception as e:
            cp.log('Error reading WAN devices: %s' % e)
            return
        found = {}
        reported = set()
        for uid, dev in devices.items():
            if not uid.startswith('mdm-') or not isinstance(dev, dict):
                continue
            diag = dev.get('diagnostics') or {}
            info = dev.get('info') or {}
            for key in KNOWN_METRICS:
                if _to_number(diag.get(key)) is not None:
                    reported.add(key)
            if any(_to_number(diag.get(m)) is not None for m in names):
                found[uid] = {'sim': info.get('sim'), 'port': info.get('port')}
        dev = devices = None  # release the large tree before locking

        with self.lock:
            old = set(self.modems)
            for uid in list(self.modems):
                if uid not in found:
                    del self.modems[uid]
                    self.view.pop(uid, None)
            for uid, meta in found.items():
                state = self.modems.setdefault(
                    uid, {'below': set(), 'stabletime': {}})
                state.update(meta)
            self.reported = [k for k in KNOWN_METRICS if k in reported]
        if set(found) != old:
            cp.log('Found modems: %s' % sorted(found))

    # -- polling -------------------------------------------------------------

    def _alert(self, kind: str, uid: str, carrier: str, metric: str,
               value: float, threshold: float, loc: str) -> None:
        if kind == 'below':
            msg = '%s %s %s is below threshold of %s.%s' % (
                carrier, metric, _fmt(value), _fmt(threshold), loc)
        else:
            msg = '%s %s recovered: %s (above threshold of %s).%s' % (
                carrier, metric, _fmt(value), _fmt(threshold), loc)
        cp.log(msg)
        sent = False
        try:
            result = cp.alert(msg)
            sent = isinstance(result, dict) and result.get('status') == 'ok'
            if isinstance(result, dict) and not sent:
                cp.log('Alert was not accepted: %s' % result)
        except Exception as e:
            cp.log('Error sending alert: %s' % e)
        entry = {'ts': time.time(), 'kind': kind, 'uid': uid,
                 'carrier': carrier, 'metric': metric, 'value': _fmt(value),
                 'threshold': _fmt(threshold), 'message': msg, 'sent': sent}
        with self.lock:
            self.history.append(entry)
        self._save_history()

    def poll(self) -> None:
        conf = self.conf
        metrics = conf['metrics']
        recovery = conf['recovery_seconds']
        # Default retries: status/gps/fix is briefly empty between updates on
        # some routers, and a single read often misses the fix.
        lat, lon = cp.get_lat_long()
        loc = ''
        if lat is not None and lon is not None:
            loc = ' Lat/long: %.5f, %.5f' % (lat, lon)

        with self.lock:
            uids = list(self.modems)
        views = {}
        for uid in uids:
            try:
                diag = cp.get('status/wan/devices/%s/diagnostics' % uid)
                conn = cp.get('status/wan/devices/%s/status/connection_state' % uid)
            except Exception as e:
                cp.log('Error reading %s: %s' % (uid, e))
                continue
            if not isinstance(diag, dict):
                continue
            carrier = diag.get('CARRID') or diag.get('HOMECARRID') or 'Modem'
            now = time.time()
            with self.lock:
                state = self.modems.get(uid)
                if state is None:
                    continue
                pending = []
                rows = []
                for metric, thr in metrics.items():
                    value = _to_number(diag.get(metric))
                    row = {'name': metric, 'value': _fmt(value),
                           'threshold': _fmt(thr), 'state': 'missing'}
                    rows.append(row)
                    if value is None:
                        if metric in state['below']:
                            row['state'] = 'below'
                        continue
                    if metric in state['below']:
                        if value < thr:
                            state['stabletime'].pop(metric, None)
                            row['state'] = 'below'
                        elif metric not in state['stabletime']:
                            state['stabletime'][metric] = now
                            cp.log('%s %s %s recovered above threshold; '
                                   'monitoring for %ss' % (uid, carrier, metric, recovery))
                            row['state'] = 'recovering'
                            row['recover_in'] = recovery
                        elif now - state['stabletime'][metric] > recovery:
                            state['below'].discard(metric)
                            state['stabletime'].pop(metric, None)
                            pending.append(('recovered', metric, value, thr))
                            row['state'] = 'ok'
                        else:
                            row['state'] = 'recovering'
                            row['recover_in'] = max(0, int(
                                recovery - (now - state['stabletime'][metric])))
                    elif value < thr:
                        state['below'].add(metric)
                        pending.append(('below', metric, value, thr))
                        row['state'] = 'below'
                    else:
                        row['state'] = 'ok'
                views[uid] = {
                    'uid': uid, 'carrier': carrier,
                    'sim': state.get('sim'), 'port': state.get('port'),
                    'connection_state': conn,
                    'service': diag.get('SRVC_TYPE'),
                    'band': diag.get('RFBAND'),
                    'metrics': rows,
                    'other': [{'name': k, 'value': _fmt(_to_number(diag.get(k)))}
                              for k in KNOWN_METRICS
                              if k not in metrics and _to_number(diag.get(k)) is not None],
                }
            diag = None
            for kind, metric, value, thr in pending:
                self._alert(kind, uid, carrier, metric, value, thr, loc)

        with self.lock:
            for uid, view in views.items():
                if uid in self.modems:
                    self.view[uid] = view
            self.gps = (lat, lon)
            self.last_poll = time.time()

    def run(self) -> None:
        while not _shutdown.is_set():
            try:
                self.reload_config()
                if time.time() - self.last_discovery >= DISCOVERY_INTERVAL:
                    self.discover()
                if self.conf['metrics']:
                    self.poll()
            except Exception as e:
                cp.log('Error in monitor loop: %s' % e)
            self.wake.wait(self.conf['poll_interval'])
            self.wake.clear()

    # -- web views -------------------------------------------------------------

    def snapshot(self) -> Dict[str, Any]:
        now = time.time()
        with self.lock:
            modems = [self.view[uid] for uid in sorted(self.view)]
            lat, lon = self.gps
            return {
                'waiting_for_wan': self.waiting_for_wan,
                'updated_ago': int(now - self.last_poll) if self.last_poll else None,
                'poll_interval': self.conf['poll_interval'],
                'monitored': list(self.conf['metrics']),
                'skipped': dict(self.conf['skipped']),
                'modems': modems,
                'gps': {'latitude': lat, 'longitude': lon},
                'active_count': sum(1 for m in modems for r in m['metrics']
                                   if r['state'] in ('below', 'recovering')),
                'recent_alerts': self._history_view(now, 5),
            }

    def _history_view(self, now: float, limit: Optional[int] = None) -> List[Dict]:
        items = list(self.history)[::-1]
        if limit:
            items = items[:limit]
        result = []
        for item in items:
            entry = dict(item)
            entry['time'] = _local_time(item['ts'])
            entry['ago'] = int(max(0, now - item['ts']))
            result.append(entry)
        return result

    def history_view(self) -> List[Dict]:
        with self.lock:
            return self._history_view(time.time())

    def config_view(self) -> Dict[str, Any]:
        with self.lock:
            conf = self.conf
            reported = list(self.reported)
        metrics = [{'name': k, 'threshold': _fmt(v)} for k, v in conf['metrics'].items()]
        # A listed metric without a usable threshold still shows in the form.
        metrics += [{'name': k, 'threshold': ''} for k in conf['skipped']]
        catalog = []
        for name in list(KNOWN_METRICS) + [m['name'] for m in metrics]:
            if any(c['name'] == name for c in catalog):
                continue
            label, unit = KNOWN_METRICS.get(name, (name, ''))
            catalog.append({'name': name, 'label': label, 'unit': unit,
                            'reported': name in reported,
                            'default': _fmt(DEFAULT_THRESHOLDS.get(name))})
        return {
            'metrics': metrics,
            'recovery_seconds': conf['recovery_seconds'],
            'poll_interval': conf['poll_interval'],
            'catalog': catalog,
            'defaults': {'recovery_seconds': DEFAULT_RECOVERY,
                         'poll_interval': DEFAULT_POLL},
            'stored': sorted(conf['stored']),
        }


MON = None  # type: Optional[Monitor]
SERVER = None


# ---------------------------------------------------------------------------
# Web server
# ---------------------------------------------------------------------------

def _device_info() -> Dict[str, Any]:
    info = {'app_version': _app_version(), 'router_model': 'N/A',
            'serial_number': 'N/A', 'mac_address': 'N/A',
            'firmware_version': 'N/A',
            'web_port': SERVER.server_port if SERVER else None}
    for field, path in (('router_model', 'status/product_info/product_name'),
                        ('serial_number', 'status/product_info/manufacturing/serial_num'),
                        ('mac_address', 'status/product_info/mac0')):
        try:
            value = cp.get(path)
            if value:
                info[field] = str(value)
        except Exception:
            pass
    try:
        parts = [cp.get('status/fw_info/major_version'),
                 cp.get('status/fw_info/minor_version'),
                 cp.get('status/fw_info/patch_version')]
        parts = [str(p) for p in parts if p is not None]
        if parts:
            info['firmware_version'] = '.'.join(parts)
    except Exception:
        pass
    return info


class Handler(BaseHTTPRequestHandler):
    """Web UI and JSON API."""

    server_version = APP_NAME

    def log_message(self, fmt, *args):
        pass  # keep HTTP access lines out of the shared router log

    def _send(self, body, content_type: str, status: int = 200) -> None:
        if isinstance(body, str):
            body = body.encode('utf-8')
        try:
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, data: Any, status: int = 200) -> None:
        self._send(json.dumps(data), 'application/json; charset=utf-8', status)

    def _file(self, path: str, content_type: str) -> None:
        try:
            with open(path, 'rb') as handle:
                self._send(handle.read(), content_type)
        except (IOError, OSError):
            self._send('Not found', 'text/plain; charset=utf-8', 404)

    def _body(self) -> Optional[Dict[str, Any]]:
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > 65536:
                return None
            data = json.loads(self.rfile.read(length).decode('utf-8'))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ('/', '/index.html'):
            self._file(os.path.join(_SCRIPT_DIR, 'index.html'), 'text/html; charset=utf-8')
        elif path == '/api/status':
            self._json(MON.snapshot())
        elif path == '/api/config':
            self._json(MON.config_view())
        elif path == '/api/history':
            self._json({'alerts': MON.history_view()})
        elif path == '/api/info':
            self._json(_device_info())
        elif path == '/api/help':
            self._file(os.path.join(_SCRIPT_DIR, 'readme.md'), 'text/plain; charset=utf-8')
        elif path.startswith('/static/'):
            rel = os.path.normpath(path[len('/static/'):]).lstrip('/')
            full = os.path.join(_STATIC_DIR, rel)
            if rel.startswith('..') or not os.path.isfile(full):
                self._send('Not found', 'text/plain; charset=utf-8', 404)
                return
            ext = os.path.splitext(full)[1].lower()
            self._file(full, _MIME_TYPES.get(ext, 'application/octet-stream'))
        else:
            self._send('Not found', 'text/plain; charset=utf-8', 404)

    def do_POST(self):
        path = urlparse(self.path).path
        if path == '/api/config':
            data = self._body()
            if data is None:
                self._json({'error': 'Expected a JSON object.'}, 400)
                return
            with MON.lock:
                current = MON.conf
                reported = list(MON.reported)
            clean, error = validate_submission(data, current, reported)
            if clean is None:
                self._json({'error': error}, 400)
                return
            ok, error = save_config(clean)
            MON.reload_config()
            MON.wake.set()  # apply now instead of after the current sleep
            if not ok:
                self._json({'error': error, 'config': MON.config_view()}, 500)
                return
            cp.log('Settings saved from the web UI.')
            self._json({'ok': True, 'config': MON.config_view()})
        elif path == '/api/history/clear':
            MON.clear_history()
            self._json({'ok': True})
        else:
            self._json({'error': 'not found'}, 404)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def _handle_signal(signum, frame):
    cp.log('Received signal %s, shutting down' % signum)
    _shutdown.set()
    if MON:
        MON.wake.set()
    if SERVER:
        threading.Thread(target=SERVER.shutdown, daemon=True).start()


def main() -> None:
    global MON, SERVER
    cp.log('Starting %s v%s...' % (APP_NAME, _app_version()))
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _handle_signal)
        except (ValueError, OSError):
            pass

    MON = Monitor()
    # Alerting is the app's main job, so a port problem must not stop it.
    SERVER = cp.start_web_server(Handler, required=False)
    if not SERVER:
        cp.log('Web UI not started; alerting continues without it.')

    cp.wait_for_wan_connection()
    MON.waiting_for_wan = False
    MON.run()


if __name__ == '__main__':
    main()
