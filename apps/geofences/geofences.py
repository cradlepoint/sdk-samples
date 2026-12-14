#!/usr/bin/env python3
"""
geofences.py

Draw geofences (circles or polygons) on a map in a web UI, enable or disable
each one, and choose NCOS PUT/POST actions to run when the router enters or
leaves a geofence.

Example use case (the default geofence): turn the WiFi radios off while the
router is inside the geofence and back on when it leaves.

Geofences are saved as JSON in the SDK appdata field "geofences", so they
survive redeploys and can be edited from NCM. The web port comes from
cp.start_web_server() (appdata "<app_name>_web_port", else 8000+).
"""

import configparser
import http.server
import json
import math
import os
import re
import sys
import threading
import time
import uuid
from collections import deque
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

import cp

ON_ROUTER = os.path.exists('/var/tmp/cs.sock')

APPDATA_FIELD = 'geofences'
CONFIRM_READINGS = 3        # consecutive 1 s readings before a change counts
POLL_SECONDS = 1
RELOAD_SECONDS = 30         # re-read appdata so NCM edits are picked up
MAX_EVENTS = 60
MAX_GEOFENCES = 50
MAX_POINTS = 100
MAX_ACTIONS = 10
MAX_BODY = 256 * 1024
WRITE_ATTEMPTS = 3
METHODS = ('PUT', 'POST', 'ALERT', 'LOG')
MESSAGE_METHODS = ('ALERT', 'LOG')
VALUE_TYPES = ('boolean', 'integer', 'float', 'string', 'json')
PATH_ROOTS = ('config/', 'control/', 'status/')
EARTH_RADIUS_M = 6371008.8

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.realpath(os.path.join(_SCRIPT_DIR, 'static'))

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.json': 'application/json',
}

# Shown until the user saves their own list. Disabled so nothing touches the
# router until the location has been checked and the geofence is switched on.
# Radios 0 and 1 are the two WiFi radios on dual-band routers.
DEFAULT_GEOFENCES = [{
    'id': 'example',
    'name': 'Example: WiFi off at HQ',
    'enabled': False,
    'shape': 'circle',
    'lat': 43.618547,
    'lon': -116.206389,
    'radius': 200,
    'inside_actions': [
        {'method': 'PUT', 'path': 'config/wlan/radio/0/enabled',
         'type': 'boolean', 'value': 'false'},
        {'method': 'PUT', 'path': 'config/wlan/radio/1/enabled',
         'type': 'boolean', 'value': 'false'},
    ],
    'outside_actions': [
        {'method': 'PUT', 'path': 'config/wlan/radio/0/enabled',
         'type': 'boolean', 'value': 'true'},
        {'method': 'PUT', 'path': 'config/wlan/radio/1/enabled',
         'type': 'boolean', 'value': 'true'},
    ],
}]


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------

def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in meters."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = (math.sin(dp / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2)
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def point_in_polygon(lat: float, lon: float, points: List[List[float]]) -> bool:
    """Ray-casting test. Fine for geofence-sized areas (not the antimeridian)."""
    inside = False
    j = len(points) - 1
    for i in range(len(points)):
        yi, xi = points[i]
        yj, xj = points[j]
        if (yi > lat) != (yj > lat):
            x_cross = (xj - xi) * (lat - yi) / (yj - yi) + xi
            if lon < x_cross:
                inside = not inside
        j = i
    return inside


def contains(fence: Dict[str, Any], lat: float, lon: float) -> bool:
    if fence['shape'] == 'polygon':
        return point_in_polygon(lat, lon, fence['points'])
    return haversine_m(lat, lon, fence['lat'], fence['lon']) <= fence['radius']


def geometry_key(fence: Dict[str, Any]) -> str:
    """Identity of the shape, so an edited shape restarts its inside/outside state."""
    if fence['shape'] == 'polygon':
        return json.dumps(fence['points'])
    return '%s,%s,%s' % (fence['lat'], fence['lon'], fence['radius'])


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------

def _number(raw: Any, name: str, low: float, high: float) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ValueError('%s must be a number' % name)
    if math.isnan(value) or not low <= value <= high:
        raise ValueError('%s must be between %s and %s' % (name, low, high))
    return value


