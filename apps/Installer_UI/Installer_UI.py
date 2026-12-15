# Installer_UI - Web UI for installers to check signal, set WiFi and run speedtests.

import configparser
import cp
import hmac
import http.server
import json
import os
import threading
import time
from urllib.parse import parse_qs

_APP_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_APP_DIR, 'static')

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
}

# Only one speedtest at a time (it saturates the WAN link)
_speedtest_lock = threading.Lock()


class AppHandler(http.server.BaseHTTPRequestHandler):
    """Handles all HTTP requests for the Installer UI."""

    def do_GET(self):
        """Serve the page, JSON status endpoints and static files."""
        try:
            path = self.path.split('?')[0]
            if path in ('/', '/index.html', '/signal'):
                self._serve_file(os.path.join(_APP_DIR, 'index.html'),
                                 _MIME_TYPES['.html'])
            elif path == '/api/status':
                self._send_json(200, {'ssid': get_ssid(),
                                      'engine': get_engine()})
            elif path == '/api/signal':
                self._send_json(200, get_signal_quality())
            elif path == '/api/info':
                self._send_json(200, {'app_version': _app_version()})
            elif path == '/api/help':
                self._serve_file(os.path.join(_APP_DIR, 'readme.md'),
                                 'text/plain; charset=utf-8')
            elif path.startswith('/static/'):
                self._serve_static(path[len('/static/'):])
            else:
                self.send_error(404)
        except Exception as e:
            cp.log('GET error: ' + str(e))
            self._send_json(500, {'success': False, 'result': 'Server error'})

    def do_POST(self):
        """Handle JSON actions (unlock, save WiFi, speedtest)."""
        try:
            params = self._parse_form()
            if self.path == '/api/unlock':
                self._handle_unlock(params)
            elif self.path in ('/save', '/api/save'):
                self._handle_save(params)
            elif self.path in ('/speedtest', '/api/speedtest'):
                self._handle_speedtest(params)
            else:
                self.send_error(404)
        except Exception as e:
            cp.log('POST error: ' + str(e))
            self._send_json(500, {'success': False, 'result': 'Server error'})

    def _check_password(self, params):
        """Return True if the entered installer password is correct."""
        entered = params.get('password_entered', '')
        expected = get_config('installer_password')
        if entered and expected and hmac.compare_digest(
                entered.encode('utf-8'), str(expected).encode('utf-8')):
            return True
        cp.log('Incorrect installer password entered')
        return False

    def _handle_unlock(self, params):
        """Verify the installer password without changing anything."""
        if self._check_password(params):
            self._send_json(200, {'success': True, 'result': 'Unlocked'})
        else:
            self._send_json(200, {'success': False,
                                  'result': 'Incorrect password'})

    def _handle_save(self, params):
        """Process WiFi settings save."""
        wifi_ssid = params.get('wifi_ssid', '')
        wifi_password = params.get('wifi_password', '')
        if not self._check_password(params):
            self._send_json(200, {'success': False,
                                  'result': 'Incorrect password'})
            return
        if not wifi_ssid or not wifi_password:
            self._send_json(200, {'success': False,
                                  'result': 'Enter a network name and password'})
            return
        if len(wifi_ssid.encode('utf-8')) > 32:
            self._send_json(200, {'success': False,
                                  'result': 'Network name is too long (32 max)'})
            return
        if not 8 <= len(wifi_password) <= 63:
            self._send_json(200, {'success': False,
                                  'result': 'Password must be 8 to 63 characters'})
            return
        cp.log('Installer changed WiFi SSID to ' + wifi_ssid)
        cp.put('config/wlan/radio/0/bss/0/ssid', wifi_ssid)
        cp.put('config/wlan/radio/1/bss/0/ssid', wifi_ssid)
        cp.put('config/wlan/radio/0/bss/0/wpapsk', wifi_password)
        cp.put('config/wlan/radio/1/bss/0/wpapsk', wifi_password)
        self._send_json(200, {'success': True,
                              'result': 'Saved. WiFi is restarting.',
                              'current_ssid': wifi_ssid})

    def _handle_speedtest(self, params):
        """Process speedtest request."""
        if not self._check_password(params):
            self._send_json(200, {'success': False,
                                  'result': 'Incorrect password'})
            return
        if not _speedtest_lock.acquire(False):
            self._send_json(200, {'success': False,
                                  'result': 'A speedtest is already running'})
            return
        try:
            result = run_speedtest()
        finally:
            _speedtest_lock.release()
        if result.get('error'):
            self._send_json(200, {'success': False,
                                  'result': result['error']})
        else:
            self._send_json(200, {'success': True, 'speedtest': result})

    def _parse_form(self):
        """Parse a JSON or URL-encoded POST body into a flat dict."""
        length = int(self.headers.get('Content-Length', 0))
        if length <= 0 or length > 65536:
            return {}
        body = self.rfile.read(length).decode('utf-8')
        if 'application/json' in self.headers.get('Content-Type', ''):
            data = json.loads(body)
            return {k: str(v) for k, v in data.items()}
        return {k: v[0] for k, v in parse_qs(body).items()}

    def _serve_file(self, file_path, content_type):
        """Send one file with no caching."""
        try:
            with open(file_path, 'rb') as f:
                body = f.read()
        except (IOError, OSError):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _serve_static(self, rel_path):
        """Serve a file from static/, refusing paths outside it."""
        full = os.path.realpath(os.path.join(_STATIC_DIR, rel_path))
        if not full.startswith(os.path.realpath(_STATIC_DIR) + os.sep):
            self.send_error(404)
            return
        ext = os.path.splitext(full)[1].lower()
        self._serve_file(full, _MIME_TYPES.get(ext,
                                               'application/octet-stream'))

    def _send_json(self, code, data):
        """Send a JSON response."""
        body = json.dumps(data).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        """Suppress default HTTP logging."""
        pass


