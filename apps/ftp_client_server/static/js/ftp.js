// FTP Server web UI
(function () {
    'use strict';

    var $ = function (id) { return document.getElementById(id); };
    var FTP = window.FTP = { client: { connected: false, cwd: '' } };
    var selectedStorage = 'auto';   // what the Storage dropdown should show
    var optionSig = '';             // detects USB list changes
    var lastUsb = [];

    function toast(msg, type) {
        if (window.webAppTemplate && window.webAppTemplate.showToast) {
            window.webAppTemplate.showToast(msg, type || 'info', 4000);
        }
    }

    function fmtBytes(n) {
        if (n === null || n === undefined) { return '-'; }
        var units = ['B', 'KB', 'MB', 'GB', 'TB'];
        var i = 0;
        while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
        return (i === 0 ? n : n.toFixed(1)) + ' ' + units[i];
    }

    function fmtAgo(s) {
        if (s < 5) { return 'just now'; }
        if (s < 60) { return s + 's ago'; }
        if (s < 3600) { return Math.floor(s / 60) + 'm ago'; }
        if (s < 86400) { return Math.floor(s / 3600) + 'h ago'; }
        return Math.floor(s / 86400) + 'd ago';
    }

    function api(path, body) {
        var opts = { cache: 'no-store' };
        if (body !== undefined) {
            opts.method = 'POST';
            opts.headers = { 'Content-Type': 'application/json' };
            opts.body = JSON.stringify(body);
        }
        return fetch(path, opts).then(function (r) {
            return r.json().then(function (data) {
                if (!r.ok) { throw new Error(data.error || 'Request failed'); }
                return data;
            });
        });
    }

    function cell(tr, text, cls) {
        var td = document.createElement('td');
        td.textContent = text;
        if (cls) { td.className = cls; }
        tr.appendChild(td);
        return td;
    }

    // ---- storage dropdown ----

    function usbLabel(u) {
        return 'USB: ' + u.label + ' (' + fmtBytes(u.free) + ' free)' + (u.readonly ? ' - read-only' : '');
    }

    function buildStorageOptions(usb) {
        var sel = $('storage');
        var sig = JSON.stringify(usb.map(function (u) { return u.path; })) + '|' + selectedStorage;
        if (sig === optionSig) { return; }
        optionSig = sig;
        sel.innerHTML = '';
        function add(value, text) {
            var o = document.createElement('option');
            o.value = value;
            o.textContent = text;
            sel.appendChild(o);
        }
        add('auto', 'Automatic (USB if connected, otherwise internal)');
        usb.forEach(function (u) { add(u.path, usbLabel(u)); });
        add('internal', 'Internal storage (lost on app update)');
        var known = Array.prototype.some.call(sel.options, function (o) { return o.value === selectedStorage; });
        if (!known) { add(selectedStorage, selectedStorage + ' (not connected)'); }
        sel.value = selectedStorage;
        $('storage-note').textContent = usb.length ? '' : 'No USB storage detected.';
    }

    // ---- status ----

    function renderStatus(st) {
        var state = $('st-state');
        if (st.running) {
            state.textContent = 'Running';
            state.className = 'ftp-state ok';
        } else if (!st.desired) {
            state.textContent = 'Stopped';
            state.className = 'ftp-state wait';
        } else {
            state.textContent = st.error ? 'Not running' : 'Starting...';
            state.className = 'ftp-state ' + (st.error ? 'bad' : 'wait');
        }
        var tog = $('server-toggle');
        tog.dataset.action = st.desired ? 'stop' : 'start';
        tog.querySelector('span').textContent = st.desired ? 'Stop' : 'Start';
        tog.className = 'btn ' + (st.desired ? 'btn-secondary' : 'btn-success');
        $('st-address').textContent = 'ftp://' + location.hostname + ':' + st.port;
        $('st-storage').textContent = st.storage_label || '-';
        var errEl = $('st-error');
        errEl.textContent = st.error || '';
        errEl.style.display = st.error ? '' : 'none';

        var bar = $('st-bar');
        if (st.storage_total) {
            var used = st.storage_total - st.storage_free;
            $('st-space').textContent = fmtBytes(st.storage_free) + ' free of ' + fmtBytes(st.storage_total);
            $('st-bar-fill').style.width = Math.min(100, Math.max(0, used / st.storage_total * 100)) + '%';
            bar.style.display = '';
        } else {
            $('st-space').textContent = '-';
            bar.style.display = 'none';
        }

        var t = st.tftp;
        $('st-tftp').textContent = !t.enabled ? 'Off' :
            t.running ? 'Running on UDP port ' + t.port + (t.write ? ' (uploads allowed)' : ' (read-only)') +
                (t.transfers ? ', ' + t.transfers + ' active' : '') :
            (t.error || 'Starting...');

        var logins = [];
        if (st.user_count) { logins.push(st.user_count + (st.user_count === 1 ? ' user' : ' users')); }
        if (st.anonymous) { logins.push('anonymous (read-only)'); }
        $('st-logins').textContent = logins.length ? logins.join(', ') : 'None. Add a user to allow logins.';

        var clients = st.sessions.map(function (s) { return s.user + ' from ' + s.ip; });
        $('st-clients').textContent = clients.length ? clients.join('; ') : 'No clients';

        lastUsb = st.usb;
        buildStorageOptions(st.usb);
        renderUsb(st.usb);
        renderEvents(st.events);
    }

    function renderUsb(usb) {
        var body = $('usb-body');
        body.innerHTML = '';
        usb.forEach(function (u) {
            var tr = document.createElement('tr');
            cell(tr, u.path);
            cell(tr, (u.fstype || '?') + (u.readonly ? ' (read-only)' : ''));
            cell(tr, fmtBytes(u.free) + ' of ' + fmtBytes(u.total));
            body.appendChild(tr);
        });
        $('usb-table').style.display = usb.length ? '' : 'none';
        $('usb-empty').style.display = usb.length ? 'none' : '';
    }

    function renderEvents(events) {
        var ul = $('events');
        ul.innerHTML = '';
        events.forEach(function (e) {
            var li = document.createElement('li');
            var ago = document.createElement('span');
            ago.className = 'ago';
            ago.textContent = fmtAgo(e.ago);
            var text = document.createElement('span');
            text.textContent = e.text;
            if (e.kind === 'warn') { text.className = 'warn'; }
            li.appendChild(ago);
            li.appendChild(text);
            ul.appendChild(li);
        });
        $('events-empty').style.display = events.length ? 'none' : '';
    }

    function pollStatus() {
        api('api/status').then(renderStatus).catch(function () {
            var state = $('st-state');
            state.textContent = 'Reconnecting...';
            state.className = 'ftp-state wait';
        });
    }

    // ---- settings and users ----

    function renderUsers(users) {
        var body = $('users-body');
        body.innerHTML = '';
        users.forEach(function (u) {
            var tr = document.createElement('tr');
            cell(tr, u.username);
            cell(tr, (u.perm === 'rw' ? 'Read and write' : 'Read only') + (u.managed_in_ncm ? ' (set in NCM)' : ''));
            var td = cell(tr, '', 'actions');
            var edit = document.createElement('button');
            edit.type = 'button';
            edit.className = 'btn btn-secondary btn-sm';
            edit.dataset.action = 'edit';
            edit.dataset.user = u.username;
            edit.dataset.perm = u.perm;
            edit.textContent = 'Edit';
            var del = document.createElement('button');
            del.type = 'button';
            del.className = 'btn btn-danger btn-sm';
            del.dataset.action = 'delete';
            del.dataset.user = u.username;
            del.textContent = 'Delete';
            td.appendChild(edit);
            td.appendChild(document.createTextNode(' '));
            td.appendChild(del);
            body.appendChild(tr);
        });
        $('users-empty').style.display = users.length ? 'none' : '';
        $('users-body').parentNode.style.display = users.length ? '' : 'none';
    }

    function loadSettings(retries) {
        api('api/settings').then(function (s) {
            $('port').value = s.port;
            $('port').placeholder = s.default_port;
            $('passive').value = s.passive;
            $('anonymous').checked = s.anonymous;
            $('autostart').checked = s.autostart;
            $('min_free_mb').value = s.min_free_mb;
            $('web_user').value = s.web_user;
            $('web_password').value = '';
            $('web_password').placeholder = s.web_password_set ? '(unchanged)' : '';
            $('tftp').checked = s.tftp;
            $('tftp_port').value = s.tftp_port;
            $('tftp_port').placeholder = s.default_tftp_port;
            $('tftp_write').checked = s.tftp_write;
            selectedStorage = s.storage;
            optionSig = '';
            buildStorageOptions(lastUsb);
            renderUsers(s.users);
        }).catch(function () {
            // The app may be restarting; try again shortly
            if (retries > 0) { setTimeout(function () { loadSettings(retries - 1); }, 2000); }
        });
    }

    function afterWrite(message) {
        toast(message, 'success');
        // Give the change a moment to apply
        setTimeout(function () { loadSettings(15); pollStatus(); }, 3000);
    }

    // ---- files ----

    var currentDir = '';

    function showFilesError(msg) {
        var el = $('files-error');
        el.textContent = msg || '';
        el.style.display = msg ? '' : 'none';
    }

    function renderCrumbs(path) {
        var box = $('crumbs');
        box.innerHTML = '';
        var parts = path ? path.split('/') : [];
        function link(label, target) {
            var a = document.createElement('button');
            a.type = 'button';
            a.className = 'ftp-link';
            a.dataset.dir = target;
            a.textContent = label;
            return a;
        }
        box.appendChild(link('Storage root', ''));
        var acc = '';
        parts.forEach(function (p) {
            acc = acc ? acc + '/' + p : p;
            box.appendChild(document.createTextNode(' / '));
            box.appendChild(link(p, acc));
        });
    }

    function loadFiles(dir) {
        api('api/files?path=' + encodeURIComponent(dir)).then(function (d) {
            currentDir = d.path;
            showFilesError('');
            renderCrumbs(d.path);
            var body = $('files-body');
            body.innerHTML = '';
            d.entries.forEach(function (e) {
                var rel = d.path ? d.path + '/' + e.name : e.name;
                var tr = document.createElement('tr');
                var td = document.createElement('td');
                if (e.dir) {
                    var b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'ftp-link';
                    b.dataset.dir = rel;
                    b.innerHTML = '<i class="fas fa-folder"></i> ';
                    b.appendChild(document.createTextNode(e.name));
                    td.appendChild(b);
                } else {
                    var ic = document.createElement('i');
                    ic.className = 'fas fa-file';
                    td.appendChild(ic);
                    td.appendChild(document.createTextNode(' ' + e.name));
                }
                tr.appendChild(td);
                cell(tr, e.dir ? '' : fmtBytes(e.size));
                cell(tr, fmtAgo(e.ago));
                var act = cell(tr, '', 'actions');
                function actBtn(label, act_, cls) {
                    var b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'btn btn-sm ' + cls;
                    b.dataset.act = act_;
                    b.dataset.rel = rel;
                    b.dataset.name = e.name;
                    b.textContent = label;
                    act.appendChild(b);
                    act.appendChild(document.createTextNode(' '));
                }
                if (!e.dir) {
                    var a = document.createElement('a');
                    a.className = 'btn btn-secondary btn-sm';
                    a.href = 'download?path=' + encodeURIComponent(rel);
                    a.innerHTML = '<i class="fas fa-download"></i> Download';
                    act.appendChild(a);
                    act.appendChild(document.createTextNode(' '));
                    if (FTP.client.connected) { actBtn('Send', 'send', 'btn-secondary'); }
                }
                actBtn('Rename', 'rename', 'btn-secondary');
                actBtn('Delete', 'delete', 'btn-danger');
                body.appendChild(tr);
            });
            $('files-empty').style.display = d.entries.length ? 'none' : '';
        }).catch(function (err) {
            $('files-body').innerHTML = '';
            $('files-empty').style.display = 'none';
            showFilesError(err.message);
        });
    }

    function uploadFiles(files) {
        var list = Array.prototype.slice.call(files);
        var bar = $('upload-progress');
        var status = $('upload-status');
        function next() {
            var f = list.shift();
            if (!f) {
                bar.style.display = 'none';
                status.textContent = '';
                loadFiles(currentDir);
                return;
            }
            status.textContent = 'Uploading ' + f.name + '...';
            bar.value = 0;
            bar.style.display = '';
            var xhr = new XMLHttpRequest();
            xhr.open('POST', 'api/upload?path=' + encodeURIComponent(currentDir) +
                     '&name=' + encodeURIComponent(f.name));
            xhr.setRequestHeader('X-Upload', '1');
            xhr.setRequestHeader('Content-Type', 'application/octet-stream');
            xhr.upload.onprogress = function (e) {
                if (e.lengthComputable) { bar.value = e.loaded / e.total * 100; }
            };
            xhr.onload = function () {
                if (xhr.status === 200) {
                    toast('Uploaded ' + f.name, 'success');
                } else {
                    var msg = 'Upload failed';
                    try { msg = JSON.parse(xhr.responseText).error || msg; } catch (x) { /* keep default */ }
                    toast(f.name + ': ' + msg, 'error');
                }
                next();
            };
            xhr.onerror = function () { toast(f.name + ': upload failed', 'error'); next(); };
            xhr.send(f);
        }
        next();
    }

    function initFiles() {
        $('upload-btn').addEventListener('click', function () { $('upload-input').click(); });
        $('upload-input').addEventListener('change', function () {
            if (this.files.length) { uploadFiles(this.files); }
            this.value = '';
        });
        $('files-card').addEventListener('click', function (e) {
            var b = e.target.closest('button[data-dir]');
            if (b) { loadFiles(b.dataset.dir); return; }
            var a = e.target.closest('button[data-act]');
            if (!a) { return; }
            var rel = a.dataset.rel;
            var done = function () { loadFiles(currentDir); };
            var fail = function (err) { toast(err.message, 'error'); };
            if (a.dataset.act === 'delete') {
                if (window.confirm('Delete "' + a.dataset.name + '"? This cannot be undone.')) {
                    api('api/files/delete', { path: rel }).then(done).catch(fail);
                }
            } else if (a.dataset.act === 'rename') {
                var nn = window.prompt('New name for "' + a.dataset.name + '"', a.dataset.name);
                if (nn && nn !== a.dataset.name) {
                    api('api/files/rename', { path: rel, new_name: nn }).then(done).catch(fail);
                }
            } else if (a.dataset.act === 'send') {
                api('api/client/upload', { local: rel, remote_dir: FTP.client.cwd })
                    .then(function () { toast('Sending ' + a.dataset.name + '. See Transfers on the FTP Client page.', 'success'); })
                    .catch(fail);
            }
        });
        $('newfolder-btn').addEventListener('click', function () {
            var nm = window.prompt('New folder name');
            if (nm) {
                api('api/files/mkdir', { path: currentDir, name: nm })
                    .then(function () { loadFiles(currentDir); })
                    .catch(function (err) { toast(err.message, 'error'); });
            }
        });
        // Reload the listing whenever the Files page is opened
        document.querySelector('.nav-item[data-element="files"]').addEventListener('click', function () {
            loadFiles(currentDir);
        });
        loadFiles('');
    }

    FTP.$ = $;
    FTP.api = api;
    FTP.toast = toast;
    FTP.fmtBytes = fmtBytes;
    FTP.fmtAgo = fmtAgo;
    FTP.cell = cell;
    FTP.getDir = function () { return currentDir; };
    FTP.reloadFiles = function () { loadFiles(currentDir); };

    function init() {
        $('storage').addEventListener('change', function () { selectedStorage = this.value; });

        $('settings-form').addEventListener('submit', function (e) {
            e.preventDefault();
            api('api/settings', {
                storage: $('storage').value,
                port: $('port').value,
                passive: $('passive').value,
                anonymous: $('anonymous').checked,
                autostart: $('autostart').checked,
                min_free_mb: $('min_free_mb').value,
                web_user: $('web_user').value,
                web_password: $('web_password').value,
                tftp: $('tftp').checked,
                tftp_port: $('tftp_port').value,
                tftp_write: $('tftp_write').checked
            }).then(function () { afterWrite('Settings saved.'); })
              .catch(function (err) { toast(err.message, 'error'); });
        });

        $('user-form').addEventListener('submit', function (e) {
            e.preventDefault();
            api('api/users', {
                username: $('u-name').value,
                password: $('u-pass').value,
                perm: $('u-perm').value
            }).then(function () {
                $('u-name').value = '';
                $('u-pass').value = '';
                afterWrite('User saved.');
            }).catch(function (err) { toast(err.message, 'error'); });
        });

        $('users-body').addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-action]');
            if (!btn) { return; }
            var user = btn.dataset.user;
            if (btn.dataset.action === 'edit') {
                $('u-name').value = user;
                $('u-pass').value = '';
                $('u-perm').value = btn.dataset.perm;
                $('u-pass').focus();
            } else if (window.confirm('Delete user "' + user + '"?')) {
                api('api/users/delete', { username: user })
                    .then(function () { afterWrite('User deleted.'); })
                    .catch(function (err) { toast(err.message, 'error'); });
            }
        });

        $('server-toggle').addEventListener('click', function () {
            api('api/server', { action: this.dataset.action })
                .then(function () { setTimeout(pollStatus, 1200); })
                .catch(function (err) { toast(err.message, 'error'); });
        });
        initFiles();
        if (window.FTP.initClient) { window.FTP.initClient(); }
        loadSettings(5);
        pollStatus();
        setInterval(pollStatus, 3000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
