import http.server
import json
import os
import sys
import threading
import time
from collections import deque
from datetime import datetime

import cp

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')
APP_NAME = 'failover_modem_reset'
APP_VERSION = '1.1.0'
DEFAULT_HOUR = 2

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

# Shared state between the monitor loop and the web handler
_lock = threading.Lock()
_state = {
    'devices': [],      # modem devices with SIMs, as last polled
    'failovers': {},    # {port: failover_time}
    'last_poll': None,  # epoch of last successful poll
    'last_error': '',
}
_events = deque(maxlen=50)
WEB_PORT = None


def log(msg):
    """Log to the router log and keep a copy for the web UI."""
    cp.log(msg)
    with _lock:
        _events.appendleft({'time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'), 'message': msg})


def load_config():
    """Return (reboot_hour, reboot_timer) from appdata. timer is '' when not set."""
    timer = cp.get_appdata('reboot_timer') or ''
    hour = cp.get_appdata('reboot_hour') or ''
    try:
        hour = int(hour) if hour != '' else DEFAULT_HOUR
    except ValueError:
        hour = DEFAULT_HOUR
    try:
        timer = int(timer) if timer != '' else ''
    except ValueError:
        timer = ''
    return hour, timer


def get_mdm_devices(devices):
    """Return dict of {dev_id: dev} for modem devices that have SIMs."""
    mdms = {}
    for dev_id, dev in devices.items():
        info = dev.get('info', {})
        if info.get('type') != 'mdm':
            continue
        error = dev.get('status', {}).get('error_text', '') or ''
        if 'NOSIM' in error:
            continue
        mdms[dev_id] = dev
    return mdms


def _device_row(dev_id, dev):
    info = dev.get('info', {})
    diag = dev.get('diagnostics', {})
    return {
        'id': dev_id,
        'sim': info.get('sim', '?'),
        'port': info.get('port', ''),
        'carrier': info.get('carrier', ''),
        'summary': dev.get('status', {}).get('summary', ''),
        'signal': diag.get('RSRP', diag.get('RSSI', '')),
    }


def monitor_loop():
    """Poll modems, detect failover to sim2, and reset after the configured delay."""
    last_summaries = {}
    first_run = True

    while True:
        try:
            devices = cp.get('status/wan/devices') or {}
            mdms = get_mdm_devices(devices)
            with _lock:
                _state['devices'] = [_device_row(i, d) for i, d in mdms.items()]
                _state['last_poll'] = time.time()
                _state['last_error'] = ''
            failovers = _state['failovers']

            if first_run:
                for dev_id, dev in mdms.items():
                    sim = dev.get('info', {}).get('sim', '?')
                    summary = dev.get('status', {}).get('summary', '')
                    log(f'{dev_id} ({sim}): {summary}')
                    last_summaries[dev_id] = summary
                    if sim == 'sim2' and summary == 'connected':
                        port = dev.get('info', {}).get('port', '')
                        log(f'Already on sim2 ({dev_id}) port {port} - starting reboot timer')
                        with _lock:
                            failovers[port] = time.time()
                first_run = False
                time.sleep(3)
                continue

            # Track summary changes on all mdm devices with SIMs
            for dev_id, dev in mdms.items():
                info = dev.get('info', {})
                sim = info.get('sim', '?')
                summary = dev.get('status', {}).get('summary', '')
                if dev_id in last_summaries and last_summaries[dev_id] != summary:
                    log(f'{dev_id} ({sim}): {last_summaries[dev_id]} -> {summary}')
                    if sim == 'sim2' and summary == 'connected':
                        port = info.get('port', '')
                        if port not in failovers:
                            carrier = info.get('carrier', 'unknown')
                            diag = dev.get('diagnostics', {})
                            signal_str = diag.get('RSRP', diag.get('RSSI', 'N/A'))
                            alert_msg = (
                                f'FAILOVER DETECTED: sim2 connected on port {port} '
                                f'(dev={dev_id}, carrier={carrier}, signal={signal_str})'
                            )
                            log(alert_msg)
                            cp.alert(alert_msg)
                            with _lock:
                                failovers[port] = time.time()
                last_summaries[dev_id] = summary

            # Reload config from appdata each cycle
            reboot_hour, reboot_timer = load_config()

            # Reboot logic
            for port in list(failovers):
                now = datetime.now()
                due = False
                if reboot_timer != '':
                    if (time.time() - failovers[port]) >= reboot_timer * 60:
                        log(f'Reboot timer expired ({reboot_timer} min). '
                            f'Resetting sim2 on port {port}.')
                        due = True
                elif now.hour == reboot_hour and now.minute < 5:
                    log(f'Scheduled modem reset at {now.strftime("%H:%M")} for port {port}')
                    due = True
                if due:
                    for dev_id, dev in mdms.items():
                        info = dev.get('info', {})
                        if info.get('port') == port and info.get('sim') == 'sim2':
                            cp.put(f'control/wan/devices/{dev_id}/reset', None)
                            log(f'Reset {dev_id}')
                    with _lock:
                        del failovers[port]

            time.sleep(3)

        except Exception as e:
            with _lock:
                _state['last_error'] = str(e)
            log(f'Error: {e}')
            time.sleep(3)


