// Signal Alert - status, settings and alert history pages.
(() => {
    const REFRESH_MS = 5000;
    const CONFIG_REFRESH_MS = 30000;

    let config = null;      // last config loaded from the server
    let dirty = false;      // the settings form has unsaved edits
    let lastConfigLoad = 0;
    let lastStatus = null;  // last /api/status, for the Settings page meters

    const $ = (id) => document.getElementById(id);

    function esc(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function toast(message, type) {
        if (window.webAppTemplate) {
            window.webAppTemplate.showToast(esc(message), type || 'info');
        }
    }

    async function api(path, options) {
        const res = await fetch(path, Object.assign({ cache: 'no-store' }, options || {}));
        let data = null;
        try { data = await res.json(); } catch (e) { data = null; }
        if (!res.ok) {
            const err = new Error((data && data.error) || ('HTTP ' + res.status));
            err.data = data;
            throw err;
        }
        return data;
    }

    function ago(seconds) {
        if (seconds === null || seconds === undefined) return '';
        if (seconds < 60) return seconds + 's ago';
        if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
        if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
        return Math.floor(seconds / 86400) + 'd ago';
    }

    function unitOf(name) {
        const entry = config && config.catalog.find((c) => c.name === name);
        return entry ? entry.unit : '';
    }

    // ---- Signal meter -----------------------------------------------------
    // Higher is better for every metric. METER_RANGE is the span drawn;
    // METER_BANDS are the quality bands (upper bound of each), the same
    // ones the dsds_wan_verify app uses. They only color the meter:
    // alerts always compare against the configured threshold.
    const METER_RANGE = {
        DBM: [-120, -50], RSRP: [-130, -70], RSRQ: [-20, -3], SINR: [-5, 30],
    };
    const METER_BANDS = {
        DBM: [{ to: -85, cls: 'poor' }, { to: -75, cls: 'fair' }, { to: -65, cls: 'good' }, { to: Infinity, cls: 'excellent' }],
        RSRP: [{ to: -111, cls: 'poor' }, { to: -103, cls: 'fair' }, { to: -85, cls: 'good' }, { to: Infinity, cls: 'excellent' }],
        RSRQ: [{ to: -12, cls: 'poor' }, { to: -9, cls: 'fair' }, { to: -5, cls: 'good' }, { to: Infinity, cls: 'excellent' }],
        SINR: [{ to: 7, cls: 'poor' }, { to: 10, cls: 'fair' }, { to: 12.5, cls: 'good' }, { to: Infinity, cls: 'excellent' }],
    };
    ['RSRP', 'RSRQ', 'SINR'].forEach((k) => {
        METER_RANGE[k + '_5G'] = METER_RANGE[k];
        METER_BANDS[k + '_5G'] = METER_BANDS[k];
    });
    const BAND_LABEL = { poor: 'Poor', fair: 'Fair', good: 'Good', excellent: 'Excellent' };
    // Rough share of the 14rem meter one label character needs, so a band
    // too narrow for its whole word shows no word rather than a clipped one.
    const PCT_PER_CHAR = 100 * (0.42 / 14);

    function meterPct(name, value) {
        const [lo, hi] = METER_RANGE[name];
        return Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
    }

    function bandClass(name, value) {
        const band = METER_BANDS[name].find((b) => value <= b.to);
        return band ? band.cls : 'excellent';
    }

    function meterSegments(name) {
        let prev = 0;
        return METER_BANDS[name].map((b) => {
            const pct = meterPct(name, b.to === Infinity ? METER_RANGE[name][1] : b.to);
            const width = Math.max(0, pct - prev);
            prev = pct;
            const label = BAND_LABEL[b.cls];
            const text = width >= label.length * PCT_PER_CHAR
                ? `<span class="sa-meter-band-label">${label}</span>` : '';
            return `<span class="sa-meter-band ${b.cls}" style="width:${width.toFixed(1)}%">${text}</span>`;
        }).join('');
    }

    function meterTicks(name) {
        return METER_BANDS[name].slice(0, -1).map((b) =>
            `<span class="sa-meter-tick" style="left:${meterPct(name, b.to).toFixed(1)}%">${esc(b.to)}</span>`
        ).join('');
    }

    function meterHtml(name, value) {
        if (value === '' || value === null || value === undefined) {
            return '<span class="sa-muted">–</span>';
        }
        const unit = unitOf(name);
        const text = esc(value + (unit ? ' ' + unit : ''));
        const num = Number(value);
        if (!METER_BANDS[name] || isNaN(num)) {
            return `<span class="sa-meter-num">${text}</span>`;
        }
        return `<span class="sa-meter">
            <span class="sa-meter-body">
                <span class="sa-meter-track">${meterSegments(name)}
                    <span class="sa-meter-marker" style="left:${Math.max(1, meterPct(name, num)).toFixed(1)}%"></span>
                </span>
                <span class="sa-meter-ticks">${meterTicks(name)}</span>
            </span>
            <span class="sa-meter-num ${bandClass(name, num)}">${text}</span>
        </span>`;
    }

    function indicator(kind, icon, title, detail) {
        const cls = kind ? ' status-indicator-' + kind : '';
        return `<div class="status-indicator${cls}">
            <span class="status-indicator-icon"><i class="fas ${icon}"></i></span>
            <div class="status-indicator-text"><strong>${esc(title)}</strong><span>${esc(detail)}</span></div>
        </div>`;
    }

    function stateBadge(row) {
        switch (row.state) {
            case 'ok': return '<span class="sa-badge sa-ok">OK</span>';
            case 'below': return '<span class="sa-badge sa-below">Below</span>';
            case 'recovering':
                return `<span class="sa-badge sa-recovering">Recovering ${esc(row.recover_in)}s</span>`;
            default: return '<span class="sa-badge sa-muted">Not reported</span>';
        }
    }

    function eventBadge(kind) {
        return kind === 'below'
            ? '<span class="sa-badge sa-below">Below</span>'
            : '<span class="sa-badge sa-ok">Recovered</span>';
    }

    function slotLabel(modem) {
        const parts = [];
        if (modem.port) parts.push(modem.port);
        if (modem.sim) parts.push(modem.sim.toUpperCase());
        return parts.join(' ');
    }

    // ---- Status -----------------------------------------------------------

    function renderSummary(s) {
        const items = [];
        if (s.waiting_for_wan) {
            items.push(indicator('warning', 'fa-circle-notch fa-spin', 'Waiting for WAN',
                'Monitoring starts once the router is online'));
        } else if (!s.monitored.length) {
            items.push(indicator('warning', 'fa-pause', 'Not monitoring', 'No metric has a threshold'));
        } else {
            items.push(indicator('success', 'fa-heartbeat', 'Monitoring',
                s.monitored.join(', ') + (s.updated_ago !== null ? ' · updated ' + ago(s.updated_ago) : '')));
        }
        items.push(indicator(s.modems.length ? 'success' : 'warning', 'fa-broadcast-tower',
            s.modems.length + (s.modems.length === 1 ? ' modem' : ' modems'),
            s.modems.length ? 'Reporting monitored metrics' : 'None report the monitored metrics yet'));
        if (s.modems.length) {
            items.push(s.active_count
                ? indicator('danger', 'fa-exclamation-triangle', s.active_count + ' below threshold',
                    'Recovery alert follows once signal holds')
                : indicator('success', 'fa-check-circle', 'Signal OK', 'All metrics above threshold'));
        }
        const g = s.gps || {};
        items.push(g.latitude !== null && g.latitude !== undefined
            ? indicator('success', 'fa-map-marker-alt', 'GPS fix',
                g.latitude.toFixed(5) + ', ' + g.longitude.toFixed(5))
            : indicator('', 'fa-map-marker-alt', 'No GPS fix', 'Alerts are sent without a location'));
        $('summary').innerHTML = items.join('');
    }

    function renderModems(s) {
        const box = $('modems');
        if (!s.modems.length) {
            const note = s.waiting_for_wan ? 'Waiting for a WAN connection.'
                : 'No modem is reporting ' + (s.monitored.join(' or ') || 'a monitored metric') + '.';
            box.innerHTML = `<div class="element-example"><p class="sa-empty">${esc(note)}</p></div>`;
            return;
        }
        box.innerHTML = s.modems.map((m) => {
            const rows = m.metrics.map((r) => `<tr>
                <td><strong>${esc(r.name)}</strong></td>
                <td>${meterHtml(r.name, r.value)}</td>
                <td class="num">${esc(r.threshold + ' ' + unitOf(r.name))}</td>
                <td>${stateBadge(r)}</td>
            </tr>`).join('');
            const other = m.other.length
                ? `<p class="sa-hint">Also reported: ${m.other.map((o) => esc(o.name + ' ' + o.value)).join(' · ')}</p>`
                : '';
            const conn = m.connection_state || 'unknown';
            const connCls = conn === 'connected' ? 'sa-ok' : 'sa-muted';
            return `<div class="element-example">
                <h3><i class="fas fa-broadcast-tower"></i> ${esc(m.carrier)}</h3>
                <div class="sa-meta">
                    <span><strong>${esc(slotLabel(m))}</strong> ${esc(m.uid)}</span>
                    <span class="${connCls}">${esc(conn)}</span>
                    ${m.service ? `<span>${esc(m.service)}</span>` : ''}
                    ${m.band ? `<span>${esc(m.band)}</span>` : ''}
                </div>
                <div class="sa-scroll"><table class="sa-table">
                    <thead><tr><th>Metric</th><th>Now</th><th>Threshold</th><th>State</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table></div>
                ${other}
            </div>`;
        }).join('');
    }

    function historyTable(alerts, full) {
        if (!alerts.length) return '<p class="sa-empty">No alerts yet.</p>';
        const head = full
            ? '<tr><th>Time</th><th>Event</th><th>Modem</th><th>Metric</th><th>Value</th><th>Threshold</th><th>Sent to NCM</th></tr>'
            : '<tr><th>When</th><th>Event</th><th>Message</th></tr>';
        const body = alerts.map((a) => full
            ? `<tr>
                <td>${esc(a.time)}</td><td>${eventBadge(a.kind)}</td>
                <td>${esc(a.carrier)} <span class="sa-muted">${esc(a.uid)}</span></td>
                <td>${esc(a.metric)}</td><td class="num">${esc(a.value)}</td>
                <td class="num">${esc(a.threshold)}</td>
                <td>${a.sent ? '<span class="sa-ok"><i class="fas fa-check"></i></span>'
                    : '<span class="sa-muted" title="Not accepted by the router">No</span>'}</td>
            </tr>`
            : `<tr><td title="${esc(a.time)}">${esc(ago(a.ago))}</td><td>${eventBadge(a.kind)}</td><td>${esc(a.message)}</td></tr>`
        ).join('');
        return `<table class="sa-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
    }

    async function refreshStatus() {
        try {
            const s = await api('api/status');
            lastStatus = s;
            renderSummary(s);
            renderModems(s);
            $('recent-alerts').innerHTML = historyTable(s.recent_alerts, false);
            renderNowCells();
        } catch (e) {
            $('summary').innerHTML = indicator('danger', 'fa-plug', 'App not reachable', e.message);
        }
    }

    async function refreshHistory() {
        try {
            const h = await api('api/history');
            $('history-table').innerHTML = historyTable(h.alerts, true);
        } catch (e) {
            $('history-table').innerHTML = `<p class="sa-empty">Could not load history: ${esc(e.message)}</p>`;
        }
    }

    // ---- Settings ---------------------------------------------------------

    function setDirty(value) {
        dirty = value;
        $('dirty-flag').classList.toggle('show', value);
    }

    // Current value of every known metric on each modem, from the last
    // status poll. Monitored metrics are in m.metrics, the rest in m.other.
    function modemLevels() {
        if (!lastStatus) return [];
        return lastStatus.modems.map((m) => {
            const values = {};
            m.metrics.concat(m.other).forEach((r) => { values[r.name] = r.value; });
            return { label: [m.carrier, slotLabel(m)].filter(Boolean).join(' · '), values };
        });
    }

    // Fill only the Now cells, never the whole row, so a threshold being
    // typed is not lost when the status refreshes.
    function renderNowCells() {
        const modems = modemLevels();
        document.querySelectorAll('#metric-rows td[data-now]').forEach((td) => {
            const name = td.getAttribute('data-now');
            if (!lastStatus) {
                td.innerHTML = '<span class="sa-muted">Loading...</span>';
            } else if (!modems.length) {
                td.innerHTML = '<span class="sa-muted">No modem</span>';
            } else {
                td.innerHTML = modems.map((m) => {
                    const v = m.values[name];
                    const label = modems.length > 1 ? `<div class="sa-now-label">${esc(m.label)}</div>` : '';
                    const level = v === undefined || v === ''
                        ? '<span class="sa-muted">not reported</span>' : meterHtml(name, v);
                    return `<div class="sa-now-item">${label}${level}</div>`;
                }).join('');
            }
        });
    }

    function metricRow(name, threshold) {
        const entry = config.catalog.find((c) => c.name === name) || { label: name, unit: '' };
        return `<tr data-metric="${esc(name)}">
            <td><strong>${esc(name)}</strong><div class="sa-hint">${esc(entry.label)}</div></td>
            <td data-now="${esc(name)}"></td>
            <td><span class="sa-threshold-cell">
                <input type="number" class="form-input sa-threshold" step="0.1" required
                    value="${esc(threshold)}" aria-label="${esc(name)} threshold">
                ${esc(entry.unit)}</span></td>
            <td><button type="button" class="btn btn-secondary" data-remove="${esc(name)}" title="Stop monitoring ${esc(name)}">
                <i class="fas fa-times"></i></button></td>
        </tr>`;
    }

    function currentNames() {
        return Array.from(document.querySelectorAll('#metric-rows tr[data-metric]'))
            .map((tr) => tr.getAttribute('data-metric'));
    }

    function refreshAddSelect() {
        const used = new Set(currentNames());
        const options = config.catalog.filter((c) => !used.has(c.name));
        const select = $('add-metric-select');
        select.innerHTML = options.length
            ? options.map((c) => `<option value="${esc(c.name)}">${esc(c.name)} – ${esc(c.label)}${c.reported ? '' : ' (not reported now)'}</option>`).join('')
            : '<option value="">All metrics added</option>';
        select.disabled = !options.length;
        $('add-metric-btn').disabled = !options.length;
    }

    function renderConfig(c) {
        config = c;
        const tbody = $('metric-rows');
        tbody.innerHTML = c.metrics.length
            ? c.metrics.map((m) => metricRow(m.name, m.threshold)).join('')
            : '';
        $('recovery-seconds').value = c.recovery_seconds;
        $('poll-interval').value = c.poll_interval;
        refreshAddSelect();
        renderNowCells();
        setDirty(false);
        lastConfigLoad = Date.now();
    }

    async function loadConfig(force) {
        if (dirty && !force) return;
        try {
            renderConfig(await api('api/config'));
        } catch (e) {
            toast('Could not load settings: ' + e.message, 'error');
        }
    }

    function collectForm() {
        const metrics = Array.from(document.querySelectorAll('#metric-rows tr[data-metric]')).map((tr) => ({
            name: tr.getAttribute('data-metric'),
            threshold: tr.querySelector('input').value,
        }));
        return {
            metrics,
            recovery_seconds: $('recovery-seconds').value,
            poll_interval: $('poll-interval').value,
        };
    }

    async function saveConfig(e) {
        e.preventDefault();
        const payload = collectForm();
        if (!payload.metrics.length) {
            toast('Add at least one metric to monitor.', 'warning');
            return;
        }
        const btn = $('save-btn');
        btn.disabled = true;
        try {
            const res = await api('api/config', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            renderConfig(res.config);
            toast('Settings saved.', 'success');
            refreshStatus();
        } catch (err) {
            toast(err.message, 'error');
            if (err.data && err.data.config) renderConfig(err.data.config);
        } finally {
            btn.disabled = false;
        }
    }

    function bindSettings() {
        $('settings-form').addEventListener('submit', saveConfig);
        $('settings-form').addEventListener('input', () => setDirty(true));
        $('revert-btn').addEventListener('click', () => loadConfig(true));
        $('add-metric-btn').addEventListener('click', () => {
            const name = $('add-metric-select').value;
            if (!name) return;
            const entry = config.catalog.find((c) => c.name === name);
            $('metric-rows').insertAdjacentHTML('beforeend', metricRow(name, entry ? entry.default : ''));
            const input = $('metric-rows').lastElementChild.querySelector('input');
            if (input) input.focus();
            refreshAddSelect();
            renderNowCells();
            setDirty(true);
        });
        $('metric-rows').addEventListener('click', (e) => {
            const btn = e.target.closest('[data-remove]');
            if (!btn) return;
            const row = btn.closest('tr');
            if (row) row.remove();
            refreshAddSelect();
            setDirty(true);
        });
        $('clear-history-btn').addEventListener('click', async () => {
            if (!window.confirm('Clear the alert history stored on the router?')) return;
            try {
                await api('api/history/clear', { method: 'POST' });
                toast('Alert history cleared.', 'success');
                refreshHistory();
                refreshStatus();
            } catch (err) {
                toast(err.message, 'error');
            }
        });
        // Refresh history each time its page is opened.
        document.querySelectorAll('[data-element="history"]').forEach((el) =>
            el.addEventListener('click', refreshHistory));
    }

    document.addEventListener('DOMContentLoaded', () => {
        bindSettings();
        loadConfig(true).then(refreshStatus);
        refreshHistory();
        setInterval(() => {
            refreshStatus();
            if ($('history').classList.contains('active')) refreshHistory();
            // Pick up changes made in NCM, but never over unsaved edits.
            if (!dirty && Date.now() - lastConfigLoad > CONFIG_REFRESH_MS) loadConfig(false);
        }, REFRESH_MS);
    });
})();
