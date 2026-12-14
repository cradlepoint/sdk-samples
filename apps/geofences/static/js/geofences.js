/* Geofences web UI: draw circles/polygons on a Leaflet map, enable/disable
   them, and edit the PUT/POST actions that run when inside or outside. */
(function () {
    'use strict';

    var ACTION_TYPES = ['boolean', 'integer', 'float', 'string', 'json'];
    var METHODS = [['PUT', 'PUT'], ['POST', 'POST'], ['ALERT', 'Alert'], ['LOG', 'Log']];
    var STATE_TEXT = { inside: 'Inside', outside: 'Outside', disabled: 'Disabled', unknown: 'Waiting' };

    var fences = [];          // last copy saved on the router
    var savedOnRouter = false;
    var draft = null;         // geofence being edited (deep copy)
    var draftDirty = false;
    var states = {};          // id -> inside | outside | disabled | unknown
    var gps = null;
    var lastEvents = '';

    var map, routerMarker, layers = {}, handles = [];
    var drawMode = null, drawPts = [], drawPreview = null, drawDots = [], drawCenter = null;
    var firstFit = true;

    var $ = function (id) { return document.getElementById(id); };

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function clone(o) { return JSON.parse(JSON.stringify(o)); }
    function toast(msg, type) {
        if (window.webAppTemplate && window.webAppTemplate.showToast) {
            window.webAppTemplate.showToast(msg, type || 'info', 5000);
        }
    }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

    /* ---------------------------------------------------------------- API */
    async function waitForServer() {
        // Saving appdata can restart the app; wait for the web server to return.
        for (var i = 0; i < 30; i++) {
            await sleep(1000);
            try { var r = await fetch('api/info', { cache: 'no-store' }); if (r.ok) return; } catch (e) { /* retry */ }
        }
        throw new Error('The router did not respond');
    }
    async function postJson(url, body) {
        var opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
        var res;
        try { res = await fetch(url, opts); }
        catch (e) { await waitForServer(); res = await fetch(url, opts); }
        var data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Request failed');
        return data;
    }
    async function saveList(list) {
        var data = await postJson('api/geofences', { geofences: list });
        fences = data.geofences;
        savedOnRouter = true;
        return data;
    }

    /* -------------------------------------------------------------- style */
    function styleFor(f, selected) {
        var st = states[f.id];
        var w = selected ? 4 : 2;
        if (!f.enabled) return { color: '#6b7280', fillColor: '#6b7280', fillOpacity: 0.05, weight: w, dashArray: '6 6' };
        if (st === 'inside') return { color: '#059669', fillColor: '#059669', fillOpacity: 0.28, weight: w, dashArray: null };
        return { color: '#4f46e5', fillColor: '#4f46e5', fillOpacity: 0.15, weight: w, dashArray: null };
    }
    function displayList() {
        var list = fences.map(function (f) { return (draft && draft.id === f.id) ? draft : f; });
        if (draft && draft._new) list.push(draft);
        return list;
    }
    function shapeInfo(f) {
        if (f.shape === 'polygon') return 'Polygon, ' + f.points.length + ' points';
        return 'Circle, ' + f.radius + ' m radius';
    }

    /* ---------------------------------------------------------------- map */
    function initMap() {
        map = L.map('gf-map', { doubleClickZoom: false }).setView([39, -98], 4);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }).addTo(map);
        map.on('click', onMapClick);
        map.on('dblclick', onMapDblClick);
        map.on('mousemove', onMapMove);
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && drawMode) cancelDraw();
        });
    }

    function renderMap() {
        Object.keys(layers).forEach(function (id) { map.removeLayer(layers[id]); });
        layers = {};
        displayList().forEach(function (f) {
            var sel = draft && draft.id === f.id;
            var layer = f.shape === 'polygon'
                ? L.polygon(f.points, styleFor(f, sel))
                : L.circle([f.lat, f.lon], Object.assign({ radius: f.radius }, styleFor(f, sel)));
            layer.bindTooltip(esc(f.name), { permanent: true, direction: 'center', className: 'gf-label' });
            layer.on('click', function (e) {
                if (drawMode) return;
                L.DomEvent.stopPropagation(e);
                selectFence(f.id);
            });
            layer.addTo(map);
            layers[f.id] = layer;
        });
        renderHandles();
    }

    function restyle() {
        displayList().forEach(function (f) {
            if (layers[f.id]) layers[f.id].setStyle(styleFor(f, draft && draft.id === f.id));
        });
    }

    function clearHandles() {
        handles.forEach(function (h) { map.removeLayer(h); });
        handles = [];
    }
    function handleIcon(extra) { return L.divIcon({ className: '', html: '<div class="gf-handle ' + (extra || '') + '"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }); }
    function radiusPoint(f) {
        var dLon = (f.radius / (6371008.8 * Math.cos(f.lat * Math.PI / 180))) * 180 / Math.PI;
        return [f.lat, f.lon + dLon];
    }

    function renderHandles() {
        clearHandles();
        if (!draft) return;
        var layer = layers[draft.id];
        if (draft.shape === 'polygon') {
            draft.points.forEach(function (p, i) {
                var m = L.marker(p, { draggable: true, icon: handleIcon() }).addTo(map);
                m.on('drag', function () {
                    var ll = m.getLatLng();
                    draft.points[i] = [round6(ll.lat), round6(ll.lng)];
                    layer.setLatLngs(draft.points);
                    draftDirty = true;
                });
                m.on('contextmenu', function () {
                    if (draft.points.length <= 3) { toast('A polygon needs at least 3 points', 'warning'); return; }
                    draft.points.splice(i, 1);
                    draftDirty = true;
                    renderMap(); fillEditor();
                });
                handles.push(m);
            });
        } else {
            var center = L.marker([draft.lat, draft.lon], { draggable: true, icon: handleIcon() }).addTo(map);
            var rad = L.marker(radiusPoint(draft), { draggable: true, icon: handleIcon('radius') }).addTo(map);
            center.on('drag', function () {
                var ll = center.getLatLng();
                draft.lat = round6(ll.lat); draft.lon = round6(ll.lng);
                layer.setLatLng(ll);
                rad.setLatLng(radiusPoint(draft));
                draftDirty = true; fillCircleFields();
            });
            rad.on('drag', function () {
                var r = Math.max(1, Math.round(L.latLng(draft.lat, draft.lon).distanceTo(rad.getLatLng())));
                draft.radius = r;
                layer.setRadius(r);
                draftDirty = true; fillCircleFields();
            });
            rad.on('dragend', function () { rad.setLatLng(radiusPoint(draft)); });
            handles.push(center, rad);
        }
    }
    function round6(n) { return Math.round(n * 1e6) / 1e6; }

    function fitAll() {
        var bounds = [];
        Object.keys(layers).forEach(function (id) { bounds.push(layers[id].getBounds()); });
        if (!bounds.length) return false;
        var b = bounds[0];
        bounds.slice(1).forEach(function (x) { b = b.extend(x); });
        map.fitBounds(b.pad(0.3), { maxZoom: 17 });
        return true;
    }

    /* ------------------------------------------------------------ drawing */
    function setHint(text) { $('gf-hint').textContent = text; }
    var DEFAULT_HINT = 'Pick a shape, then click on the map. Map tiles load from OpenStreetMap in your browser.';

    function startDraw(mode) {
        if (!confirmDiscard()) return;
        closeEditor();
        cancelDraw();
        drawMode = mode; drawPts = []; drawCenter = null;
        $('gf-map').classList.add('drawing');
        $('draw-cancel').style.display = '';
        $('draw-circle').disabled = $('draw-polygon').disabled = true;
        setHint(mode === 'circle'
            ? 'Click the center of the circle, then click again to set the radius. Esc cancels.'
            : 'Click each corner of the area. Double-click the last corner to finish (3 points minimum). Esc cancels.');
    }
    function cancelDraw() {
        if (drawPreview) { map.removeLayer(drawPreview); drawPreview = null; }
        drawDots.forEach(function (d) { map.removeLayer(d); });
        drawDots = [];
        drawMode = null; drawPts = []; drawCenter = null;
        $('gf-map').classList.remove('drawing');
        $('draw-cancel').style.display = 'none';
        $('draw-circle').disabled = $('draw-polygon').disabled = false;
        setHint(DEFAULT_HINT);
    }
    function dot(latlng) {
        var d = L.circleMarker(latlng, { radius: 5, color: '#4f46e5', fillColor: '#fff', fillOpacity: 1, weight: 2, interactive: false }).addTo(map);
        drawDots.push(d);
    }
    function onMapClick(e) {
        if (!drawMode) return;
        if (drawMode === 'circle') {
            if (!drawCenter) {
                drawCenter = e.latlng;
                dot(e.latlng);
                drawPreview = L.circle(e.latlng, { radius: 1, color: '#4f46e5', fillOpacity: 0.15, interactive: false }).addTo(map);
            } else {
                var r = Math.max(1, Math.round(drawCenter.distanceTo(e.latlng)));
                var c = drawCenter;
                cancelDraw();
                newDraft({ shape: 'circle', lat: round6(c.lat), lon: round6(c.lng), radius: r });
            }
            return;
        }
        // polygon: ignore the second click of a double-click (same pixel)
        if (drawPts.length) {
            var prev = map.latLngToContainerPoint(drawPts[drawPts.length - 1]);
            if (prev.distanceTo(map.latLngToContainerPoint(e.latlng)) < 4) return;
        }
        drawPts.push(e.latlng);
        dot(e.latlng);
        updatePolyPreview(null);
    }
    function onMapMove(e) {
        if (!drawMode) return;
        if (drawMode === 'circle' && drawCenter && drawPreview) {
            drawPreview.setRadius(Math.max(1, drawCenter.distanceTo(e.latlng)));
        } else if (drawMode === 'polygon' && drawPts.length) {
            updatePolyPreview(e.latlng);
        }
    }
    function updatePolyPreview(cursor) {
        var pts = drawPts.slice();
        if (cursor) pts.push(cursor);
        if (!drawPreview) {
            drawPreview = L.polygon(pts, { color: '#4f46e5', fillOpacity: 0.15, dashArray: '6 6', interactive: false }).addTo(map);
        } else {
            drawPreview.setLatLngs(pts);
        }
    }
    function onMapDblClick() {
        if (drawMode !== 'polygon') return;
        if (drawPts.length < 3) { toast('Add at least 3 points first', 'warning'); return; }
        var pts = drawPts.map(function (p) { return [round6(p.lat), round6(p.lng)]; });
        cancelDraw();
        newDraft({ shape: 'polygon', points: pts });
    }

    /* ------------------------------------------------------------- editor */
    function newDraft(geometry) {
        var g = Object.assign({
            id: 'g' + Date.now().toString(36),
            name: 'Geofence ' + (fences.length + 1),
            enabled: true,
            inside_actions: [], outside_actions: []
        }, geometry);
        g._new = true;
        openEditor(g, true);
    }
    function selectFence(id) {
        if (draft && draft.id === id) return;
        if (!confirmDiscard()) return;
        var f = fences.filter(function (x) { return x.id === id; })[0];
        if (f) openEditor(clone(f), false);
    }
    function confirmDiscard() {
        return !(draft && draftDirty) || window.confirm('Discard your unsaved changes?');
    }
    function openEditor(g, isNew) {
        draft = g; draftDirty = !!isNew;
        $('gf-editor').style.display = '';
        $('gf-editor-title').textContent = isNew ? 'New geofence' : 'Edit geofence';
        $('gf-delete').style.display = isNew ? 'none' : '';
        fillEditor();
        renderMap(); renderList();
        $('gf-editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    function closeEditor() {
        draft = null; draftDirty = false;
        $('gf-editor').style.display = 'none';
        clearHandles();
        renderMap(); renderList();
    }
    function fillCircleFields() {
        $('f-lat').value = draft.lat; $('f-lon').value = draft.lon; $('f-radius').value = draft.radius;
    }
    function fillEditor() {
        if (!draft) return;
        $('f-name').value = draft.name;
        $('f-enabled').checked = !!draft.enabled;
        document.querySelectorAll('#gf-editor [data-shape]').forEach(function (el) {
            el.style.display = el.getAttribute('data-shape') === draft.shape ? '' : 'none';
        });
        if (draft.shape === 'circle') fillCircleFields();
        else $('f-poly-info').textContent = draft.points.length + ' points. Drag a handle to move it, right-click a handle to remove it. To add points, delete and redraw.';
        renderActions('inside'); renderActions('outside');
    }

    function valueControl(a) {
        if (a.type === 'boolean') {
            return '<select class="form-select" data-f="value">'
                + '<option value="true"' + (a.value === 'true' ? ' selected' : '') + '>true</option>'
                + '<option value="false"' + (a.value === 'false' ? ' selected' : '') + '>false</option></select>';
        }
        var ph = { integer: '10', float: '1.5', string: 'text', json: '{"key": "value"}' }[a.type];
        return '<input type="text" class="form-input gf-mono" data-f="value" placeholder="' + esc(ph) + '" value="' + esc(a.value) + '">';
    }
    function renderActions(kind) {
        var box = $('actions-' + kind).querySelector('.gf-action-list');
        var list = draft[kind + '_actions'];
        if (!list.length) {
            box.innerHTML = '<div class="gf-empty">No actions.</div>';
            return;
        }
        box.innerHTML = list.map(function (a, i) {
            var head = '<div class="gf-action" data-kind="' + kind + '" data-idx="' + i + '">'
                + '<select class="form-select" data-f="method" aria-label="Method">'
                + METHODS.map(function (m) { return '<option value="' + m[0] + '"' + (a.method === m[0] ? ' selected' : '') + '>' + m[1] + '</option>'; }).join('') + '</select>';
            var tail = '<div class="row"><span class="result"></span>'
                + '<button type="button" class="btn btn-secondary btn-sm" data-do="test"><i class="fas fa-play"></i> Test</button>'
                + '<button type="button" class="btn btn-danger btn-sm" data-do="remove"><i class="fas fa-trash"></i></button></div></div>';
            if (a.method === 'ALERT' || a.method === 'LOG') {
                return head
                    + '<input type="text" class="form-input" data-f="value" maxlength="200" aria-label="Message" value="' + esc(a.value) + '"'
                    + ' placeholder="Message (blank = geofence name and state). {geofence} and {state} are filled in.">'
                    + tail;
            }
            return head
                + '<input type="text" class="form-input gf-mono" data-f="path" aria-label="NCOS path" placeholder="config/wlan/radio/0/enabled" value="' + esc(a.path) + '">'
                + '<select class="form-select" data-f="type" aria-label="Data type">'
                + ACTION_TYPES.map(function (t) { return '<option' + (a.type === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select>'
                + valueControl(a)
                + tail;
        }).join('');
    }

    function onEditorInput(e) {
        if (!draft) return;
        var t = e.target;
        draftDirty = true;
        switch (t.id) {
            case 'f-name':
                draft.name = t.value;
                if (layers[draft.id]) layers[draft.id].setTooltipContent(esc(t.value));
                return;
            case 'f-enabled':
                draft.enabled = t.checked; restyle(); return;
            case 'f-lat': case 'f-lon': case 'f-radius':
                var lat = parseFloat($('f-lat').value), lon = parseFloat($('f-lon').value), r = parseFloat($('f-radius').value);
                if (isFinite(lat) && isFinite(lon) && isFinite(r) && r > 0 && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
                    draft.lat = lat; draft.lon = lon; draft.radius = r;
                    layers[draft.id].setLatLng([lat, lon]).setRadius(r);
                    renderHandles();
                }
                return;
        }
        var row = t.closest('.gf-action');
        if (!row) return;
        var a = draft[row.getAttribute('data-kind') + '_actions'][+row.getAttribute('data-idx')];
        var field = t.getAttribute('data-f');
        if (!a || !field) return;
        var wasMessage = a.method === 'ALERT' || a.method === 'LOG';
        a[field] = t.value;
        if (field === 'method') {
            var isMessage = a.method === 'ALERT' || a.method === 'LOG';
            if (isMessage !== wasMessage) {      // switching row layout: reset the value
                a.value = isMessage ? '' : 'true'; a.type = 'boolean'; a.path = isMessage ? '' : a.path;
            }
            renderActions(row.getAttribute('data-kind'));
        }
        if (field === 'type') {
            if (a.type === 'boolean' && a.value !== 'true' && a.value !== 'false') a.value = 'true';
            renderActions(row.getAttribute('data-kind'));
        }
    }

    function onEditorClick(e) {
        var btn = e.target.closest('button');
        if (!btn || !draft) return;
        if (btn.hasAttribute('data-add')) {
            var kind = btn.getAttribute('data-add');
            draft[kind + '_actions'].push({ method: 'PUT', path: '', type: 'boolean', value: 'true' });
            draftDirty = true;
            renderActions(kind);
            var inputs = $('actions-' + kind).querySelectorAll('[data-f="path"]');
            inputs[inputs.length - 1].focus();
            return;
        }
        var row = btn.closest('.gf-action');
        if (!row) return;
        var k = row.getAttribute('data-kind'), idx = +row.getAttribute('data-idx');
        var list = draft[k + '_actions'];
        if (btn.getAttribute('data-do') === 'remove') {
            list.splice(idx, 1); draftDirty = true; renderActions(k);
        } else if (btn.getAttribute('data-do') === 'test') {
            testAction(row, list[idx], k);
        }
    }

    async function testAction(row, action, kind) {
        var out = row.querySelector('.result');
        var text = (action.method === 'ALERT' || action.method === 'LOG')
            ? action.method + ': ' + (action.value || '(default message)')
            : action.method + ' ' + action.path + ' = ' + action.value;
        if (!window.confirm('Run this on the router now?\n\n' + text)) return;
        out.className = 'result'; out.textContent = 'Running...';
        try {
            var res = await postJson('api/test_action', { action: action, context: { geofence: draft.name, state: kind } });
            out.className = 'result ' + (res.ok ? 'good' : 'bad');
            out.textContent = res.ok ? 'ok' : res.message;
        } catch (err) {
            out.className = 'result bad'; out.textContent = err.message;
        }
    }

    async function onSave() {
        if (!draft) return;
        if (!draft.name.trim()) { toast('Give the geofence a name', 'warning'); return; }
        var g = clone(draft); delete g._new;
        var list = clone(fences);
        var at = list.findIndex(function (x) { return x.id === g.id; });
        if (at >= 0) list[at] = g; else list.push(g);
        $('gf-save').disabled = true;
        try {
            await saveList(list);
            toast('Saved', 'success');
            draftDirty = false;
            closeEditor();
        } catch (err) {
            toast(err.message, 'error');
        }
        $('gf-save').disabled = false;
    }

    async function onDelete() {
        if (!draft || draft._new) return;
        if (!window.confirm('Delete "' + draft.name + '"?')) return;
        try {
            await saveList(fences.filter(function (x) { return x.id !== draft.id; }));
            draftDirty = false;
            closeEditor();
            toast('Deleted', 'success');
        } catch (err) { toast(err.message, 'error'); }
    }

    /* --------------------------------------------------------------- list */
    function renderList() {
        var list = displayList();
        $('gf-list').innerHTML = list.map(function (f) {
            var sel = draft && draft.id === f.id;
            return '<li class="gf-item' + (sel ? ' selected' : '') + '" data-id="' + esc(f.id) + '">'
                + '<label class="toggle-switch" title="Enable or disable"><input type="checkbox" data-toggle="' + esc(f.id) + '"' + (f.enabled ? ' checked' : '') + (f._new ? ' disabled' : '') + '>'
                + '<span class="toggle-slider"></span></label>'
                + '<span class="gf-name"><strong>' + esc(f.name) + '</strong><small>' + esc(shapeInfo(f)) + '</small></span>'
                + '<span class="gf-badge" data-badge="' + esc(f.id) + '"></span></li>';
        }).join('');
        $('gf-empty').style.display = list.length ? 'none' : '';
        $('gf-example-note').style.display = (!savedOnRouter && list.length) ? '' : 'none';
        updateBadges();
    }
    function updateBadges() {
        document.querySelectorAll('[data-badge]').forEach(function (el) {
            var id = el.getAttribute('data-badge');
            var isNew = draft && draft._new && draft.id === id;
            var st = isNew ? null : (states[id] || 'unknown');
            el.textContent = isNew ? 'Unsaved' : STATE_TEXT[st];
            el.className = 'gf-badge' + (st ? ' ' + st : '');
        });
    }

    async function onListChange(e) {
        var id = e.target.getAttribute('data-toggle');
        if (!id) return;
        var checked = e.target.checked;
        var list = clone(fences);
        list.forEach(function (f) { if (f.id === id) f.enabled = checked; });
        if (draft && draft.id === id) { draft.enabled = checked; $('f-enabled').checked = checked; }
        try {
            await saveList(list);
            toast((checked ? 'Enabled' : 'Disabled'), 'success');
        } catch (err) {
            e.target.checked = !checked;
            toast(err.message, 'error');
        }
        renderList(); renderMap();
    }
    function onListClick(e) {
        if (e.target.closest('.toggle-switch')) return;
        var li = e.target.closest('.gf-item');
        if (li) selectFence(li.getAttribute('data-id'));
    }

    /* ------------------------------------------------------------- status */
    async function poll() {
        try {
            var res = await fetch('api/status', { cache: 'no-store' });
            var data = await res.json();
            var changed = JSON.stringify(states) !== JSON.stringify(data.states);
            states = data.states || {};
            gps = data.gps;
            showGps();
            if (changed) { updateBadges(); restyle(); }
            var ev = JSON.stringify(data.events);
            if (ev !== lastEvents) { lastEvents = ev; showEvents(data.events); }
        } catch (err) {
            $('gf-gps').innerHTML = '<span class="dot"></span>Router not reachable, retrying...';
        }
    }
    function showGps() {
        var el = $('gf-gps');
        if (gps) {
            el.innerHTML = '<span class="dot ok"></span>Router GPS: ' + gps.lat.toFixed(5) + ', ' + gps.lon.toFixed(5);
            var ll = [gps.lat, gps.lon];
            if (!routerMarker) {
                routerMarker = L.circleMarker(ll, { radius: 7, color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1 })
                    .bindTooltip('Router').addTo(map);
                if (!Object.keys(layers).length) map.setView(ll, 15);
            } else routerMarker.setLatLng(ll);
        } else {
            el.innerHTML = '<span class="dot"></span>No GPS fix';
        }
    }
    function showEvents(events) {
        $('gf-events').innerHTML = events.length
            ? events.map(function (ev) {
                return '<li class="' + (ev.ok ? '' : 'bad') + '"><time>' + esc(ev.time) + '</time>'
                    + (ev.fence ? '<strong>' + esc(ev.fence) + '</strong>: ' : '') + esc(ev.text) + '</li>';
            }).join('')
            : '<li>Nothing has happened yet. Entering or leaving an enabled geofence shows up here.</li>';
    }

    /* --------------------------------------------------------------- init */
    async function init() {
        initMap();
        $('draw-circle').addEventListener('click', function () { startDraw('circle'); });
        $('draw-polygon').addEventListener('click', function () { startDraw('polygon'); });
        $('draw-cancel').addEventListener('click', cancelDraw);
        $('locate').addEventListener('click', function () {
            if (gps) map.setView([gps.lat, gps.lon], Math.max(map.getZoom(), 15));
            else toast('The router has no GPS fix yet', 'warning');
        });
        $('use-gps').addEventListener('click', function () {
            if (!draft || !gps) { toast('The router has no GPS fix yet', 'warning'); return; }
            draft.lat = round6(gps.lat); draft.lon = round6(gps.lon); draftDirty = true;
            fillCircleFields(); renderMap();
        });
        var ed = $('gf-editor');
        ed.addEventListener('input', onEditorInput);
        ed.addEventListener('change', onEditorInput);
        ed.addEventListener('click', onEditorClick);
        $('gf-save').addEventListener('click', onSave);
        $('gf-cancel').addEventListener('click', function () { draftDirty = false; closeEditor(); });
        $('gf-delete').addEventListener('click', onDelete);
        $('gf-list').addEventListener('change', onListChange);
        $('gf-list').addEventListener('click', onListClick);

        try {
            var res = await fetch('api/geofences', { cache: 'no-store' });
            var data = await res.json();
            fences = data.geofences; savedOnRouter = data.saved;
        } catch (err) { toast('Could not load geofences: ' + err.message, 'error'); }
        await poll();
        renderList(); renderMap();
        if (firstFit && fitAll()) firstFit = false;
        setInterval(poll, 2000);
    }

    document.addEventListener('DOMContentLoaded', init);
})();