def build_status():
    """Assemble the JSON served at /api/status."""
    hour, timer = load_config()
    now = time.time()
    with _lock:
        devices = list(_state['devices'])
        failovers = dict(_state['failovers'])
        last_poll = _state['last_poll']
        last_error = _state['last_error']
        events = list(_events)

    pending = []
    for port, ts in failovers.items():
        item = {'port': port, 'failover_ago': int(now - ts)}
        if timer != '':
            item['reset_in'] = max(0, int(ts + timer * 60 - now))
        else:
            item['reset_at'] = '%02d:00' % hour
        pending.append(item)

    return {
        'devices': devices,
        'pending': pending,
        'events': events,
        'last_poll_ago': int(now - last_poll) if last_poll else None,
        'last_error': last_error,
        'config': {
            'reboot_hour': hour,
            'reboot_timer': timer,
            'mode': 'timer' if timer != '' else 'hour',
        },
        'router_time': datetime.now().strftime('%H:%M:%S'),
        'app_version': APP_VERSION,
        'web_port': WEB_PORT,
    }


def save_config(payload):
    """Validate and store config. Blank values remove the appdata field.

    Returns an error string, or '' on success.
    """
    hour = str(payload.get('reboot_hour', '')).strip()
    timer = str(payload.get('reboot_timer', '')).strip()
    if hour != '':
        if not hour.isdigit() or not 0 <= int(hour) <= 23:
            return 'Reboot hour must be a whole number from 0 to 23'
    if timer != '':
        if not timer.isdigit() or int(timer) < 1:
            return 'Reboot timer must be a whole number of minutes (1 or more)'

    for name, value in (('reboot_hour', hour), ('reboot_timer', timer)):
        current = cp.get_appdata(name) or ''
        if value == current:
            continue
        if value == '':
            cp.delete_appdata(name)
        else:
            cp.put_appdata(name, value)
    return ''


class AppRequestHandler(http.server.BaseHTTPRequestHandler):
    """Serves the web UI and the status/config JSON API."""

    def _send(self, code, body, content_type):
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, obj, code=200):
        self._send(code, json.dumps(obj).encode('utf-8'), 'application/json; charset=utf-8')

    def _send_file(self, file_path):
        _, ext = os.path.splitext(file_path)
        ctype = _MIME_TYPES.get(ext.lower(), 'application/octet-stream')
        try:
            with open(file_path, 'rb') as f:
                body = f.read()
            self._send(200, body, ctype)
        except (IOError, OSError):
            self.send_error(404)

    def do_GET(self):
        path = self.path.split('?')[0]
        try:
            if path in ('/', '/index.html'):
                self._send_file(os.path.join(_SCRIPT_DIR, 'index.html'))
            elif path == '/api/status':
                self._send_json(build_status())
            elif path == '/api/info':
                self._send_json({'app_version': APP_VERSION, 'web_port': WEB_PORT})
            elif path == '/api/help':
                try:
                    with open(os.path.join(_SCRIPT_DIR, 'readme.md'), 'r') as f:
                        text = f.read()
                except (IOError, OSError):
                    text = 'Help documentation not available.'
                self._send(200, text.encode('utf-8'), 'text/plain; charset=utf-8')
            elif path.startswith('/static/'):
                rel = path[len('/static/'):].replace('..', '')
                full = os.path.join(_STATIC_DIR, rel)
                if os.path.isfile(full):
                    self._send_file(full)
                else:
                    self.send_error(404)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            cp.log(f'Web error: {e}')

    def do_POST(self):
        path = self.path.split('?')[0]
        if path != '/api/config':
            self.send_error(404)
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            payload = json.loads(self.rfile.read(length) or b'{}')
            err = save_config(payload)
            if err:
                self._send_json({'ok': False, 'error': err}, 400)
            else:
                log('Config saved from web UI')
                self._send_json({'ok': True})
        except Exception as e:
            cp.log(f'Config save error: {e}')
            self._send_json({'ok': False, 'error': str(e)}, 500)

    def log_message(self, format, *args):
        pass


def main():
    global WEB_PORT
    log('Starting Failover Modem Reset...')
    hour, timer = load_config()
    if timer != '':
        log(f'Config: reboot_timer={timer} min')
    else:
        log(f'Config: reboot_hour={hour}')

    httpd = cp.start_web_server(AppRequestHandler)
    if httpd is None:
        sys.exit(1)  # local run only; reason already printed
    WEB_PORT = httpd.server_port
    log(f'Web server started on port {WEB_PORT}')

    try:
        monitor_loop()
    except KeyboardInterrupt:
        httpd.shutdown()
        httpd.server_close()


if __name__ == '__main__':
    main()