def _app_version():
    """Read the app version from package.ini."""
    try:
        config = configparser.ConfigParser()
        config.read(os.path.join(_APP_DIR, 'package.ini'))
        section = config.sections()[0]
        return '{}.{}.{}'.format(config.get(section, 'version_major'),
                                 config.get(section, 'version_minor'),
                                 config.get(section, 'version_patch'))
    except Exception:
        return ''


def run_speedtest():
    """Run speedtest with Ookla if available, fallback to netperf.

    Returns a dict with engine, download, upload (Mbps), and for Ookla
    also ping, isp and server. On failure returns {'error': message}.
    """
    try:
        if has_ookla():
            return run_speedtest_ookla()
        return run_speedtest_netperf()
    except Exception as e:
        cp.log('Speedtest error: ' + str(e))
        return {'error': 'Speedtest failed: ' + str(e)}


OOKLA_BINARIES = ('ookla', 'speedtest', 'speedtest-cli')


def has_ookla():
    """Check if ookla binary is present (BYOB)."""
    for binary in OOKLA_BINARIES:
        if os.path.exists(binary):
            if not os.access(binary, os.X_OK):
                try:
                    os.chmod(binary, 0o755)
                except Exception:
                    pass
            return True
    return False


def get_engine():
    """Name of the speedtest engine that will be used."""
    return 'Ookla' if has_ookla() else 'Netperf'


def run_speedtest_ookla():
    """Run speedtest using Ookla binary."""
    from speedtest_ookla import Speedtest
    cp.log('Starting Ookla Speedtest...')
    s = Speedtest(timeout=90)
    s.start()
    r = s.results
    download = round(r.download / 1000 / 1000, 2)
    upload = round(r.upload / 1000 / 1000, 2)
    cp.log('Ookla Speedtest Complete!')
    cp.log('Download: {}Mb/s  Upload: {}Mb/s'.format(download, upload))
    return {
        'engine': 'Ookla',
        'download': download,
        'upload': upload,
        'ping': round(r.ping),
        'isp': str(r.isp),
        'server': r.server.get('name', 'Unknown'),
    }


def run_speedtest_netperf():
    """Run speedtest using router's built-in netperf."""
    cp.log('Starting Netperf Speedtest...')
    result = cp.speed_test(duration=10, direction='both')
    if result:
        download = round(result.get('download_bps', 0) / 1000000, 2)
        upload = round(result.get('upload_bps', 0) / 1000000, 2)
        cp.log('Netperf Speedtest Complete!')
        cp.log('Download: {}Mb/s  Upload: {}Mb/s'.format(download, upload))
        return {'engine': 'Netperf', 'download': download, 'upload': upload}
    cp.log('Netperf returned no results')
    return {'error': 'Speedtest failed: no results'}


def get_ssid():
    """Get current WiFi SSID."""
    return cp.get('config/wlan/radio/1/bss/0/ssid')


def get_config(name):
    """Get appdata config value, fallback to serial number."""
    appdata = cp.get('config/system/sdk/appdata')
    try:
        password = [x['value'] for x in appdata if x['name'] == name][0]
        if not password:
            password = cp.get('status/product_info/manufacturing/serial_num')
    except Exception:
        cp.post('config/system/sdk/appdata',
                {'name': name, 'value': ''})
        password = cp.get('status/product_info/manufacturing/serial_num')
    return password


def get_signal_quality():
    """Get cellular signal metrics of the primary WAN device.

    Returns {'available': bool, 'device': str, and rssi/sinr/rsrp/rsrq}.
    """
    out = {'available': False, 'device': None,
           'rssi': None, 'sinr': None, 'rsrp': None, 'rsrq': None}
    try:
        dev = cp.get('status/wan/primary_device')
        out['device'] = dev
        if dev and dev.startswith('mdm-'):
            diagnostics = cp.get('status/wan/devices/' + dev
                                 + '/diagnostics')
            out['rssi'] = diagnostics.get('DBM')
            out['sinr'] = diagnostics.get('SINR')
            out['rsrp'] = diagnostics.get('RSRP')
            out['rsrq'] = diagnostics.get('RSRQ')
            out['available'] = True
    except Exception as e:
        cp.log('Signal quality error: ' + str(e))
    return out


if __name__ == '__main__':
    cp.log('Starting... edit Installer Password under System > SDK Data.')
    cp.log('Speedtest engine: ' + get_engine())
    get_config('installer_password')
    # Port: appdata Installer_UI_web_port, else first free from 8000 (up to 8100) (saved).
    cp.start_web_server(AppHandler)
    while True:
        time.sleep(60)
