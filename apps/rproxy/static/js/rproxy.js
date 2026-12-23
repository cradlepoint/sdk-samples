(function () {
    'use strict';

    var TYPE_HELP = {
        manual: 'Devices connect to a port on the router, and the router passes the traffic on to one device. The device sees the router as the sender.',
        auto: 'Use this when you want a router port for every device on your LAN, for example to reach each device\'s SSH or web page. Each connected device gets the next free port in the range you choose, and traffic to that port goes to the port you pick on that device.'
    };
    var lan = { networks: [], clients: [] };

    function esc(s) {
        return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function toast(msg, type) {
        if (window.webAppTemplate && window.webAppTemplate.showToast) {
            window.webAppTemplate.showToast(msg, type || 'info', 4000);
        }
    }

    function api(path, body) {
        var opts = body === undefined ? {} : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        };
        return fetch(path, opts).then(function (r) {
            return r.json().then(function (j) {
                if (!r.ok) { throw new Error(j.error || ('HTTP ' + r.status)); }
                return j;
            });
        });
    }

    function duration(s) {
        if (s === null || s === undefined) { return '-'; }
        var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
        if (d) { return d + 'd ' + h + 'h'; }
        if (h) { return h + 'h ' + m + 'm'; }
        if (m) { return m + 'm ' + (s % 60) + 's'; }
        return s + 's';
    }

    function renderStatus(data) {
        var rows = data.proxies.map(function (p) {
            var state = p.state === 'running'
                ? '<span class="rp-ok"><i class="fas fa-check-circle"></i> running</span>'
                : '<span class="rp-bad"><i class="fas fa-times-circle"></i> exited (' + esc(p.exit_code) + ')</span>';
            var out = p.output.length ? '<code>' + esc(p.output[p.output.length - 1]) + '</code>' : '';
            return '<tr><td>' + state + '</td><td><code>' + esc(p.listen) + '</code></td><td><code>' +
                esc(p.target) + '</code></td><td>' + esc(p.protocol) + '</td><td>' + esc(p.rule) +
                '</td><td>' + duration(p.uptime) + '</td><td>' + out + '</td></tr>';
        });
        document.getElementById('proxy-rows').innerHTML =
            rows.length ? rows.join('') : '<tr><td colspan="7">No proxies configured. Add a rule under Rules.</td></tr>';
        var running = data.proxies.filter(function (p) { return p.state === 'running'; }).length;
        document.getElementById('status-summary').textContent = running + ' of ' + data.proxies.length + ' running';
        document.getElementById('problems').innerHTML = data.problems.map(function (p) {
            return '<p class="rp-bad"><i class="fas fa-exclamation-triangle"></i> ' + esc(p) + '</p>';
        }).join('');
    }

    function renderRules() {
        var rows = rules.map(function (r, i) {
            var err = r.error ? '<br><span class="rp-bad">' + esc(r.error) + '</span>' : '';
            return '<tr><td>' + esc(r.name) + '</td><td>' + (r.auto ? 'Dynamic' : 'Fixed') +
                '</td><td><code>' + esc(r.value) + '</code>' + err + '</td><td>' +
                '<button type="button" class="btn btn-secondary" data-act="edit" data-i="' + i + '">Edit</button> ' +
                '<button type="button" class="btn btn-danger" data-act="delete" data-i="' + i + '">Delete</button></td></tr>';
        });
        document.getElementById('rule-rows').innerHTML =
            rows.length ? rows.join('') : '<tr><td colspan="4">No rules yet.</td></tr>';
    }

    var rules = [];
    var rulesLoaded = false;
    function refreshStatus() {
        if (!rulesLoaded) { refreshRules(); }
        return api('api/status').then(renderStatus).catch(function () {});
    }

    function refreshRules() {
        return api('api/rules').then(function (d) { rules = d.rules; rulesLoaded = true; renderRules(); }).catch(function () {
            if (!rulesLoaded) {
                $('rule-rows').innerHTML = '<tr><td colspan="4">Could not load rules. Retrying...</td></tr>';
            }
        });
    }

    function $(id) { return document.getElementById(id); }
    function isAuto() { return $('rule-type').value === 'auto'; }
    function isRaw() { return $('raw-toggle').checked; }
    function num(id) { var v = $(id).value.trim(); return /^\d+$/.test(v) ? parseInt(v, 10) : NaN; }
    function okPort(n) { return n >= 1 && n <= 65535; }

    function setListen(addr) {
        var sel = $('f-listen');
        if (addr && !Array.prototype.some.call(sel.options, function (o) { return o.value === addr; })) {
            var o = document.createElement('option');
            o.value = addr;
            o.textContent = 'Custom (' + addr + ')';
            sel.appendChild(o);
        }
        if (addr) { sel.value = addr; }
    }

    function fillListenOptions() {
        var sel = $('f-listen');
        var keep = sel.value;
        var opts = lan.networks.map(function (n) {
            return '<option value="' + esc(n.ip) + '">' + esc(n.name) + ' (' + esc(n.ip) + ')</option>';
        });
        opts.push('<option value="0.0.0.0">All router addresses, including WAN (0.0.0.0)</option>');
        opts.push('<option value="127.0.0.1">Router itself only (127.0.0.1)</option>');
        sel.innerHTML = opts.join('');
        setListen(keep || (lan.networks.length ? lan.networks[0].ip : '0.0.0.0'));
        $('client-list').innerHTML = lan.clients.map(function (c) {
            return '<option value="' + esc(c.ip) + '">' + esc(c.mac) + '</option>';
        }).join('');
    }

    // Returns {value, summary, preview, error}
    function build() {
        var listen = $('f-listen').value;
        var proto = $('f-proto').value;
        var P = proto.toUpperCase();
        var where = listen === '127.0.0.1' ? ' (only programs on the router itself can connect)'
            : listen === '0.0.0.0' ? ' (reachable from every router interface, including WAN)' : '';
        if (!isAuto()) {
            var lp = num('f-lport'), rp = num('f-rport'), host = $('f-rhost').value.trim();
            if (!okPort(lp) || !okPort(rp) || !host) {
                return { error: 'Fill in the inbound router port, the device and the device port.' };
            }
            return {
                value: [listen, lp, host, rp, proto].join(':'),
                summary: P + ' traffic sent to ' + listen + ':' + lp + ' on the router is forwarded to ' +
                    host + ':' + rp + where + '.'
            };
        }
        var first = num('f-first'), last = num('f-last'), ap = num('f-aport');
        if (!okPort(first) || !okPort(last) || !okPort(ap)) {
            return { error: 'Fill in the first and last inbound router port and the port on each device.' };
        }
        if (last < first) { return { error: 'The last router port must not be below the first.' }; }
        var ports = first === last ? String(first) : first + '-' + last;
        var rows = lan.clients.map(function (c, i) {
            var p = first + i;
            return p <= last
                ? '<tr><td>' + esc(listen) + ':' + p + '</td><td>' + esc(c.ip) + ':' + ap + '</td></tr>'
                : '<tr><td class="rp-bad">no port left</td><td>' + esc(c.ip) + '</td></tr>';
        });
        var preview = '<p>Right now this would create:</p>' + (rows.length
            ? '<table class="rp-table"><thead><tr><th>Router port</th><th>Forwards to</th></tr></thead><tbody>' +
              rows.join('') + '</tbody></table>' +
              '<p>New devices take the next port. Ports are handed out in the router\'s client list order, so a device can move to a different port when others connect or leave.</p>'
            : '<p>No devices are connected to the LAN.</p>');
        return {
            value: [listen, ports, ap, proto].join(':'),
            summary: 'Each LAN device gets one ' + P + ' port from ' + first + ' to ' + last + ' on ' + listen +
                '. Traffic to that port is forwarded to port ' + ap + ' on the device' + where + '.',
            preview: preview
        };
    }

    function currentValue() {
        return isRaw() ? $('f-raw').value.trim() : (build().value || '');
    }

    function render() {
        var auto = isAuto();
        $('type-help').textContent = TYPE_HELP[auto ? 'auto' : 'manual'];
        Array.prototype.forEach.call(document.querySelectorAll('.rp-m'), function (el) { el.style.display = auto ? 'none' : ''; });
        Array.prototype.forEach.call(document.querySelectorAll('.rp-a'), function (el) { el.style.display = auto ? '' : 'none'; });
        $('guided').style.display = isRaw() ? 'none' : '';
        $('raw-field').style.display = isRaw() ? '' : 'none';
        var b = isRaw() ? { summary: '', preview: '' } : build();
        $('summary').textContent = b.error || b.summary || '';
        $('summary').className = 'rp-summary' + (b.error ? ' rp-bad' : '');
        $('preview').innerHTML = b.preview || '';
        $('rule-value-preview').textContent = currentValue() || '-';
    }

    // Fill the guided fields from stored text. Returns false when it cannot be shown as fields.
    function parseInto(value, auto) {
        var parts = value.trim().split(':');
        if (parts[0].indexOf('.') < 0) { parts.unshift('127.0.0.1'); }
        if (auto) {
            if (parts.length === 3) { parts.push('tcp'); }
            var m = /^(\d+)(?:-(\d+))?$/.exec(parts[1] || '');
            if (parts.length !== 4 || !m) { return false; }
            setListen(parts[0]);
            $('f-first').value = m[1];
            $('f-last').value = m[2] || m[1];
            $('f-aport').value = parts[2];
            $('f-proto').value = parts[3].toLowerCase() === 'udp' ? 'udp' : 'tcp';
        } else {
            if (parts.length === 4) { parts.push('tcp'); }
            if (parts.length !== 5) { return false; }
            setListen(parts[0]);
            $('f-lport').value = parts[1];
            $('f-rhost').value = parts[2];
            $('f-rport').value = parts[3];
            $('f-proto').value = parts[4].toLowerCase() === 'udp' ? 'udp' : 'tcp';
        }
        return true;
    }

    function resetForm() {
        $('rule-form').reset();
        $('rule-name').value = '';
        $('rule-type').disabled = false;
        $('form-title').textContent = 'Add rule';
        $('cancel-btn').style.display = 'none';
        fillListenOptions();
        if (lan.networks.length) { setListen(lan.networks[0].ip); }
        $('f-first').value = '20020';
        $('f-last').value = '20030';
        render();
    }

    function refreshLan() {
        return api('api/lan').then(function (d) { lan = d; fillListenOptions(); render(); }).catch(function () {});
    }

    function init() {
        resetForm();
        refreshLan();
        ['rule-type', 'raw-toggle'].forEach(function (id) { $(id).addEventListener('change', render); });
        $('rule-form').addEventListener('input', render);
        $('rule-form').addEventListener('change', render);
        $('rule-type').addEventListener('change', function () { $('f-raw').value = ''; render(); });
        $('raw-toggle').addEventListener('change', function () {
            if (isRaw()) {
                $('f-raw').value = build().value || $('f-raw').value;
            } else if ($('f-raw').value.trim() && !parseInto($('f-raw').value, isAuto())) {
                $('raw-toggle').checked = true;
                toast('That text cannot be shown as fields. Keep editing it as text.', 'error');
            }
            render();
        });
        $('cancel-btn').addEventListener('click', resetForm);

        $('rule-form').addEventListener('submit', function (e) {
            e.preventDefault();
            var value;
            if (isRaw()) {
                value = $('f-raw').value.trim();
            } else {
                var b = build();
                if (b.error) { toast(b.error, 'error'); return; }
                value = b.value;
            }
            api('api/rules/save', {
                name: $('rule-name').value,
                auto: isAuto(),
                value: value
            }).then(function (r) {
                toast('Saved ' + r.name, 'success');
                resetForm();
                refreshRules();
                setTimeout(refreshStatus, 1500);
            }).catch(function (err) { toast(err.message, 'error'); });
        });

        $('rule-rows').addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-act]');
            if (!btn) { return; }
            var r = rules[parseInt(btn.getAttribute('data-i'), 10)];
            if (!r) { return; }
            if (btn.getAttribute('data-act') === 'edit') {
                resetForm();
                $('rule-name').value = r.name;
                $('rule-type').value = r.auto ? 'auto' : 'manual';
                $('rule-type').disabled = true;
                $('form-title').textContent = 'Edit ' + r.name;
                $('cancel-btn').style.display = '';
                $('f-raw').value = r.value;
                var shown = parseInto(r.value, r.auto);
                $('raw-toggle').checked = !shown;
                render();
                $('rule-form').scrollIntoView();
            } else if (window.confirm('Delete ' + r.name + '?')) {
                api('api/rules/delete', { name: r.name }).then(function () {
                    toast('Deleted ' + r.name, 'success');
                    refreshRules();
                    setTimeout(refreshStatus, 1500);
                }).catch(function (err) { toast(err.message, 'error'); });
            }
        });

        $('reload-btn').addEventListener('click', function () {
            api('api/reload', {}).then(function () {
                toast('Applying rules', 'info');
                setTimeout(refreshStatus, 1500);
            }).catch(function (err) { toast(err.message, 'error'); });
        });

        refreshStatus();
        refreshRules();
        setInterval(refreshStatus, 5000);
        setInterval(refreshLan, 30000);
    }

    document.addEventListener('DOMContentLoaded', init);
})();
