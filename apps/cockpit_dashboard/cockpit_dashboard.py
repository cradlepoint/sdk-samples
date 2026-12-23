#!/usr/bin/env python3
"""
Cockpit Dashboard

A 3D starship-cockpit view of the router. A background thread samples the
router status tree and keeps one small JSON snapshot; the browser polls it
(/api/state) and a small set of cockpit controls post actions (/api/action).
The CLI screen sends router CLI commands to /api/cli, which runs them through
csterm (the same module as the cli_sample app).

The web port comes from cp.start_web_server(): appdata
"<app_name>_web_port" when set, otherwise the first free port from 8000.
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

import cp
from csterm import CSTerm

ON_ROUTER = os.path.exists('/var/tmp/cs.sock')

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_STATIC_DIR = os.path.join(_SCRIPT_DIR, 'static')

WEB_PORT = None

_MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.json': 'application/json',
}

# Seconds between samples of each section of the status tree. Cheap, small
# paths are sampled often; anything that returns a big tree is sampled rarely.
INTERVALS = {
    'system': 2.0,
    'wan': 3.0,
    'eth': 3.0,
    'wifi': 4.0,
    'vpn': 5.0,
    'gpio': 2.0,
    'obd': 2.0,
    'gps': 1.0,
    'misc': 5.0,
    'slow': 60.0,
}

_STATE_LOCK = threading.Lock()
_STATE = {}            # latest snapshot, section name -> data
_STATE_JSON = b'{}'    # serialized snapshot served to every browser
_ACTION = {'ping': None, 'busy': False, 'last': None}
_LAST_COUNTERS = {}    # device id -> (time, in bytes, out bytes)

# Perimeter Defense scoreboard (gunner station game), kept in a file so it survives
# reboots and is shared by every browser.
SCORES_FILE = os.path.join('tmp', 'swarm_scores.json')
SCORES_MAX = 5
SCORE_NAME_MAX = 10
SCORE_LIMIT = 99999999
_SCORES_LOCK = threading.Lock()
_SCORES = None         # loaded on first use: [{'name', 'score', 'stage', 'ts'}]
_LAST_ETH = {}         # ethernet port -> (time of last change, in, out, rx_bps, tx_bps)
ETH_IDLE_S = 15.0      # counters unchanged this long = port idle (rate 0)
# GPS track: real fixes from status/gps/fix, kept only when the router has
# moved GPS_MIN_MOVE_M from the last kept point, so a parked router's position
# jitter is not drawn as a route. Bounded to GPS_TRACK_MAX points.
GPS_MIN_MOVE_M = 15.0
GPS_TRACK_MAX = 200
_GPS_TRACK = []        # [[lat, lon], ...], oldest first
_GPS_TRACK_SINCE = None  # epoch seconds of the first kept point
_WIFI_SSIDS = {}       # (radio, bss) -> ssid, refreshed in the slow section
_WAN_IDS = []          # WAN device ids, refreshed in the slow section
_WAN_INFO = {}         # device id -> info dict, refreshed in the slow section
_WAN_RULE = {}         # device id -> config/wan/rules2 profile id (slow section)

HOST_RE = re.compile(r'^[A-Za-z0-9.\-]{1,253}$')

# Router CLI (the CLI screen). One csterm session is shared and only one
# command runs at a time. Appdata "cockpit_dashboard_cli" = off disables it.
CLI_FIELD = 'cockpit_dashboard_cli'
CLI_MAX_CMD = 300          # characters accepted per command
CLI_MAX_OUT = 64000        # characters of output returned per command
CLI_TIMEOUT = 25           # hard limit, seconds
CLI_SOFT_TIMEOUT = 15      # send ctrl-c after this many seconds
_CLI_LOCK = threading.Lock()
_CLI_TERM = None
_CTRL_RE = re.compile(r'[\x00-\x1f\x7f]')


# ----------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------

def _get(path):
    """cp.get that never raises."""
    try:
        return cp.get(path)
    except Exception as e:
        cp.log('get {} failed: {}'.format(path, e))
        return None


def _num(value, default=None):
    """Return value as float, or default when it is not numeric."""
    try:
        if value is None or isinstance(value, bool):
            return default
        return float(value)
    except (TypeError, ValueError):
        return default


def _read_package_ini():
    """Return (app_name, version) from package.ini."""
    app_name, version = 'cockpit_dashboard', '0.0.0'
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


def _scalars(d):
    """Keep only simple values of a dict so snapshots stay small."""
    out = {}
    if isinstance(d, dict):
        for k, v in d.items():
            if isinstance(v, (str, int, float, bool)) or v is None:
                out[k] = v
    return out


# ----------------------------------------------------------------------------
# Samplers: each returns a JSON-able value for one section
# ----------------------------------------------------------------------------

def sample_system():
    out = {}
    for key in ('uptime', 'temperature', 'modem_temperature', 'wan_signal_strength'):
        out[key] = _num(_get('status/system/' + key))
    cpu = _get('status/system/cpu')
    if isinstance(cpu, dict):
        out['cpu'] = {k: _num(cpu.get(k)) for k in ('user', 'nice', 'system')}
    load = _get('status/system/load_avg')
    if isinstance(load, dict):
        out['load'] = {k: _num(v) for k, v in load.items()}
    mem = _get('status/system/memory')
    if isinstance(mem, dict):
        total = _num(mem.get('memtotal'), 0)
        avail = _num(mem.get('memavailable'), 0)
        out['mem'] = {'total': total, 'available': avail}
    ntp = _get('status/system/ntp')
    if isinstance(ntp, dict):
        out['ntp'] = _scalars(ntp)
    disk = _get('status/mount/disk_usage/')
    if isinstance(disk, dict):
        out['disk'] = {'total': _num(disk.get('total_bytes'), 0),
                       'free': _num(disk.get('free_bytes'), 0)}
    out['time'] = _num(_get('status/system/time'))
    return out


def sample_wan():
    out = {
        'primary': _get('status/wan/primary_device'),
        'state': _get('status/wan/connection_state'),
        'devices': [],
    }
    ipinfo = _get('status/wan/ipinfo')
    if isinstance(ipinfo, dict):
        out['ipinfo'] = _scalars(ipinfo)
    now = time.time()
    for dev_id in list(_WAN_IDS):
        status = _get('status/wan/devices/{}/status'.format(dev_id))
        stats = _get('status/wan/devices/{}/stats'.format(dev_id))
        if not isinstance(status, dict):
            continue
        info = _WAN_INFO.get(dev_id, {})
        entry = {
            'id': dev_id,
            'type': 'cellular' if dev_id.startswith('mdm-') else
                    ('sfp' if 'sfp' in dev_id else 'ethernet'),
            'name': info.get('port') or info.get('type') or dev_id,
            'service': info.get('service_type'),
            'connection_state': status.get('connection_state'),
            'summary': status.get('summary'),
            'link_state': status.get('link_state'),
            'plugged': status.get('plugged'),
            'uptime': _num(status.get('uptime')),
            'signal': _num(status.get('signal_strength')),
            'health_score': _num(status.get('cellular_health_score')),
            'health_category': status.get('cellular_health_category'),
            'error': status.get('error_text') or None,
            'ip': (status.get('ipinfo') or {}).get('ip_address')
            if isinstance(status.get('ipinfo'), dict) else None,
            'rx_bps': None, 'tx_bps': None, 'rx_bytes': None, 'tx_bytes': None,
            'disabled': None,  # None = no WAN profile found, so no power control
        }
        rule = _WAN_RULE.get(dev_id)
        if rule:
            # absent/null means enabled (docs/ncos-api/config/wan-rules2.md)
            entry['disabled'] = _get('config/wan/rules2/{}/disabled'.format(rule)) is True
        if isinstance(stats, dict):
            rx, tx = _num(stats.get('in')), _num(stats.get('out'))
            entry['rx_bytes'], entry['tx_bytes'] = rx, tx
            last = _LAST_COUNTERS.get(dev_id)
            if last and rx is not None and tx is not None and now > last[0]:
                dt = now - last[0]
                entry['rx_bps'] = max(0.0, (rx - last[1]) * 8 / dt)
                entry['tx_bps'] = max(0.0, (tx - last[2]) * 8 / dt)
            if rx is not None and tx is not None:
                _LAST_COUNTERS[dev_id] = (now, rx, tx)
        if dev_id.startswith('mdm-'):
            diag = _get('status/wan/devices/{}/diagnostics'.format(dev_id))
            if isinstance(diag, dict):
                entry['radio'] = {
                    'rsrp': diag.get('RSRP'), 'rsrq': diag.get('RSRQ'),
                    'sinr': diag.get('SINR'), 'rsrp_5g': diag.get('RSRP_5G'),
                    'rsrq_5g': diag.get('RSRQ_5G'), 'sinr_5g': diag.get('SINR_5G'),
                    'dbm': diag.get('DBM'), 'band': diag.get('RFBAND'),
                    'srvc': diag.get('SRVC_TYPE'), 'temp': diag.get('MODEMTEMP'),
                }
        out['devices'].append(entry)
    return out


def sample_eth():
    ports = _get('status/ethernet')
    out = []
    now = time.time()
    if isinstance(ports, list):
        for p in ports:
            if not isinstance(p, dict):
                continue
            inc = p.get('incoming') if isinstance(p.get('incoming'), dict) else {}
            outg = p.get('outgoing') if isinstance(p.get('outgoing'), dict) else {}
            rx, tx = _num(inc.get('bytes')), _num(outg.get('bytes'))
            # Rates from the change in the router's byte counters. NCOS refreshes
            # them only every ~5-6 s, so measure between counter changes and hold
            # the last rate in between; no change for ETH_IDLE_S means idle.
            rx_bps = tx_bps = None
            key = p.get('port')
            last = _LAST_ETH.get(key)  # (time of last change, rx, tx, rx_bps, tx_bps)
            if rx is not None and tx is not None:
                if not last:
                    _LAST_ETH[key] = (now, rx, tx, None, None)
                elif (rx, tx) != (last[1], last[2]) and now > last[0]:
                    dt = now - last[0]
                    rx_bps = max(0.0, (rx - last[1]) * 8 / dt)
                    tx_bps = max(0.0, (tx - last[2]) * 8 / dt)
                    _LAST_ETH[key] = (now, rx, tx, rx_bps, tx_bps)
                elif now - last[0] > ETH_IDLE_S:
                    rx_bps = tx_bps = 0.0
                else:
                    rx_bps, tx_bps = last[3], last[4]
            out.append({
                'port': p.get('port'), 'name': p.get('port_name'),
                'enabled': p.get('enabled'), 'link': p.get('link'),
                'speed': p.get('link_speed'),
                'rx_bytes': rx, 'tx_bytes': tx, 'rx_bps': rx_bps, 'tx_bps': tx_bps,
                'errors': (_num(inc.get('errors'), 0) or 0) + (_num(outg.get('errors'), 0) or 0),
                'poe': outg.get('poe_power') or inc.get('poe_power'),
                'poe_voltage': _num(outg.get('poe_voltage', inc.get('poe_voltage'))),
                'poe_current': _num(outg.get('poe_current', inc.get('poe_current'))),
            })
    return out


def sample_wifi():
    clients = _get('status/wlan/clients')
    radios = _get('status/wlan/radio')
    leases = _get('status/dhcpd/leases')
    names = {}
    if isinstance(leases, list):
        for lease in leases:
            if isinstance(lease, dict) and lease.get('mac'):
                names[str(lease['mac']).upper()] = lease.get('hostname')
    out = {'state': _get('status/wlan/state'), 'radios': [], 'clients': []}
    if isinstance(radios, list):
        for i, r in enumerate(radios):
            if isinstance(r, dict):
                out['radios'].append({
                    'index': i, 'channel': r.get('channel'),
                    'band': r.get('band'), 'txpower': r.get('txpower'),
                })
    if isinstance(clients, list):
        for c in clients[:64]:
            if not isinstance(c, dict):
                continue
            mac = str(c.get('mac', ''))
            host = names.get(mac.upper())
            if host in ('*', None, '') or host.upper() == mac.upper().replace(':', '-'):
                host = None
            radio, bss = c.get('radio'), c.get('bss')
            out['clients'].append({
                'mac': mac, 'name': host, 'radio': radio, 'bss': bss,
                'ssid': _WIFI_SSIDS.get((radio, bss)),
                'rssi': _num(c.get('rssi0')), 'txrate': _num(c.get('txrate')),
                'rxrate': _num(c.get('rxrate')), 'time': _num(c.get('time')),
            })
    return out


def sample_vpn():
    tunnels = _get('status/vpn/tunnels')
    out = []
    if isinstance(tunnels, list):
        for t in tunnels:
            if isinstance(t, dict):
                out.append({'name': t.get('name'), 'enabled': t.get('enabled'),
                            'state': t.get('state')})
    return out


def sample_gpio():
    gpio = _get('status/gpio')
    return gpio if isinstance(gpio, dict) else None


def sample_obd():
    pids = _get('status/obd/pids')
    if not isinstance(pids, list):
        return None
    out = {'vin': _get('status/obd/vehicle/vin'), 'pids': []}
    for p in pids[:48]:
        if isinstance(p, dict):
            out['pids'].append(_scalars(p))
    return out


def sample_gps():
    fix = _get('status/gps/fix')
    if not isinstance(fix, dict):
        return None

    def dms(v):
        if not isinstance(v, dict):
            return None
        deg = _num(v.get('degree'))
        if deg is None:
            return None
        sign = -1.0 if (deg < 0 or str(v.get('degree')).startswith('-')) else 1.0
        return sign * (abs(deg) + (_num(v.get('minute'), 0) or 0) / 60.0
                       + (_num(v.get('second'), 0) or 0) / 3600.0)

    global _GPS_TRACK_SINCE
    lock = bool(fix.get('lock'))
    lat, lon = dms(fix.get('latitude')), dms(fix.get('longitude'))
    if lock and lat is not None and lon is not None:
        keep = True
        if _GPS_TRACK:
            plat, plon = _GPS_TRACK[-1]
            # equirectangular distance is accurate enough at these spans
            dy = (lat - plat) * 111320.0
            dx = (lon - plon) * 111320.0 * math.cos(math.radians(lat))
            keep = math.hypot(dx, dy) >= GPS_MIN_MOVE_M
        if keep:
            if not _GPS_TRACK:
                _GPS_TRACK_SINCE = time.time()
            _GPS_TRACK.append([round(lat, 6), round(lon, 6)])
            if len(_GPS_TRACK) > GPS_TRACK_MAX:
                del _GPS_TRACK[0]

    return {
        'track': list(_GPS_TRACK), 'track_since': _GPS_TRACK_SINCE,
        'track_min_m': GPS_MIN_MOVE_M,
        'lock': lock, 'satellites': _num(fix.get('satellites')),
        'lat': lat, 'lon': lon,
        'alt': _num(fix.get('altitude_meters')),
        'speed_knots': _num(fix.get('ground_speed_knots')),
        'heading': _num(fix.get('heading')), 'age': _num(fix.get('age')),
    }


def sample_misc():
    out = {'ecm_state': _get('status/ecm/state'),
           'lan_clients': None}
    clients = _get('status/lan/clients')
    if isinstance(clients, list):
        out['lan_clients'] = len(clients)
    return out


def sample_slow():
    """Names that rarely change: identity, WAN device list, SSIDs."""
    global _WAN_IDS
    info = {
        'model': _get('status/product_info/product_name'),
        'name': _get('config/system/system_id'),
        'serial': _get('status/product_info/manufacturing/serial_num'),
        'fw': None,
    }
    major = _get('status/fw_info/major_version')
    minor = _get('status/fw_info/minor_version')
    patch = _get('status/fw_info/patch_version')
    if major is not None and minor is not None:
        info['fw'] = '.'.join(str(x) for x in (major, minor, patch) if x is not None)
    devices = _get('status/wan/devices')
    if isinstance(devices, dict):
        _WAN_IDS = sorted(devices.keys())
        for dev_id, dev in devices.items():
            if isinstance(dev, dict) and isinstance(dev.get('info'), dict):
                _WAN_INFO[dev_id] = _scalars(dev['info'])
            if isinstance(dev, dict) and isinstance(dev.get('config'), dict):
                rule = dev['config'].get('_id_')
                if rule:
                    _WAN_RULE[dev_id] = rule
    radios = _get('config/wlan/radio')
    if isinstance(radios, list):
        for ri, radio in enumerate(radios):
            for bi, bss in enumerate((radio or {}).get('bss', []) or []):
                if isinstance(bss, dict):
                    _WIFI_SSIDS[(ri, bi)] = bss.get('ssid')
    return info


SAMPLERS = {
    'system': sample_system, 'wan': sample_wan, 'eth': sample_eth,
    'wifi': sample_wifi, 'vpn': sample_vpn, 'gpio': sample_gpio,
    'obd': sample_obd, 'gps': sample_gps, 'misc': sample_misc,
    'slow': sample_slow,
}
# 'slow' must run first so the WAN device list exists for the 'wan' sampler.
ORDER = ['slow', 'system', 'wan', 'eth', 'wifi', 'vpn', 'gpio', 'obd', 'gps', 'misc']


def collector_loop():
    """Sample each section on its own interval and publish a JSON snapshot."""
    global _STATE_JSON
    due = {name: 0.0 for name in SAMPLERS}
    while True:
        now = time.time()
        changed = False
        for name in ORDER:
            if now < due[name]:
                continue
            due[name] = now + INTERVALS[name]
            try:
                value = SAMPLERS[name]()
            except Exception as e:
                cp.log('sampler {} failed: {}'.format(name, e))
                continue
            with _STATE_LOCK:
                _STATE[name] = value
            changed = True
        if changed:
            with _STATE_LOCK:
                snap = dict(_STATE)
            snap['ts'] = time.time()
            snap['action'] = dict(_ACTION)
            try:
                payload = json.dumps(snap).encode('utf-8')
                with _STATE_LOCK:
                    _STATE_JSON = payload
            except Exception as e:
                cp.log('snapshot failed: {}'.format(e))
        time.sleep(0.25)


# ----------------------------------------------------------------------------
# Actions (whitelisted cockpit controls)
# ----------------------------------------------------------------------------

def _run_ping(host):
    try:
        _ACTION['busy'] = True
        _ACTION['ping'] = {'host': host, 'status': 'running', 'ts': time.time()}
        res = cp.ping_host(host, count=4)
        if isinstance(res, dict):
            res = _scalars(res)
            res['ts'] = time.time()
            if not res.get('status'):
                res['status'] = 'done'
            _ACTION['ping'] = res
        else:
            _ACTION['ping'] = {'host': host, 'status': 'error', 'ts': time.time()}
    except Exception as e:
        cp.log('ping failed: {}'.format(e))
        _ACTION['ping'] = {'host': host, 'status': 'error', 'ts': time.time()}
    finally:
        _ACTION['busy'] = False


def _set_wan_device(dev_id, enable):
    """Enable/disable a WAN device, retrying a failed config write 3 times."""
    for attempt in range(3):
        ok = cp.enable_wan_device(dev_id) if enable else cp.disable_wan_device(dev_id)
        if ok:
            return True
        time.sleep(1)
    return False


def cli_enabled():
    """The CLI is on unless appdata cockpit_dashboard_cli says off."""
    try:
        value = cp.get_appdata(CLI_FIELD)
    except Exception:
        value = None
    if value is None:
        return True
    return str(value).strip().lower() not in ('off', 'false', 'no', '0', 'disabled')


def run_cli(req):
    """Run one router CLI command through csterm. Returns (http_status, dict)."""
    global _CLI_TERM
    if not cli_enabled():
        return 403, {'ok': False, 'error': 'CLI is disabled ({} = off)'.format(CLI_FIELD)}
    cmd = _CTRL_RE.sub('', str(req.get('cmd') or '')).strip()
    if not cmd:
        return 400, {'ok': False, 'error': 'empty command'}
    if len(cmd) > CLI_MAX_CMD:
        return 400, {'ok': False, 'error': 'command too long'}
    if not _CLI_LOCK.acquire(False):
        return 409, {'ok': False, 'error': 'another command is still running'}
    try:
        cp.log('Cockpit CLI: {}'.format(cmd))
        if _CLI_TERM is None:
            _CLI_TERM = CSTerm(cp, timeout=CLI_TIMEOUT, soft_timeout=CLI_SOFT_TIMEOUT,
                               user='admin')
        started = time.time()
        out = _CLI_TERM.exec(cmd) or ''
        out = out.replace('\r', '').lstrip('\n')
        # the terminal echoes the command back as the first line
        first, _, rest = out.partition('\n')
        if first.strip() == cmd:
            out = rest
        truncated = len(out) > CLI_MAX_OUT
        if truncated:
            out = out[:CLI_MAX_OUT]
        return 200, {'ok': True, 'output': out, 'truncated': truncated,
                     'seconds': round(time.time() - started, 1)}
    except Exception as e:
        cp.log('CLI command failed: {}'.format(e))
        _CLI_TERM = None  # start a fresh session next time
        return 502, {'ok': False, 'error': 'CLI failed: {}'.format(e)}
    finally:
        _CLI_LOCK.release()


def do_action(req):
    """Run one whitelisted action. Returns (http_status, dict)."""
    name = req.get('action')
    if name == 'ping':
        host = str(req.get('host') or '8.8.8.8')
        if not HOST_RE.match(host):
            return 400, {'ok': False, 'error': 'invalid host'}
        if _ACTION['busy']:
            return 409, {'ok': False, 'error': 'ping already running'}
        threading.Thread(target=_run_ping, args=(host,), daemon=True).start()
        return 200, {'ok': True}
    if name == 'wan_device':
        dev_id = str(req.get('device') or '')
        if dev_id not in _WAN_IDS:
            return 400, {'ok': False, 'error': 'unknown device'}
        enable = bool(req.get('enable'))
        ok = _set_wan_device(dev_id, enable)
        _ACTION['last'] = {'action': 'wan_device', 'device': dev_id,
                           'enable': enable, 'ok': ok, 'ts': time.time()}
        cp.log('Cockpit: {} {} -> {}'.format(
            'enable' if enable else 'disable', dev_id, 'ok' if ok else 'FAILED'))
        return (200 if ok else 502), {'ok': ok}
    if name == 'reboot':
        if req.get('confirm') is not True:
            return 400, {'ok': False, 'error': 'confirm required'}
        cp.log('Cockpit: reboot requested')
        threading.Timer(1.0, cp.reboot_device).start()
        return 200, {'ok': True}
    return 400, {'ok': False, 'error': 'unknown action'}


# ----------------------------------------------------------------------------
# HTTP
# ----------------------------------------------------------------------------

def _clean_name(value):
    """Arcade tag: upper case letters, digits and . _ - or space, 10 chars max."""
    name = ''.join(c for c in str(value or '').upper()
                   if c.isascii() and (c.isalnum() or c in ' ._-'))
    return name.strip()[:SCORE_NAME_MAX] or 'PILOT'


def _clean_scores(rows):
    out = []
    for r in rows if isinstance(rows, list) else []:
        try:
            score = int(r.get('score', 0))
            stage = int(r.get('stage', 0))
        except (AttributeError, TypeError, ValueError):
            continue
        if 0 < score <= SCORE_LIMIT:
            out.append({'name': _clean_name(r.get('name')), 'score': score,
                        'stage': max(0, min(stage, 999)), 'ts': int(r.get('ts') or 0)})
    out.sort(key=lambda r: (-r['score'], r['ts']))
    return out[:SCORES_MAX]


def _load_scores():
    """Return the scoreboard, reading the file the first time. Lock held by caller."""
    global _SCORES
    if _SCORES is None:
        _SCORES = []
        try:
            with open(SCORES_FILE, 'r') as f:
                _SCORES = _clean_scores(json.load(f))
        except (IOError, OSError):
            pass  # no scores yet
        except Exception as e:
            cp.log('Scoreboard file unreadable, starting fresh: {}'.format(e))
    return _SCORES


def _save_scores(rows):
    """Write the board atomically so a reboot mid-write cannot corrupt it."""
    try:
        os.makedirs('tmp', exist_ok=True)
        part = SCORES_FILE + '.part'
        with open(part, 'w') as f:
            json.dump(rows, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(part, SCORES_FILE)
    except Exception as e:
        cp.log('Could not save scoreboard: {}'.format(e))


def get_scores():
    with _SCORES_LOCK:
        return list(_load_scores())


def add_score(req):
    """POST /api/scores {name, score, stage}: add a score, return the board."""
    global _SCORES
    try:
        score = int(req.get('score', 0))
        stage = int(req.get('stage', 0))
    except (TypeError, ValueError):
        return 400, {'ok': False, 'error': 'score and stage must be numbers'}
    if not 0 < score <= SCORE_LIMIT:
        return 400, {'ok': False, 'error': 'score out of range'}
    entry = {'name': _clean_name(req.get('name')), 'score': score,
             'stage': max(0, min(stage, 999)), 'ts': int(time.time())}
    with _SCORES_LOCK:
        rows = _clean_scores(_load_scores() + [entry])
        placed = entry in rows
        if placed:
            _SCORES = rows
            _save_scores(rows)
            cp.log('Perimeter Defense high score: {} {}'.format(entry['name'], score))
        board = list(rows)
    return 200, {'ok': True, 'placed': placed, 'entry': entry, 'scores': board}


def _read_help_content():
    for path in (os.path.join(_SCRIPT_DIR, 'readme.md'), '/app/readme.md'):
        try:
            with open(path, 'r') as f:
                return f.read()
        except (IOError, OSError):
            continue
    return 'Help documentation not available.'


class AppRequestHandler(http.server.BaseHTTPRequestHandler):
    """Routes for the cockpit page, JSON state, actions and static files."""

    def _send(self, code, body, ctype, cache='no-store'):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split('?')[0]
        try:
            if path in ('/', '/index.html'):
                self._serve_file(os.path.join(_SCRIPT_DIR, 'index.html'))
            elif path == '/api/state':
                with _STATE_LOCK:
                    body = _STATE_JSON
                self._send(200, body, 'application/json; charset=utf-8')
            elif path == '/api/help':
                self._send(200, _read_help_content().encode('utf-8'),
                           'text/plain; charset=utf-8')
            elif path == '/api/info':
                self._send(200, json.dumps(self._info()).encode('utf-8'),
                           'application/json; charset=utf-8')
            elif path == '/api/scores':
                self._send(200, json.dumps({'scores': get_scores()}).encode('utf-8'),
                           'application/json; charset=utf-8')
            elif path.startswith('/static/'):
                rel = os.path.normpath(path[len('/static/'):]).lstrip('/\\')
                full = os.path.join(_STATIC_DIR, rel)
                if rel.startswith('..') or not full.startswith(_STATIC_DIR):
                    self.send_error(403)
                else:
                    cache = 'max-age=3600' if '/libs/' in path else 'no-store'
                    self._serve_file(full, cache)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        path = self.path.split('?')[0]
        handlers = {'/api/action': do_action, '/api/cli': run_cli, '/api/scores': add_score}
        if path not in handlers:
            self.send_error(404)
            return
        try:
            length = min(int(self.headers.get('Content-Length', 0)), 4096)
            req = json.loads(self.rfile.read(length) or b'{}')
            if not isinstance(req, dict):
                raise ValueError('body must be an object')
            code, result = handlers[path](req)
        except Exception as e:
            code, result = 400, {'ok': False, 'error': str(e)}
        try:
            self._send(code, json.dumps(result).encode('utf-8'),
                       'application/json; charset=utf-8')
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _serve_file(self, full, cache='no-store'):
        if not os.path.isfile(full):
            self.send_error(404)
            return
        ext = os.path.splitext(full)[1].lower()
        with open(full, 'rb') as f:
            body = f.read()
        self._send(200, body, _MIME_TYPES.get(ext, 'application/octet-stream'), cache)

    def _info(self):
        _, version = _read_package_ini()
        with _STATE_LOCK:
            ident = _STATE.get('slow') or {}
        return {
            'router_model': ident.get('model') or 'N/A',
            'serial_number': ident.get('serial') or 'N/A',
            'mac_address': 'N/A',
            'firmware_version': ident.get('fw') or 'N/A',
            'app_version': version,
            'web_port': WEB_PORT,
        }

    def log_message(self, format, *args):
        pass  # one line per poll would flood the router log


def main():
    global WEB_PORT
    app_name, version = _read_package_ini()
    cp.log('Starting {} v{}...'.format(app_name, version))

    threading.Thread(target=collector_loop, daemon=True).start()

    httpd = cp.start_web_server(AppRequestHandler)
    if httpd is None:
        sys.exit(1)  # local run only; the reason is already printed
    WEB_PORT = httpd.server_port
    cp.log('Cockpit ready on port {}'.format(WEB_PORT))
    if not ON_ROUTER:
        print('Cockpit running at: http://localhost:{}  (Ctrl+C to stop)'.format(WEB_PORT))

    try:
        while True:
            time.sleep(60)
    except KeyboardInterrupt:
        httpd.shutdown()
        httpd.server_close()


if __name__ == '__main__':
    main()
