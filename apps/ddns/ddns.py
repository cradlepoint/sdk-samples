# ddns.py
# Update the ddns_hostname with the IP address of the WAN device matching the ddns_wan_profile.
# A web UI shows status and edits the configuration (stored in SDK appdata).

import base64
import configparser
import http.server
import json
import os
import threading
import time

import requests

import cp

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')
ON_ROUTER = os.path.exists('/var/tmp/cs.sock')
POLL_SECONDS = 10

# Appdata fields: name -> (label, secret)
FIELDS = ['ddns_username', 'ddns_password', 'ddns_hostname',
          'ddns_update_url', 'ddns_wan_profile']

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.json': 'application/json',
}

_lock = threading.Lock()
_force_update = threading.Event()
_state = {
    'last_ip': None,         # IP last sent successfully
    'last_update': None,     # epoch seconds of last successful update
    'last_result': None,     # provider response text
    'last_error': None,      # last error message, None when healthy
    'wan_device': None,      # matched WAN device id
    'current_ip': None,      # current IP of the selected WAN device
    'checked': None,         # epoch seconds of last check
}
WEB_PORT = None


def _set_state(**kwargs):
    with _lock:
        _state.update(kwargs)


def _get_state():
    with _lock:
        return dict(_state)


def update_ddns(username, password, hostname, update_url, ip):
    """Send the update request and return the provider's response text."""
    auth = base64.b64encode(f"{username}:{password}".encode()).decode()
    headers = {
        'Authorization': f'Basic {auth}',
        'User-Agent': 'Python-Script ddnsUpdater/1.0 admin@example.com'
    }
    params = {'hostname': hostname, 'myip': ip}
    response = requests.get(update_url, headers=headers, params=params, timeout=30)
    return response.text


def read_config():
    """Read all DDNS appdata fields. Missing fields are None."""
    return {name: cp.get_appdata(name) for name in FIELDS}


def list_wan_devices():
    """Return a list of WAN devices with the profile name, state and IP."""
    devices = []
    wan_devs = cp.get('status/wan/devices') or {}
    primary = cp.get('status/wan/primary_device')
    for dev_id, dev in wan_devs.items():
        if not isinstance(dev, dict):
            continue
        status = dev.get('status') or {}
        ipinfo = status.get('ipinfo') or {}
        info = dev.get('info') or {}
        carrier = ''
        if info.get('type') == 'mdm':
            diag = dev.get('diagnostics') or {}
            carrier = diag.get('CARRID') or diag.get('HOMECARRID') or info.get('carrier_id') or ''
        devices.append({
            'id': dev_id,
            'carrier': carrier,
            'profile': (dev.get('config') or {}).get('trigger_name') or '',
            'state': status.get('connection_state') or 'unknown',
            'ip': ipinfo.get('ip_address'),
            'primary': dev_id == primary,
        })
    # Connected devices first, then by device id
    devices.sort(key=lambda d: (d['state'] != 'connected', d['id']))
    return devices


def worker():
    """Poll the selected WAN device and update the DDNS record when its IP changes."""
    last_key = None
    while True:
        forced = _force_update.is_set()
        _force_update.clear()
        try:
            cfg = read_config()
            if not all(cfg.values()):
                if not _state.get('idle_logged'):
                    cp.log('Idle - unconfigured')
                _set_state(idle_logged=True, last_error=None, checked=time.time(),
                           wan_device=None, current_ip=None)
            else:
                _set_state(idle_logged=False)
                # A changed hostname or profile must be pushed even if the IP is the same
                key = (cfg['ddns_hostname'], cfg['ddns_wan_profile'], cfg['ddns_update_url'])
                if key != last_key or forced:
                    _set_state(last_ip=None)
                    last_key = key

                profile = cfg['ddns_wan_profile'].lower()
                dev = next((d for d in list_wan_devices()
                            if d['profile'].lower() == profile), None)
                if not dev:
                    msg = f"No WAN device found with trigger_name: {cfg['ddns_wan_profile']}"
                    if _get_state()['last_error'] != msg:
                        cp.log(msg)
                    _set_state(last_error=msg, checked=time.time(),
                               wan_device=None, current_ip=None)
                else:
                    wan_ip = dev['ip']
                    _set_state(wan_device=dev['id'], current_ip=wan_ip, checked=time.time())
                    if not wan_ip:
                        _set_state(last_error='Selected WAN device has no IP address')
                    elif wan_ip != _get_state()['last_ip']:
                        result = update_ddns(cfg['ddns_username'], cfg['ddns_password'],
                                             cfg['ddns_hostname'], cfg['ddns_update_url'],
                                             wan_ip)
                        cp.log(f"DNS Update Response: {result}")
                        _set_state(last_ip=wan_ip, last_update=time.time(),
                                   last_result=result.strip()[:200], last_error=None)
                    else:
                        _set_state(last_error=None)
        except Exception as e:
            cp.log(f"DDNS update error: {e}")
            _set_state(last_error=str(e), checked=time.time())
        # Wake early when the web UI asks for an immediate update
        _force_update.wait(POLL_SECONDS)


