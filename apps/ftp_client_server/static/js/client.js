// FTP Client page: connect to another FTP/FTPS server, browse it, copy files.
(function () {
    'use strict';

    var FTP = window.FTP;
    var $ = FTP.$;
    var api = FTP.api;
    var toast = FTP.toast;
    var fmtBytes = FTP.fmtBytes;
    var fmtAgo = FTP.fmtAgo;
    var cell = FTP.cell;

    var profiles = [];
    var remoteDir = '';
    var localDir = '';
    var seenJobs = null;  // job id -> last known state

    function showErr(id, msg) {
        var el = $(id);
        el.textContent = msg || '';
        el.style.display = msg ? '' : 'none';
    }

    function joinPath(base, name) {
        return base === '/' ? '/' + name : base + '/' + name;
    }

    function btn(label, cls, data) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm ' + cls;
        b.textContent = label;
        Object.keys(data).forEach(function (k) { b.dataset[k] = data[k]; });
        return b;
    }

    // ---- connection state ----

    function renderState(st) {
        var was = FTP.client.connected;
        FTP.client.connected = st.connected;
        profiles = st.profiles;

        var state = $('c-state');
        state.textContent = st.connected ? 'Connected to ' + st.server + (st.tls ? ' (FTPS)' : '') : 'Not connected';
        state.className = 'ftp-state ' + (st.connected ? 'ok' : 'wait');
        $('c-connect').style.display = st.connected ? 'none' : '';
        $('c-disconnect').style.display = st.connected ? '' : 'none';
        $('split').style.display = st.connected ? '' : 'none';

        var sel = $('c-saved');
        var current = sel.value;
        sel.innerHTML = '';
        var none = document.createElement('option');
        none.value = '';
        none.textContent = profiles.length ? '(choose a saved server)' : '(none saved yet)';
        sel.appendChild(none);
        profiles.forEach(function (p) {
            var o = document.createElement('option');
            o.value = p.name;
            o.textContent = p.name + ' (' + p.host + ')';
            sel.appendChild(o);
        });
        sel.value = profiles.some(function (p) { return p.name === current; }) ? current : '';
        $('c-forget').style.display = sel.value ? '' : 'none';

        if (st.connected && !was) { loadRemote(''); loadLocal(''); }
        if (was !== st.connected) { FTP.reloadFiles(); }
    }

    function loadState() {
        return api('api/client/state').then(renderState).catch(function () { /* app may be restarting */ });
    }

    function fillFromProfile(name) {
        var p = profiles.filter(function (x) { return x.name === name; })[0];
        $('c-forget').style.display = p ? '' : 'none';
        if (!p) { return; }
        $('c-name').value = p.name;
        $('c-host').value = p.host;
        $('c-port').value = p.port;
        $('c-user').value = p.user;
        $('c-pass').value = '';
        $('c-pass').placeholder = p.has_password ? '(saved)' : '';
        $('c-tls').checked = p.tls;
        $('c-verify').checked = p.verify;
        $('c-passive').checked = p.passive;
    }

    function formBody() {
        return {
            name: $('c-name').value.trim(),
            host: $('c-host').value.trim(),
            port: $('c-port').value,
            user: $('c-user').value,
            password: $('c-pass').value,
            tls: $('c-tls').checked,
            verify: $('c-verify').checked,
            passive: $('c-passive').checked
        };
    }

    // ---- remote browser ----

    function renderCrumbs(path) {
        var box = $('r-crumbs');
        box.innerHTML = '';
        function link(label, target) {
            var a = document.createElement('button');
            a.type = 'button';
            a.className = 'ftp-link';
            a.dataset.rdir = target;
            a.textContent = label;
            return a;
        }
        box.appendChild(link('/', '/'));
        var acc = '';
        path.split('/').filter(Boolean).forEach(function (p) {
            acc += '/' + p;
            box.appendChild(document.createTextNode(' '));
            box.appendChild(link(p, acc));
            box.appendChild(document.createTextNode(' /'));
        });
    }

    function updateDest() {
        $('r-dest').textContent = 'Downloads are saved to the open Router files folder: Storage root' +
            (localDir ? '/' + localDir : '') + '.';
    }

    // ---- router (local) files ----

    function renderLocalCrumbs(path) {
        var box = $('l-crumbs');
        box.innerHTML = '';
        function link(label, target) {
            var a = document.createElement('button');
            a.type = 'button';
            a.className = 'ftp-link';
            a.dataset.ldir = target;
            a.textContent = label;
            return a;
        }
        box.appendChild(link('Storage root', ''));
        var acc = '';
        path.split('/').filter(Boolean).forEach(function (p) {
            acc = acc ? acc + '/' + p : p;
            box.appendChild(document.createTextNode(' / '));
            box.appendChild(link(p, acc));
        });
    }

    function loadLocal(dir) {
        api('api/files?path=' + encodeURIComponent(dir)).then(function (d) {
            localDir = d.path;
            showErr('l-error', '');
            renderLocalCrumbs(d.path);
            updateDest();
            var body = $('l-body');
            body.innerHTML = '';
            d.entries.forEach(function (e) {
                var rel = d.path ? d.path + '/' + e.name : e.name;
                var tr = document.createElement('tr');
                var td = document.createElement('td');
                if (e.dir) {
                    var b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'ftp-link';
                    b.dataset.ldir = rel;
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
                var act = cell(tr, '', 'actions');
                if (!e.dir) {
                    var up = btn('Upload', 'btn-primary', { lupload: rel, name: e.name });
                    up.innerHTML = '<i class="fas fa-upload"></i> Upload';
                    act.appendChild(up);
                }
                body.appendChild(tr);
            });
            $('l-empty').style.display = d.entries.length ? 'none' : '';
        }).catch(function (err) {
            $('l-body').innerHTML = '';
            $('l-empty').style.display = 'none';
            showErr('l-error', err.message);
        });
    }

    function loadRemote(path) {
        api('api/client/list?path=' + encodeURIComponent(path)).then(function (d) {
            remoteDir = d.path;
            FTP.client.cwd = d.path;
            showErr('r-error', '');
            renderCrumbs(d.path);
            updateDest();
            var body = $('r-body');
            body.innerHTML = '';
            d.entries.forEach(function (e) {
                var tr = document.createElement('tr');
                var td = document.createElement('td');
                if (e.dir) {
                    var b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'ftp-link';
                    b.dataset.rdir = joinPath(d.path, e.name);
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
                cell(tr, e.mtime ? fmtAgo(Math.max(0, Math.floor(Date.now() / 1000) - e.mtime)) : '');
                var act = cell(tr, '', 'actions');
                if (!e.dir) {
                    act.appendChild(btn('Download', 'btn-secondary', { ract: 'download', name: e.name }));
                    act.appendChild(document.createTextNode(' '));
                }
                act.appendChild(btn('Delete', 'btn-danger', { ract: 'delete', name: e.name, dir: e.dir ? '1' : '' }));
                body.appendChild(tr);
            });
            $('r-empty').style.display = d.entries.length ? 'none' : '';
        }).catch(function (err) {
            $('r-body').innerHTML = '';
            $('r-empty').style.display = 'none';
            showErr('r-error', err.message);
        });
    }

    // ---- transfers ----

    function renderJobs(jobs) {
        var body = $('j-body');
        body.innerHTML = '';
        jobs.forEach(function (j) {
            var tr = document.createElement('tr');
            var name = cell(tr, (j.kind === 'upload' ? 'Send: ' : 'Get: ') + j.name);
            name.title = j.error || '';
            cell(tr, j.server);
            var pc = document.createElement('td');
            if (j.state === 'running' || j.state === 'done') {
                var pct = j.total ? Math.min(100, Math.round(j.done / j.total * 100)) : null;
                var bar = document.createElement('progress');
                bar.max = 100;
                bar.value = j.state === 'done' ? 100 : (pct === null ? 0 : pct);
                bar.style.width = '6rem';
                pc.appendChild(bar);
                pc.appendChild(document.createTextNode(' ' + (j.state === 'done' ? 'Done' :
                    (pct === null ? fmtBytes(j.done) : pct + '%')) +
                    (j.state === 'running' && j.rate ? ', ' + fmtBytes(j.rate) + '/s' : '')));
            } else if (j.state === 'error' || j.state === 'cancelled') {
                pc.textContent = j.state === 'cancelled' ? 'Cancelled' : 'Failed: ' + j.error;
            } else {
                pc.textContent = 'Waiting...';
            }
            tr.appendChild(pc);
            var act = cell(tr, '', 'actions');
            if (j.state === 'queued' || j.state === 'running') {
                act.appendChild(btn('Cancel', 'btn-secondary', { jcancel: j.id }));
            }
            body.appendChild(tr);
        });
        $('j-empty').style.display = jobs.length ? 'none' : '';
    }

    function pollJobs() {
        api('api/jobs').then(function (d) {
            renderJobs(d.jobs);
            // Refresh the listing a finished transfer changed
            var refreshRemote = false;
            var refreshLocal = false;
            var current = {};
            d.jobs.forEach(function (j) {
                current[j.id] = j.state;
                if (seenJobs !== null && j.state === 'done' && seenJobs[j.id] !== 'done') {
                    if (j.kind === 'upload') { refreshRemote = true; } else { refreshLocal = true; }
                }
            });
            seenJobs = current;
            if (refreshRemote && FTP.client.connected) { loadRemote(remoteDir); }
            if (refreshLocal && FTP.client.connected) { loadLocal(localDir); FTP.reloadFiles(); }
        }).catch(function () { /* ignore */ });
    }

    // Check transfers again shortly, so small files show up quickly
    function soonPoll() {
        pollJobs();
        setTimeout(pollJobs, 700);
        setTimeout(pollJobs, 1600);
    }

    // ---- wiring ----

    FTP.initClient = function () {
        var fail = function (err) { toast(err.message, 'error'); };

        $('c-saved').addEventListener('change', function () { fillFromProfile(this.value); });

        $('conn-form').addEventListener('submit', function (e) {
            e.preventDefault();
            showErr('c-error', '');
            $('c-connect').disabled = true;
            api('api/client/connect', formBody()).then(function () {
                $('c-pass').value = '';
                return loadState();
            }).catch(function (err) { showErr('c-error', err.message); })
              .then(function () { $('c-connect').disabled = false; });
        });

        $('c-disconnect').addEventListener('click', function () {
            api('api/client/disconnect', {}).then(loadState).catch(fail);
        });

        $('c-save').addEventListener('click', function () {
            api('api/client/profile', formBody()).then(function () {
                toast('Server saved.', 'success');
                setTimeout(loadState, 1500);
            }).catch(fail);
        });

        $('c-forget').addEventListener('click', function () {
            var name = $('c-saved').value;
            if (name && window.confirm('Delete the saved server "' + name + '"?')) {
                api('api/client/profile/delete', { name: name }).then(function () {
                    $('c-name').value = '';
                    setTimeout(loadState, 1500);
                }).catch(fail);
            }
        });

        $('local-card').addEventListener('click', function (e) {
            var nav = e.target.closest('button[data-ldir]');
            if (nav) { loadLocal(nav.dataset.ldir); return; }
            var up = e.target.closest('button[data-lupload]');
            if (!up) { return; }
            api('api/client/upload', { local: up.dataset.lupload, remote_dir: remoteDir })
                .then(function () { toast('Uploading ' + up.dataset.name + '...', 'success'); soonPoll(); })
                .catch(fail);
        });

        $('remote-card').addEventListener('click', function (e) {
            var nav = e.target.closest('button[data-rdir]');
            if (nav) { loadRemote(nav.dataset.rdir); return; }
            var a = e.target.closest('button[data-ract]');
            if (!a) { return; }
            if (a.dataset.ract === 'download') {
                api('api/client/download', { remote: joinPath(remoteDir, a.dataset.name), dir: localDir })
                    .then(function () { toast('Download started.', 'success'); soonPoll(); })
                    .catch(fail);
            } else if (window.confirm('Delete "' + a.dataset.name + '" on the server?')) {
                api('api/client/delete', { path: remoteDir, name: a.dataset.name, dir: !!a.dataset.dir })
                    .then(function () { loadRemote(remoteDir); })
                    .catch(fail);
            }
        });

        $('l-refresh').addEventListener('click', function () { loadLocal(localDir); });
        $('r-refresh').addEventListener('click', function () { loadRemote(remoteDir); });

        $('r-newfolder').addEventListener('click', function () {
            var nm = window.prompt('New folder name on the server');
            if (nm) {
                api('api/client/mkdir', { path: remoteDir, name: nm })
                    .then(function () { loadRemote(remoteDir); })
                    .catch(fail);
            }
        });

        $('j-body').addEventListener('click', function (e) {
            var c = e.target.closest('button[data-jcancel]');
            if (c) { api('api/jobs/cancel', { id: c.dataset.jcancel }).then(pollJobs).catch(fail); }
        });
        $('j-clear').addEventListener('click', function () {
            api('api/jobs/clear', {}).then(pollJobs).catch(fail);
        });

        document.querySelector('.nav-item[data-element="homepage"]').addEventListener('click', function () {
            updateDest();
            loadState();
            if (FTP.client.connected) { loadLocal(localDir); }
        });

        loadState();
        pollJobs();
        setInterval(pollJobs, 2000);
    };
})();
