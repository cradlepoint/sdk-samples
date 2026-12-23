"""rproxy: reverse proxy manager with a web interface for config and status.

Rules live in appdata (config/system/sdk/appdata):
  rproxy.<n>       [local_host:]local_port:remote_host:remote_port[:tcp|udp]
  rproxy.auto.<n>  [local_host:]local_port_ranges:remote_port[:tcp|udp]
The web UI edits those same appdata entries.
"""
import collections
import configparser
import http.server
import json
import os
import re
import subprocess
import sys
import threading
import time
from ipaddress import ip_address

import cp

ON_ROUTER = os.path.exists('/var/tmp/cs.sock')
_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC = os.path.join(_DIR, 'static')
POLL_SECONDS = 10
MAX_OUTPUT_LINES = 20
MAX_BODY = 4096

APPDATA = 'config/system/sdk/appdata'
RULE_NAME_RE = re.compile(r'^rproxy\.(auto\.)?[A-Za-z0-9_-]+$')
HOST_RE = re.compile(r'^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$')

_lock = threading.Lock()
_reload = threading.Event()
_procs = {}      # key -> dict(proc, source, started, lines)
_problems = []   # rule/startup problems shown in the UI
WEB_PORT = None


# ---------------------------------------------------------------- rule parsing

def _port(text):
    n = int(text)
    if not 1 <= n <= 65535:
        raise ValueError('port out of range: {}'.format(text))
    return n


def _host(text):
    if not HOST_RE.match(text):
        raise ValueError('invalid host: {}'.format(text))
    return text


def _protocol(text):
    p = text.upper()
    if p not in ('TCP', 'UDP'):
        raise ValueError('protocol must be tcp or udp')
    return p


def parse_rule(value):
    """Return (local_host, local_port, remote_host, remote_port, proto)."""
    parts = value.strip().split(':')
    if '.' not in parts[0]:
        parts.insert(0, '127.0.0.1')
    if len(parts) < 5:
        parts.append('TCP')
    if len(parts) != 5:
        raise ValueError('expected local_port:remote_host:remote_port[:proto]')
    ip_address(parts[0])
    return (parts[0], _port(parts[1]), _host(parts[2]), _port(parts[3]),
            _protocol(parts[4]))


def parse_ranges(text):
    """Validate '80,8000-8010' and return a list of (first, last)."""
    out = []
    for r in text.split(','):
        bounds = r.split('-')
        if len(bounds) > 2:
            raise ValueError('invalid port range: {}'.format(r))
        first = _port(bounds[0])
        last = _port(bounds[-1])
        if last < first:
            raise ValueError('invalid port range: {}'.format(r))
        out.append((first, last))
    return out


def parse_auto_rule(value):
    """Return (local_host, ranges_text, remote_port, proto)."""
    parts = value.strip().split(':')
    if '.' not in parts[0]:
        parts.insert(0, '127.0.0.1')
    if len(parts) < 4:
        parts.append('TCP')
    if len(parts) != 4:
        raise ValueError('expected local_port_ranges:remote_port[:proto]')
    ip_address(parts[0])
    parse_ranges(parts[1])
    return parts[0], parts[1], _port(parts[2]), _protocol(parts[3])


def validate(name, value):
    """Return an error string, or None when the rule is valid."""
    try:
        if name.startswith('rproxy.auto.'):
            parse_auto_rule(value)
        else:
            parse_rule(value)
    except Exception as e:
        return str(e)
    return None


def rule_entries():
    """Appdata entries that are rproxy rules (not e.g. rproxy_web_port)."""
    data = cp.get(APPDATA) or []
    return [d for d in data if d.get('name', '').startswith('rproxy.')]


# --------------------------------------------------------------- proxy engine

def get_binary():
    arch = subprocess.check_output(['uname', '-m'], universal_newlines=True).strip()
    names = {'armv7l': 'rproxy_arm', 'x86_64': 'rproxy_amd64', 'aarch64': 'rproxy_arm64'}
    if arch not in names:
        raise RuntimeError('unsupported architecture {}'.format(arch))
    path = os.path.join('.', names[arch])
    os.chmod(path, 0o755)  # tar extraction on the router drops the execute bit
    return path


def _port_stream(ranges_text):
    for first, last in parse_ranges(ranges_text):
        for p in range(first, last + 1):
            yield p