def _read_package_ini():
    app_name, version = 'ddns', '0.0.0'
    try:
        config = configparser.ConfigParser()
        config.read(os.path.join(_SCRIPT_DIR, 'package.ini'))
        section = config.sections()[0]
        app_name = section
        version = '{}.{}.{}'.format(config.get(section, 'version_major', fallback='0'),
                                    config.get(section, 'version_minor', fallback='0'),
                                    config.get(section, 'version_patch', fallback='0'))
    except Exception:
        pass
    return app_name, version


def _device_info():
    info = {'router_model': 'N/A', 'serial_number': 'N/A', 'mac_address': 'N/A',
            'firmware_version': 'N/A', 'app_version': _read_package_ini()[1],
            'web_port': WEB_PORT}
    paths = {'router_model': 'status/product_info/product_name',
             'serial_number': 'status/product_info/manufacturing/serial_num',
             'mac_address': 'status/product_info/mac0'}
    for key, path in paths.items():
        try:
            value = cp.get(path)
            if value:
                info[key] = str(value)
        except Exception:
            pass
    try:
        parts = [cp.get('status/fw_info/major_version'), cp.get('status/fw_info/minor_version'),
                 cp.get('status/fw_info/patch_version')]
        parts = [str(p) for p in parts if p not in (None, '')]
        if len(parts) >= 2:
            info['firmware_version'] = '.'.join(parts)
    except Exception:
        pass
    return info


def _read_help():
    for path in (os.path.join(_SCRIPT_DIR, 'readme.md'), '/app/readme.md'):
        try:
            with open(path, 'r') as f:
                return f.read()
        except (IOError, OSError):
            continue
    return 'Help documentation not available.'


class Handler(http.server.BaseHTTPRequestHandler):
    """Serves the web UI and its JSON API."""

    def _send(self, code, body, ctype, cache='no-store'):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj).encode('utf-8'), 'application/json; charset=utf-8')

    def _file(self, path):
        _, ext = os.path.splitext(path)
        try:
            with open(path, 'rb') as f:
                body = f.read()
            self._send(200, body, _MIME_TYPES.get(ext.lower(), 'application/octet-stream'))
        except (IOError, OSError):
            self.send_error(404)

    def do_GET(self):
        try:
            path = self.path.split('?')[0]
            if path in ('/', '/index.html'):
                self._file(os.path.join(_SCRIPT_DIR, 'index.html'))
            elif path == '/api/status':
                self._json(self._status())
            elif path == '/api/config':
                self._json(self._config())
            elif path == '/api/info':
                self._json(_device_info())
            elif path == '/api/help':
                self._send(200, _read_help().encode('utf-8'), 'text/plain; charset=utf-8')
            elif path.startswith('/static/'):
                full = os.path.realpath(os.path.join(_STATIC_DIR, path[len('/static/'):]))
                if full.startswith(os.path.realpath(_STATIC_DIR) + os.sep) and os.path.isfile(full):
                    self._file(full)
                else:
                    self.send_error(404)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            cp.log(f"Web error: {e}")
            self._json({'error': str(e)}, 500)

    def do_POST(self):
        try:
            path = self.path.split('?')[0]
            length = int(self.headers.get('Content-Length') or 0)
            data = json.loads(self.rfile.read(length) or b'{}')
            if path == '/api/config':
                self._json(self._save(data))
            elif path == '/api/update':
                _force_update.set()
                self._json({'ok': True})
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            cp.log(f"Web error: {e}")
            self._json({'ok': False, 'error': str(e)}, 500)

    def _status(self):
        st = _get_state()
        st['now'] = time.time()
        st['devices'] = list_wan_devices()
        st['configured'] = all(read_config().values())
        st['profile'] = cp.get_appdata('ddns_wan_profile')
        st['hostname'] = cp.get_appdata('ddns_hostname')
        return st

    def _config(self):
        cfg = read_config()
        # Never send the password to the browser
        cfg['password_set'] = bool(cfg.pop('ddns_password'))
        return cfg

    def _save(self, data):
        for name in FIELDS:
            value = data.get(name)
            if value is None:
                continue
            value = str(value).strip()
            # A blank password keeps the stored one
            if name == 'ddns_password' and not value:
                continue
            if not value:
                cp.delete_appdata(name)
            elif value != cp.get_appdata(name):
                cp.put_appdata(name, value)
        _force_update.set()
        cp.log('DDNS configuration saved from web UI')
        return {'ok': True}

    def log_message(self, format, *args):
        pass


def main():
    global WEB_PORT
    cp.log('Starting...')
    threading.Thread(target=worker, daemon=True).start()

    # The updater is the main job, so keep running even if the UI cannot bind
    httpd = cp.start_web_server(Handler, required=False)
    if httpd is not None:
        WEB_PORT = httpd.server_port
        cp.log(f'Web server started on port {WEB_PORT}')
    else:
        cp.log('Web server not started; DDNS updates continue')

    while True:
        time.sleep(60)


if __name__ == '__main__':
    main()