def convert_value(value_type: str, raw: str) -> Any:
    """Turn the text typed in the UI into the typed value sent to NCOS."""
    text = '' if raw is None else str(raw)
    if value_type == 'boolean':
        lowered = text.strip().lower()
        if lowered in ('true', '1', 'yes', 'on'):
            return True
        if lowered in ('false', '0', 'no', 'off'):
            return False
        raise ValueError('boolean value must be true or false')
    if value_type == 'integer':
        try:
            return int(text.strip())
        except ValueError:
            raise ValueError('integer value must be a whole number')
    if value_type == 'float':
        try:
            return float(text.strip())
        except ValueError:
            raise ValueError('float value must be a number')
    if value_type == 'json':
        try:
            return json.loads(text)
        except ValueError:
            raise ValueError('json value is not valid JSON')
    return text


def clean_action(raw: Any) -> Dict[str, str]:
    if not isinstance(raw, dict):
        raise ValueError('action must be an object')
    method = str(raw.get('method', 'PUT')).upper()
    if method not in METHODS:
        raise ValueError('action method must be one of ' + ', '.join(METHODS))
    if method in MESSAGE_METHODS:
        # Alert / Log: the value is the message text; path and type are unused
        return {'method': method, 'path': '', 'type': 'string',
                'value': str(raw.get('value', '')).strip()[:200]}
    path = str(raw.get('path', '')).strip().strip('/')
    if not path.startswith(PATH_ROOTS) or '..' in path or re.search(r'\s', path):
        raise ValueError('action path must start with config/, control/ or status/')
    value_type = str(raw.get('type', 'string')).lower()
    if value_type not in VALUE_TYPES:
        raise ValueError('action type must be one of ' + ', '.join(VALUE_TYPES))
    value = raw.get('value', '')
    value = ('true' if value else 'false') if isinstance(value, bool) else str(value)
    convert_value(value_type, value)  # raises if it does not parse
    return {'method': method, 'path': path, 'type': value_type, 'value': value}