def desired_proxies():
    """Return ({key: source_name}, [problems]) from the current appdata."""
    wanted = {}
    problems = []
    entries = rule_entries()
    clients = None
    for e in sorted(entries, key=lambda d: d['name']):
        name, value = e['name'], e.get('value', '')
        err = validate(name, value)
        if err:
            problems.append('{}: {}'.format(name, err))
            continue
        if name.startswith('rproxy.auto.'):
            if clients is None:
                clients = cp.get('status/lan/clients') or []
            local_host, ranges_text, remote_port, proto = parse_auto_rule(value)
            ports = _port_stream(ranges_text)
            for client in clients:
                try:
                    ip = client['ip_address']
                    if ip_address(ip).version != 4:
                        continue
                    key = '{}:{}:{}:{}:{}'.format(local_host, next(ports), ip, remote_port, proto)
                    wanted[key] = name
                except StopIteration:
                    problems.append('{}: more LAN clients than ports in {}; extra clients are not proxied'
                                    .format(name, ranges_text))
                    break
                except Exception:
                    continue
        else:
            lh, lp, rh, rp, proto = parse_rule(value)
            wanted['{}:{}:{}:{}:{}'.format(lh, lp, rh, rp, proto)] = name
    return wanted, problems


def _pump(proc, lines):
    for raw in proc.stdout:
        line = raw.decode('utf-8', 'replace').rstrip()
        lines.append(line)
        cp.log(line)


def _stop(entry):
    p = entry['proc']
    if p.poll() is None:
        p.kill()
    try:
        p.wait(timeout=5)
    except Exception:
        pass


def _start(key, source):
    lh, lp, rh, rp, proto = key.split(':')
    cmd = [get_binary(), '-b', '{}:{}'.format(lh, lp), '-r', '{}:{}'.format(rh, rp), '-p', proto]
    cp.log('starting rproxy: {}'.format(' '.join(cmd)))
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    lines = collections.deque(maxlen=MAX_OUTPUT_LINES)
    t = threading.Thread(target=_pump, args=(p, lines))
    t.daemon = True
    t.start()
    return {'proc': p, 'source': source, 'started': time.time(), 'lines': lines}


def reconcile(retry_exited):
    """Make the running processes match the appdata rules."""
    global _problems
    try:
        wanted, problems = desired_proxies()
    except Exception as e:
        cp.log('rproxy: cannot read config: {}'.format(e))
        return
    with _lock:
        for key in list(_procs):
            if key not in wanted:
                cp.log('stopping rproxy {}'.format(key))
                _stop(_procs.pop(key))
        for key, source in wanted.items():
            entry = _procs.get(key)
            if entry is not None:
                entry['source'] = source
                if entry['proc'].poll() is None or not retry_exited:
                    continue
                _stop(entry)
            try:
                _procs[key] = _start(key, source)
            except Exception as e:
                problems.append('{}: cannot start {}: {}'.format(source, key, e))
        _problems = problems


def snapshot():
    now = time.time()
    out = []
    with _lock:
        for key, e in sorted(_procs.items()):
            code = e['proc'].poll()
            lh, lp, rh, rp, proto = key.split(':')
            out.append({
                'rule': e['source'],
                'auto': e['source'].startswith('rproxy.auto.'),
                'listen': '{}:{}'.format(lh, lp),
                'target': '{}:{}'.format(rh, rp),
                'protocol': proto,
                'state': 'running' if code is None else 'exited',
                'exit_code': code,
                'pid': e['proc'].pid,
                'uptime': int(now - e['started']) if code is None else None,
                'output': list(e['lines'])[-5:],
            })
        problems = list(_problems)
    return {'proxies': out, 'problems': problems}


def engine_loop():
    reconcile(True)
    while True:
        forced = _reload.wait(POLL_SECONDS)
        _reload.clear()
        reconcile(forced)


# ------------------------------------------------------------------- web API

def list_rules():
    rules = []
    for e in sorted(rule_entries(), key=lambda d: d['name']):
        rules.append({
            'name': e['name'],
            'value': e.get('value', ''),
            'auto': e['name'].startswith('rproxy.auto.'),
            'error': validate(e['name'], e.get('value', '')),
        })
    return rules


def next_name(auto):
    prefix = 'rproxy.auto.' if auto else 'rproxy.'
    used = set(e['name'].lower() for e in rule_entries())
    n = 0
    while '{}{}'.format(prefix, n) in used:
        n += 1
    return '{}{}'.format(prefix, n)


def save_rule(body):
    """Create or update a rule. Returns (status, payload)."""
    value = str(body.get('value', '')).strip()
    name = str(body.get('name', '')).strip()
    if name:
        if not RULE_NAME_RE.match(name):
            return 400, {'error': 'invalid rule name'}
        if not any(e['name'] == name for e in rule_entries()):
            return 404, {'error': 'rule not found'}
    else:
        name = next_name(bool(body.get('auto')))
    err = validate(name, value)
    if err:
        return 400, {'error': err}
    cp.put_appdata(name, value)
    if cp.get_appdata(name) != value:
        return 500, {'error': 'router did not save the rule'}
    _reload.set()
    return 200, {'name': name}


def delete_rule(body):
    name = str(body.get('name', '')).strip()
    if not RULE_NAME_RE.match(name):
        return 400, {'error': 'invalid rule name'}
    cp.delete_appdata(name)
    if cp.get_appdata(name) is not None:
        return 500, {'error': 'router did not delete the rule'}
    _reload.set()
    return 200, {'name': name}