def clean_actions(raw: Any, label: str) -> List[Dict[str, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_ACTIONS:
        raise ValueError('%s must be a list of at most %d actions' % (label, MAX_ACTIONS))
    return [clean_action(a) for a in raw]


def clean_geofence(raw: Any, index: int = 0) -> Dict[str, Any]:
    """Validate one geofence. Also accepts the old v1 format (circle only)."""
    if not isinstance(raw, dict):
        raise ValueError('geofence must be an object')
    gid = re.sub(r'[^A-Za-z0-9_-]', '', str(raw.get('id') or ''))[:32] or 'g%d' % index
    name = str(raw.get('name') or '').strip()[:60] or 'Geofence %d' % (index + 1)
    fence = {
        'id': gid,
        'name': name,
        'enabled': bool(raw.get('enabled', True)),
        'shape': 'polygon' if raw.get('shape') == 'polygon' else 'circle',
    }
    if fence['shape'] == 'polygon':
        pts = raw.get('points')
        if not isinstance(pts, list) or not 3 <= len(pts) <= MAX_POINTS:
            raise ValueError('polygon needs 3 to %d points' % MAX_POINTS)
        fence['points'] = []
        for p in pts:
            if not isinstance(p, (list, tuple)) or len(p) != 2:
                raise ValueError('polygon points must be [lat, lon]')
            fence['points'].append([round(_number(p[0], 'latitude', -90, 90), 6),
                                    round(_number(p[1], 'longitude', -180, 180), 6)])
    else:
        fence['lat'] = round(_number(raw.get('lat'), 'latitude', -90, 90), 6)
        fence['lon'] = round(_number(raw.get('lon'), 'longitude', -180, 180), 6)
        radius = _number(raw.get('radius'), 'radius', 1, 1000000)
        fence['radius'] = int(radius) if radius == int(radius) else round(radius, 1)
    fence['inside_actions'] = clean_actions(raw.get('inside_actions'), 'inside_actions')
    fence['outside_actions'] = clean_actions(raw.get('outside_actions'), 'outside_actions')
    return fence


def clean_geofences(raw: Any) -> List[Dict[str, Any]]:
    if not isinstance(raw, list) or len(raw) > MAX_GEOFENCES:
        raise ValueError('geofences must be a list of at most %d' % MAX_GEOFENCES)
    fences = []
    seen = set()
    for i, item in enumerate(raw):
        fence = clean_geofence(item, i)
        if fence['id'] in seen:
            fence['id'] = uuid.uuid4().hex[:8]
        seen.add(fence['id'])
        fences.append(fence)
    return fences


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------

def _result_ok(res: Any) -> Tuple[bool, str]:
    """cp.put/post returns {'status': ...} on-router and {'success': ...} over REST."""
    if not isinstance(res, dict):
        return False, 'no response from the router'
    if 'status' in res:
        ok = res['status'] == 'ok'
    else:
        ok = bool(res.get('success'))
    if ok:
        return True, 'ok'
    return False, str(res.get('data', res))[:200]


def run_action(action: Dict[str, str],
               context: Optional[Dict[str, str]] = None) -> Tuple[bool, str]:
    """Run one action. PUT/POST go to NCOS; ALERT sends an NCM alert; LOG writes
    to the router log. PUT is retried (it is idempotent); POST is not, because
    a retry after a lost reply would create a duplicate entry.

    Alert/Log messages may use {geofence} and {state} (inside/outside);
    an empty message defaults to "<geofence>: <state>"."""
    try:
        action = clean_action(action)
        if action['method'] in MESSAGE_METHODS:
            ctx = context or {'geofence': 'test', 'state': 'test'}
            message = action['value'] or '{geofence}: {state}'
            for key, val in ctx.items():
                message = message.replace('{%s}' % key, val)
            if action['method'] == 'LOG':
                cp.log(message)
                return True, 'ok: ' + message
            res = cp.alert(message)
            if res is None:         # local run: cp.alert only logs
                return True, 'ok (local run, not sent): ' + message
            ok, detail = _result_ok(res)
            return ok, ('ok: ' + message) if ok else detail
        value = convert_value(action['type'], action['value'])
    except ValueError as e:
        return False, str(e)
    attempts = WRITE_ATTEMPTS if action['method'] == 'PUT' else 1
    message = ''
    for attempt in range(attempts):
        try:
            if action['method'] == 'PUT':
                res = cp.put(action['path'], value)
            else:
                res = cp.post(action['path'], value)
            ok, message = _result_ok(res)
        except Exception as e:
            ok, message = False, str(e)
        if ok:
            return True, message
        if attempt < attempts - 1:
            time.sleep(1)
    return False, message


def describe_action(action: Dict[str, str]) -> str:
    if action['method'] in MESSAGE_METHODS:
        return '%s "%s"' % (action['method'], action['value'] or '<default message>')
    return '%s %s = %s' % (action['method'], action['path'], action['value'])


# ---------------------------------------------------------------------------
# Monitor: owns the geofence list, inside/outside state and event log
# ---------------------------------------------------------------------------

def read_position() -> Optional[Tuple[float, float]]:
    """Current GPS position as decimal degrees, or None without a fix."""
    try:
        fix = cp.get('status/gps/fix')
        if not fix or fix.get('lock') is False:
            return None
        lat = cp.dec(fix['latitude']['degree'], fix['latitude']['minute'],
                     fix['latitude']['second'])
        lon = cp.dec(fix['longitude']['degree'], fix['longitude']['minute'],
                     fix['longitude']['second'])
        if lat is None or lon is None:
            return None
        return lat, lon
    except Exception:
        return None


class Monitor:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.geofences = []             # type: List[Dict[str, Any]]
        self.saved = False              # False while showing the built-in example
        self.raw = None                 # appdata text the list was loaded from
        self.state = {}                 # id -> 'inside' | 'outside' (confirmed)
        self.pending = {}               # id -> (candidate, consecutive count)
        self.position = None            # type: Optional[Dict[str, Any]]
        self.events = deque(maxlen=MAX_EVENTS)

    # -- log ---------------------------------------------------------------
    def log_event(self, fence: str, text: str, ok: bool = True,
                  to_syslog: bool = True) -> None:
        if to_syslog:
            cp.log('%s: %s' % (fence, text) if fence else text)
        with self.lock:
            self.events.appendleft({
                'time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                'fence': fence, 'text': text, 'ok': ok})

    # -- list persistence ------------------------------------------------------
    def _adopt(self, fences: List[Dict[str, Any]]) -> None:
        """Install a new list; a fence whose shape changed forgets its state."""
        with self.lock:
            old = {f['id']: f for f in self.geofences}
            ids = set()
            for f in fences:
                ids.add(f['id'])
                prev = old.get(f['id'])
                if prev is None or geometry_key(prev) != geometry_key(f) or not f['enabled']:
                    self.state.pop(f['id'], None)
                    self.pending.pop(f['id'], None)
            for gid in list(self.state):
                if gid not in ids:
                    del self.state[gid]
            for gid in list(self.pending):
                if gid not in ids:
                    del self.pending[gid]
            self.geofences = fences

    def load(self, first: bool = False) -> None:
        """Read appdata. Keeps the current list if appdata is unreadable."""
        raw = cp.get_appdata(APPDATA_FIELD)
        if raw is None or not str(raw).strip():
            if first:
                self._adopt(clean_geofences(DEFAULT_GEOFENCES))
                cp.log('No saved geofences; showing the built-in example (disabled).')
            return
        if raw == self.raw:
            return
        try:
            fences = clean_geofences(json.loads(raw))
        except Exception as e:
            cp.log('Ignoring invalid appdata "%s": %s' % (APPDATA_FIELD, e))
            return
        self._adopt(fences)
        with self.lock:
            self.raw = raw
            self.saved = True
        cp.log('Loaded %d geofence(s) from appdata.' % len(fences))

    def save(self, raw_list: Any) -> List[Dict[str, Any]]:
        """Validate and persist the whole list. Raises ValueError / RuntimeError."""
        fences = clean_geofences(raw_list)
        text = json.dumps(fences, separators=(',', ':'))
        for attempt in range(WRITE_ATTEMPTS):
            cp.put_appdata(APPDATA_FIELD, text)
            if cp.get_appdata(APPDATA_FIELD) == text:
                break
            time.sleep(1)
        else:
            raise RuntimeError('could not save the geofences to appdata')
        self._adopt(fences)
        with self.lock:
            self.raw = text
            self.saved = True
        cp.log('Saved %d geofence(s).' % len(fences))
        return fences

    # -- evaluation -----------------------------------------------------------
    def tick(self) -> None:
        pos = read_position()
        to_run = []                     # (fence, new_state, previous_state)
        with self.lock:
            self.position = ({'lat': pos[0], 'lon': pos[1],
                              'time': datetime.now().strftime('%H:%M:%S')}
                             if pos else None)
            if pos is None:
                self.pending.clear()    # need fresh consecutive readings
                return
            for fence in self.geofences:
                gid = fence['id']
                if not fence['enabled']:
                    self.state.pop(gid, None)
                    self.pending.pop(gid, None)
                    continue
                cand = 'inside' if contains(fence, pos[0], pos[1]) else 'outside'
                prev_cand, count = self.pending.get(gid, (None, 0))
                count = count + 1 if cand == prev_cand else 1
                self.pending[gid] = (cand, count)
                if count >= CONFIRM_READINGS and self.state.get(gid) != cand:
                    previous = self.state.get(gid)
                    self.state[gid] = cand
                    to_run.append((fence, cand, previous))
        for fence, new_state, previous in to_run:
            self._fire(fence, new_state, previous, pos)

    def _fire(self, fence: Dict[str, Any], new_state: str, previous: Optional[str],
              pos: Tuple[float, float]) -> None:
        where = '%.5f, %.5f' % pos
        if previous is None:
            text = 'Initial position is %s (%s)' % (new_state, where)
        else:
            text = ('Entered' if new_state == 'inside' else 'Exited') + ' (%s)' % where
        self.log_event(fence['name'], text)
        actions = fence['inside_actions' if new_state == 'inside' else 'outside_actions']
        for action in actions:
            ok, message = run_action(action, {'geofence': fence['name'],
                                              'state': new_state})
            self.log_event(fence['name'], '%s: %s' % (describe_action(action),
                                                       message if ok else 'FAILED - ' + message), ok,
                           to_syslog=not (ok and action['method'] == 'LOG'))

    # -- views ---------------------------------------------------------------
    def geofence_view(self) -> Dict[str, Any]:
        with self.lock:
            return {'geofences': list(self.geofences), 'saved': self.saved}

    def status_view(self) -> Dict[str, Any]:
        with self.lock:
            states = {}
            for f in self.geofences:
                if not f['enabled']:
                    states[f['id']] = 'disabled'
                else:
                    states[f['id']] = self.state.get(f['id'], 'unknown')
            return {'gps': self.position, 'states': states, 'events': list(self.events)}


monitor = Monitor()


# ---------------------------------------------------------------------------
# Web server
# ---------------------------------------------------------------------------

WEB_PORT = None
_INFO_CACHE = {}                        # type: Dict[str, Any]


def _read_package_ini() -> Tuple[str, str]:
    app_name, version = 'geofences', '0.0.0'
    try:
        config = configparser.ConfigParser()
        config.read(os.path.join(_SCRIPT_DIR, 'package.ini'))
        for section in config.sections():
            app_name = section
            version = '%s.%s.%s' % (
                config.get(section, 'version_major', fallback='0'),
                config.get(section, 'version_minor', fallback='0'),
                config.get(section, 'version_patch', fallback='0'))
            break
    except Exception:
        pass
    return app_name, version


def _device_info() -> Dict[str, Any]:
    if not _INFO_CACHE:
        info = {'router_model': 'N/A', 'serial_number': 'N/A', 'mac_address': 'N/A',
                'firmware_version': 'N/A'}
        for key, func in (('router_model', cp.get_router_model),
                          ('serial_number', cp.get_serial_number),
                          ('mac_address', cp.get_mac),
                          ('firmware_version', cp.get_firmware_version)):
            try:
                value = func()
                if value:
                    info[key] = str(value)
            except Exception:
                pass
        _INFO_CACHE.update(info)
    info = dict(_INFO_CACHE)
    info['app_version'] = _read_package_ini()[1]
    info['web_port'] = WEB_PORT
    return info


def _read_help() -> str:
    for name in ('readme.md', 'README.md'):
        try:
            with open(os.path.join(_SCRIPT_DIR, name), 'r') as f:
                return f.read()
        except (IOError, OSError):
            continue
    return 'Help documentation not available.'


class Handler(http.server.BaseHTTPRequestHandler):

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        try:
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, data: Any, code: int = 200) -> None:
        self._send(code, json.dumps(data).encode('utf-8'), 'application/json; charset=utf-8')

    def _read_json(self) -> Any:
        length = int(self.headers.get('Content-Length') or 0)
        if length <= 0 or length > MAX_BODY:
            raise ValueError('request body missing or too large')
        return json.loads(self.rfile.read(length).decode('utf-8'))

    def do_GET(self) -> None:
        path = self.path.split('?')[0]
        if path in ('/', '/index.html'):
            self._serve_file(os.path.join(_SCRIPT_DIR, 'index.html'))
        elif path == '/api/geofences':
            self._json(monitor.geofence_view())
        elif path == '/api/status':
            self._json(monitor.status_view())
        elif path == '/api/info':
            self._json(_device_info())
        elif path == '/api/help':
            self._send(200, _read_help().encode('utf-8'), 'text/plain; charset=utf-8')
        elif path.startswith('/static/'):
            full = os.path.realpath(os.path.join(_STATIC_DIR, path[len('/static/'):]))
            if full.startswith(_STATIC_DIR + os.sep):
                self._serve_file(full)
            else:
                self.send_error(404)
        else:
            self.send_error(404)

    def do_POST(self) -> None:
        path = self.path.split('?')[0]
        try:
            body = self._read_json()
            if path == '/api/geofences':
                fences = monitor.save(body.get('geofences'))
                self._json({'geofences': fences, 'saved': True})
            elif path == '/api/test_action':
                ctx = body.get('context') or {}
                context = {'geofence': str(ctx.get('geofence') or 'test')[:60],
                           'state': 'outside' if ctx.get('state') == 'outside' else 'inside'}
                ok, message = run_action(body.get('action'), context)
                monitor.log_event('Test', '%s: %s' % (
                    describe_action(body['action']) if ok else str(body.get('action'))[:120],
                    message if ok else 'FAILED - ' + message), ok)
                self._json({'ok': ok, 'message': message})
            else:
                self.send_error(404)
        except ValueError as e:
            self._json({'error': str(e)}, 400)
        except Exception as e:
            cp.log('Request error on %s: %s' % (path, e))
            self._json({'error': str(e)}, 500)

    def _serve_file(self, full: str) -> None:
        try:
            with open(full, 'rb') as f:
                body = f.read()
        except (IOError, OSError):
            self.send_error(404)
            return
        ctype = _MIME_TYPES.get(os.path.splitext(full)[1].lower(), 'application/octet-stream')
        self._send(200, body, ctype)

    def log_message(self, format: str, *args: Any) -> None:
        pass  # keep the router log free of per-request noise


def main() -> None:
    global WEB_PORT
    app_name, version = _read_package_ini()
    cp.log('Starting %s v%s...' % (app_name, version))

    monitor.load(first=True)

    httpd = cp.start_web_server(Handler)
    if httpd is None:
        sys.exit(1)  # local run only; on the router the app stops itself
    WEB_PORT = httpd.server_port
    if not ON_ROUTER:
        print('Server running at: http://localhost:%d  (Ctrl+C to stop)' % WEB_PORT)

    last_reload = time.time()
    try:
        while True:
            try:
                monitor.tick()
                if time.time() - last_reload >= RELOAD_SECONDS:
                    last_reload = time.time()
                    monitor.load()
            except Exception as e:
                cp.log('Error in geofence loop: %s' % e)
            time.sleep(POLL_SECONDS)
    except KeyboardInterrupt:
        httpd.shutdown()
        httpd.server_close()


if __name__ == '__main__':
    main()