def lan_info():
    """Router LAN addresses and connected IPv4 clients, for the rule builder."""
    networks = []
    for uid, net in (cp.get('status/lan/networks') or {}).items():
        info = net.get('info', {})
        if info.get('ip_address'):
            networks.append({'name': info.get('name') or uid, 'ip': info['ip_address']})
    clients = []
    for c in cp.get('status/lan/clients') or []:
        try:
            if ip_address(c['ip_address']).version == 4:
                clients.append({'ip': c['ip_address'], 'mac': c.get('mac', '')})
        except Exception:
            continue
    return {'networks': networks, 'clients': clients}


def _app_info():
    cfg = configparser.ConfigParser()
    cfg.read(os.path.join(_DIR, 'package.ini'))
    sec = cfg.sections()[0] if cfg.sections() else 'rproxy'
    version = '{}.{}.{}'.format(cfg.get(sec, 'version_major', fallback='0'),
                                cfg.get(sec, 'version_minor', fallback='0'),
                                cfg.get(sec, 'version_patch', fallback='0'))
    info = {'router_model': 'N/A', 'serial_number': 'N/A', 'mac_address': 'N/A',
            'firmware_version': 'N/A', 'app_version': version, 'web_port': WEB_PORT}
    for key, fn in (('router_model', cp.get_router_model),
                    ('serial_number', cp.get_serial_number),
                    ('mac_address', cp.get_mac),
                    ('firmware_version', cp.get_firmware_version)):
        try:
            v = fn()
            if v:
                info[key] = str(v)
        except Exception:
            pass
    return info


_MIME = {'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
         '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml',
         '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf'}


class Handler(http.server.BaseHTTPRequestHandler):

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode('utf-8'), 'application/json; charset=utf-8')

    def _file(self, path):
        real = os.path.realpath(path)
        if not real.startswith(_STATIC + os.sep) and real != os.path.join(_DIR, 'index.html'):
            return self.send_error(404)
        try:
            with open(real, 'rb') as f:
                body = f.read()
        except (IOError, OSError):
            return self.send_error(404)
        ext = os.path.splitext(real)[1].lower()
        self._send(200, body, _MIME.get(ext, 'application/octet-stream'))

    def do_GET(self):
        path = self.path.split('?')[0]
        try:
            if path in ('/', '/index.html'):
                self._file(os.path.join(_DIR, 'index.html'))
            elif path.startswith('/static/'):
                self._file(os.path.join(_DIR, path.lstrip('/')))
            elif path == '/api/status':
                self._json(200, snapshot())
            elif path == '/api/rules':
                self._json(200, {'rules': list_rules()})
            elif path == '/api/lan':
                self._json(200, lan_info())
            elif path == '/api/info':
                self._json(200, _app_info())
            elif path == '/api/help':
                with open(os.path.join(_DIR, 'readme.md'), 'rb') as f:
                    self._send(200, f.read(), 'text/plain; charset=utf-8')
            else:
                self.send_error(404)
        except Exception as e:
            cp.log('rproxy web error: {}'.format(e))
            try:
                self._json(500, {'error': 'internal error'})
            except Exception:
                pass

    def do_POST(self):
        path = self.path.split('?')[0]
        try:
            # JSON content type forces a CORS preflight, which blocks cross-site form posts.
            if 'application/json' not in self.headers.get('Content-Type', ''):
                return self._json(415, {'error': 'JSON required'})
            length = int(self.headers.get('Content-Length', 0))
            if length > MAX_BODY:
                return self._json(413, {'error': 'request too large'})
            body = json.loads(self.rfile.read(length) or b'{}')
            if not isinstance(body, dict):
                return self._json(400, {'error': 'object expected'})
            if path == '/api/rules/save':
                code, out = save_rule(body)
            elif path == '/api/rules/delete':
                code, out = delete_rule(body)
            elif path == '/api/reload':
                _reload.set()
                code, out = 200, {'ok': True}
            else:
                return self.send_error(404)
            self._json(code, out)
        except ValueError:
            self._json(400, {'error': 'invalid request'})
        except Exception as e:
            cp.log('rproxy web error: {}'.format(e))
            self._json(500, {'error': 'internal error'})

    def log_message(self, fmt, *args):
        pass


def main():
    global WEB_PORT
    cp.log('starting rproxy')
    try:
        subprocess.run(['killall', 'rproxy_arm', 'rproxy_arm64', 'rproxy_amd64'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass
    httpd = cp.start_web_server(Handler)
    if httpd is None:
        sys.exit(1)  # local run only
    WEB_PORT = httpd.server_port
    t = threading.Thread(target=engine_loop)
    t.daemon = True
    t.start()
    try:
        while True:
            time.sleep(60)
    except KeyboardInterrupt:
        httpd.shutdown()


if __name__ == '__main__':
    main()
