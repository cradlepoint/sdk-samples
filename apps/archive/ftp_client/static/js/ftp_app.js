// ftp_client web UI: router file manager + FTP client.
// Loaded after the template's script.js, which provides nav, theme and modals.
(function () {
    'use strict';

    var $ = function (id) { return document.getElementById(id); };
    var state = {
        localPath: '',
        localEntries: [],
        localSpace: null,
        remotePath: '',
        connected: false,
        profiles: [],
        jobStates: {}
    };

    // ---------- helpers ----------

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function toast(msg, type) {
        if (window.webAppTemplate) {
            window.webAppTemplate.showToast(esc(msg), type || 'info', 5000);
        }
    }

    function fmtSize(n) {
        if (n === null || n === undefined) { return ''; }
        var units = ['B', 'KB', 'MB', 'GB', 'TB'];
        var i = 0;
        while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
        return (i === 0 ? n : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[i];
    }

    function fmtTime(sec) {
        if (!sec) { return ''; }
        var d = new Date(sec * 1000);
        return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    function encPath(p) {
        return p.split('/').map(encodeURIComponent).join('/');
    }

    function joinLocal(dir, name) { return dir ? dir + '/' + name : name; }
    function joinRemote(dir, name) { return (dir === '/' ? '' : dir) + '/' + name; }

    function api(method, url, body) {
        var opts = { method: method, headers: {}, cache: 'no-store' };
        if (body !== undefined) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        return fetch(url, opts).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (data) {
                if (!r.ok) { throw new Error(data.error || ('Request failed (' + r.status + ')')); }
                return data;
            });
        });
    }

    function showSection(name) {
        if (window.webAppTemplate) { window.webAppTemplate.showElement(name); }
    }

    // ---------- router files ----------

    function renderCrumbs(el, path, root, dataAttr) {
        var parts = path.split('/').filter(Boolean);
        var html = '<a ' + dataAttr + '="" title="Top">' + root + '</a>';
        var acc = '';
        parts.forEach(function (p, i) {
            acc = dataAttr === 'data-rpath' ? acc + '/' + p : (acc ? acc + '/' : '') + p;
            html += '<span>/</span>';
            html += (i === parts.length - 1)
                ? '<span class="current">' + esc(p) + '</span>'
                : '<a ' + dataAttr + '="' + esc(acc) + '">' + esc(p) + '</a>';
        });
        el.innerHTML = html;
    }

    function loadLocal(path) {
        if (path === undefined) { path = state.localPath; }
        return api('GET', 'api/files?path=' + encodeURIComponent(path)).then(function (d) {
            state.localPath = d.path;
            state.localEntries = d.entries;
            state.localSpace = d.space;
            state.reserve = d.reserve;
            renderLocal(d);
        }).catch(function (e) {
            if (path) { state.localPath = ''; }
            toast(e.message, 'error');
        });
    }

    function renderLocal(d) {
        renderCrumbs($('lf-crumbs'), d.path, '<i class="fas fa-hdd"></i> Router', 'data-lpath');
        $('rf-dest').textContent = '/' + d.path;
        var pct = d.space.total ? Math.round(d.space.used * 100 / d.space.total) : 0;
        $('lf-space-text').textContent = fmtSize(d.stored) + ' stored here, ' +
            fmtSize(d.space.free) + ' free of ' + fmtSize(d.space.total);
        $('lf-space-pct').textContent = pct + '% used';
        var fill = $('lf-space-fill');
        fill.style.width = pct + '%';
        fill.className = 'progress-fill' + (pct > 90 ? ' progress-danger' : pct > 75 ? ' progress-warning' : '');

        var rows = '';
        if (d.path) {
            var up = d.path.split('/').slice(0, -1).join('/');
            rows += '<tr><td class="name"><a class="fc-name dir" data-lpath="' + esc(up) +
                '"><i class="fas fa-level-up-alt"></i> ..</a></td><td></td><td></td><td></td></tr>';
        }
        d.entries.forEach(function (e) {
            var full = joinLocal(d.path, e.name);
            var isDir = e.type === 'dir';
            var nameCell = isDir
                ? '<a class="fc-name dir" data-lpath="' + esc(full) + '"><i class="fas fa-folder"></i> ' + esc(e.name) + '</a>'
                : '<a class="fc-name" href="files/' + esc(encPath(full)) + '" download><i class="fas fa-file"></i> ' + esc(e.name) + '</a>';
            var actions = '';
            if (!isDir) {
                actions += '<a class="btn btn-secondary btn-sm" href="files/' + esc(encPath(full)) + '" download title="Download"><i class="fas fa-download"></i></a>';
                actions += '<button type="button" class="btn btn-secondary btn-sm" data-act="send" data-path="' + esc(full) + '" title="Send to the connected FTP server"><i class="fas fa-share-square"></i> Send</button>';
            }
            actions += '<button type="button" class="btn btn-secondary btn-sm" data-act="rename" data-path="' + esc(full) + '" data-name="' + esc(e.name) + '" title="Rename"><i class="fas fa-pen"></i></button>';
            actions += '<button type="button" class="btn btn-danger btn-sm" data-act="delete" data-path="' + esc(full) + '" data-name="' + esc(e.name) + '" data-type="' + e.type + '" title="Delete"><i class="fas fa-trash"></i></button>';
            rows += '<tr><td class="name">' + nameCell + '</td><td class="num">' + (isDir ? '' : fmtSize(e.size)) +
                '</td><td>' + fmtTime(e.mtime) + '</td><td class="actions">' + actions + '</td></tr>';
        });
        if (!d.entries.length) {
            rows += '<tr><td colspan="4" class="fc-empty">This folder is empty. Upload files or drop them here.</td></tr>';
        }
        $('lf-body').innerHTML = rows;
    }

    function onLocalClick(ev) {
        var nav = ev.target.closest('[data-lpath]');
        if (nav) { ev.preventDefault(); loadLocal(nav.getAttribute('data-lpath')); return; }
        var btn = ev.target.closest('button[data-act]');
        if (!btn) { return; }
        var act = btn.getAttribute('data-act');
        var path = btn.getAttribute('data-path');
        var name = btn.getAttribute('data-name');
        if (act === 'delete') {
            var what = btn.getAttribute('data-type') === 'dir' ? 'folder "' + name + '" and everything in it' : '"' + name + '"';
            if (!window.confirm('Delete ' + what + '?')) { return; }
            api('DELETE', 'files/' + encPath(path)).then(function () { loadLocal(); })
                .catch(function (e) { toast(e.message, 'error'); });
        } else if (act === 'rename') {
            var nn = window.prompt('New name', name);
            if (!nn || nn === name) { return; }
            api('POST', 'api/rename', { path: path, name: nn }).then(function () { loadLocal(); })
                .catch(function (e) { toast(e.message, 'error'); });
        } else if (act === 'send') {
            if (!state.connected) {
                toast('Connect to an FTP server first', 'warning');
                showSection('ftp');
                return;
            }
            api('POST', 'api/ftp/upload', { local: path, remote_dir: state.remotePath }).then(function () {
                toast('Sending ' + path.split('/').pop() + ' to ' + state.remotePath, 'info');
                pollJobs();
            }).catch(function (e) { toast(e.message, 'error'); });
        }
    }

    // ---------- browser uploads ----------

    var uploadQueue = [];
    var uploading = false;

    function enqueueUploads(fileList) {
        var files = Array.prototype.slice.call(fileList);
        var existing = {};
        state.localEntries.forEach(function (e) { existing[e.name] = e; });
        files.forEach(function (f) {
            if (existing[f.name] && existing[f.name].type === 'dir') {
                toast('"' + f.name + '" is a folder here', 'error');
                return;
            }
            if (existing[f.name] && !window.confirm('"' + f.name + '" already exists. Replace it?')) { return; }
            var free = state.localSpace ? state.localSpace.free - (state.reserve || 0) : Infinity;
            if (f.size > free) {
                toast('"' + f.name + '" (' + fmtSize(f.size) + ') does not fit: only ' + fmtSize(Math.max(0, free)) + ' available', 'error');
                return;
            }
            uploadQueue.push({ file: f, dir: state.localPath });
        });
        if (!uploading) { runUploads(); }
    }

    function runUploads() {
        var item = uploadQueue.shift();
        if (!item) {
            uploading = false;
            loadLocal();
            return;
        }
        uploading = true;
        var row = document.createElement('div');
        row.className = 'row';
        row.innerHTML = '<div class="meta"><span>' + esc(item.file.name) + '</span><span class="pct">0%</span></div>' +
            '<div class="progress-bar"><div class="progress-fill" style="width:0%"></div></div>';
        $('lf-uploads').appendChild(row);
        var fill = row.querySelector('.progress-fill');
        var pct = row.querySelector('.pct');

        var xhr = new XMLHttpRequest();
        xhr.open('PUT', 'files/' + encPath(joinLocal(item.dir, item.file.name)));
        xhr.upload.onprogress = function (e) {
            if (e.lengthComputable) {
                var p = Math.round(e.loaded * 100 / e.total);
                fill.style.width = p + '%';
                pct.textContent = p + '% (' + fmtSize(e.loaded) + ' of ' + fmtSize(e.total) + ')';
            }
        };
        var finish = function (ok, msg) {
            if (ok) {
                toast('Uploaded ' + item.file.name, 'success');
            } else {
                toast('Upload of ' + item.file.name + ' failed: ' + msg, 'error');
            }
            row.parentNode.removeChild(row);
            runUploads();
        };
        xhr.onload = function () {
            if (xhr.status >= 200 && xhr.status < 300) { finish(true); return; }
            var msg = 'HTTP ' + xhr.status;
            try { msg = JSON.parse(xhr.responseText).error || msg; } catch (e) { /* keep default */ }
            finish(false, msg);
        };
        xhr.onerror = function () { finish(false, 'connection lost (is there enough free space?)'); };
        xhr.send(item.file);
    }

    // ---------- FTP connection ----------

    function setMsg(text, ok) {
        var el = $('ftp-msg');
        el.textContent = text || '';
        el.style.color = ok ? 'var(--success-color)' : 'var(--danger-color)';
    }

    function formData() {
        return {
            profile: $('ftp-profile').value,
            host: $('ftp-host').value.trim(),
            port: parseInt($('ftp-port').value, 10) || 21,
            user: $('ftp-user').value,
            password: $('ftp-pass').value,
            tls: $('ftp-tls').checked,
            verify: $('ftp-verify').checked,
            passive: $('ftp-passive').checked
        };
    }

    function fillProfiles(profiles, selected) {
        state.profiles = profiles;
        var sel = $('ftp-profile');
        var html = '<option value="">New connection</option>';
        profiles.forEach(function (p) {
            html += '<option value="' + esc(p.name) + '">' + esc(p.name) + '</option>';
        });
        sel.innerHTML = html;
        sel.value = selected || '';
        applyProfile();
    }

    function applyProfile() {
        var name = $('ftp-profile').value;
        var p = state.profiles.filter(function (x) { return x.name === name; })[0];
        $('ftp-forget').style.display = p ? '' : 'none';
        if (!p) { $('ftp-pass').placeholder = ''; return; }
        $('ftp-host').value = p.host;
        $('ftp-port').value = p.port;
        $('ftp-user').value = p.user;
        $('ftp-pass').value = '';
        $('ftp-pass').placeholder = p.has_password ? 'Saved (leave blank to use it)' : '';
        $('ftp-tls').checked = p.tls;
        $('ftp-verify').checked = p.verify;
        $('ftp-passive').checked = p.passive;
    }

    function setConnected(on, info) {
        state.connected = on;
        $('ftp-browser').style.display = on ? '' : 'none';
        $('ftp-disconnect').style.display = on ? '' : 'none';
        $('ftp-connect').innerHTML = on ? '<i class="fas fa-plug"></i> Reconnect' : '<i class="fas fa-plug"></i> Connect';
        if (on && info) {
            setMsg('Connected to ' + info.host + ':' + info.port, true);
        } else if (!on) {
            setMsg('');
        }
    }

    function loadFtpState() {
        return api('GET', 'api/ftp/state').then(function (d) {
            var keep = d.connected && d.connected.profile ? d.connected.profile : $('ftp-profile').value;
            fillProfiles(d.profiles, keep);
            if (d.connected) {
                if (!$('ftp-host').value) {
                    $('ftp-host').value = d.connected.host;
                    $('ftp-port').value = d.connected.port;
                    $('ftp-user').value = d.connected.user;
                }
                setConnected(true, d.connected);
                return loadRemote('');
            }
            setConnected(false);
        }).catch(function (e) { toast(e.message, 'error'); });
    }

    function connect() {
        var data = formData();
        if (!data.host) { setMsg('Enter the server address'); return; }
        setMsg('Connecting...', true);
        $('ftp-connect').disabled = true;
        api('POST', 'api/ftp/connect', data).then(function (d) {
            state.remotePath = d.path;
            setConnected(true, data);
            setMsg('Connected' + (d.welcome ? ': ' + d.welcome.split('\n')[0].replace(/^\d+[ -]/, '') : ''), true);
            renderRemote(d);
        }).catch(function (e) {
            setConnected(false);
            setMsg(e.message);
        }).then(function () { $('ftp-connect').disabled = false; });
    }

    function loadRemote(path) {
        if (path === undefined) { path = state.remotePath; }
        return api('GET', 'api/ftp/list?path=' + encodeURIComponent(path)).then(renderRemote)
            .catch(function (e) { toast(e.message, 'error'); });
    }

    function renderRemote(d) {
        state.remotePath = d.path;
        renderCrumbs($('rf-crumbs'), d.path, '<i class="fas fa-server"></i> /', 'data-rpath');
        var rows = '';
        if (d.path !== '/') {
            var up = d.path.split('/').slice(0, -1).join('/') || '/';
            rows += '<tr><td class="name"><a class="fc-name dir" data-rpath="' + esc(up) +
                '"><i class="fas fa-level-up-alt"></i> ..</a></td><td></td><td></td><td></td></tr>';
        }
        d.entries.forEach(function (e) {
            var full = joinRemote(d.path, e.name);
            var isDir = e.type === 'dir';
            var nameCell = isDir
                ? '<a class="fc-name dir" data-rpath="' + esc(full) + '"><i class="fas fa-folder"></i> ' + esc(e.name) + '</a>'
                : '<span class="fc-name"><i class="fas fa-file"></i> ' + esc(e.name) + '</span>';
            var actions = '';
            if (!isDir) {
                actions += '<button type="button" class="btn btn-secondary btn-sm" data-ract="download" data-path="' + esc(full) + '" title="Copy to router storage"><i class="fas fa-download"></i> Download</button>';
            }
            actions += '<button type="button" class="btn btn-danger btn-sm" data-ract="delete" data-path="' + esc(full) + '" data-name="' + esc(e.name) + '" data-type="' + e.type + '" title="Delete on server"><i class="fas fa-trash"></i></button>';
            rows += '<tr><td class="name">' + nameCell + '</td><td class="num">' + (isDir ? '' : fmtSize(e.size)) +
                '</td><td>' + fmtTime(e.mtime) + '</td><td class="actions">' + actions + '</td></tr>';
        });
        if (!d.entries.length) {
            rows += '<tr><td colspan="4" class="fc-empty">This folder is empty.</td></tr>';
        }
        $('rf-body').innerHTML = rows;
    }

    function onRemoteClick(ev) {
        var nav = ev.target.closest('[data-rpath]');
        if (nav) { ev.preventDefault(); loadRemote(nav.getAttribute('data-rpath') || '/'); return; }
        var btn = ev.target.closest('button[data-ract]');
        if (!btn) { return; }
        var path = btn.getAttribute('data-path');
        if (btn.getAttribute('data-ract') === 'download') {
            api('POST', 'api/ftp/download', { remote: path, local: state.localPath }).then(function () {
                toast('Downloading ' + path.split('/').pop() + ' to /' + state.localPath, 'info');
                pollJobs();
            }).catch(function (e) { toast(e.message, 'error'); });
        } else {
            var name = btn.getAttribute('data-name');
            if (!window.confirm('Delete "' + name + '" on the FTP server?')) { return; }
            api('POST', 'api/ftp/delete', { path: path, type: btn.getAttribute('data-type') })
                .then(function () { loadRemote(); })
                .catch(function (e) { toast(e.message, 'error'); });
        }
    }

    // After appdata changes NCOS restarts this app; wait for it to return.
    function waitForRestart() {
        var tries = 0;
        setMsg('Saved. The app is restarting...', true);
        var timer = setInterval(function () {
            tries++;
            fetch('api/info', { cache: 'no-store' }).then(function (r) {
                if (r.ok) {
                    clearInterval(timer);
                    setMsg('Saved.', true);
                    loadFtpState();
                }
            }).catch(function () { /* still restarting */ });
            if (tries > 60) { clearInterval(timer); setMsg('The app did not come back; reload the page.'); }
        }, 1000);
    }

    function saveProfile() {
        var data = formData();
        if (!data.host) { setMsg('Enter the server address'); return; }
        var name = window.prompt('Name for this saved server', data.profile || data.host);
        if (!name) { return; }
        data.name = name;
        api('POST', 'api/ftp/profile', data).then(function () { waitForRestart(); })
            .catch(function (e) {
                // The restart can cut the connection before the reply arrives
                if (e instanceof TypeError) { waitForRestart(); } else { setMsg(e.message); }
            });
    }

    function forgetProfile() {
        var name = $('ftp-profile').value;
        if (!name || !window.confirm('Delete saved server "' + name + '"?')) { return; }
        api('POST', 'api/ftp/profile/delete', { name: name }).then(function () { waitForRestart(); })
            .catch(function (e) {
                if (e instanceof TypeError) { waitForRestart(); } else { setMsg(e.message); }
            });
    }

    // ---------- transfers ----------

    function pollJobs() {
        return api('GET', 'api/jobs').then(function (d) {
            var active = 0;
            var refreshLocal = false;
            d.jobs.forEach(function (j) {
                if (j.state === 'queued' || j.state === 'running') { active++; }
                var prev = state.jobStates[j.id];
                if (prev && prev !== j.state && j.state === 'done' && j.kind === 'download') { refreshLocal = true; }
                if (prev && prev !== j.state && j.state === 'error') { toast(j.name + ': ' + j.error, 'error'); }
                state.jobStates[j.id] = j.state;
            });
            renderJobs(d.jobs, active);
            if (refreshLocal) { loadLocal(); }
        }).catch(function () { /* app may be restarting */ });
    }

    function renderJobs(jobs, active) {
        var badge = $('jobs-badge');
        badge.textContent = active;
        badge.style.display = active ? 'inline-block' : 'none';
        $('jobs-summary').textContent = jobs.length
            ? active + ' active, ' + jobs.length + ' total'
            : 'No transfers yet';
        var rows = '';
        jobs.forEach(function (j) {
            var pct = j.total ? Math.min(100, Math.round(j.done * 100 / j.total)) : (j.state === 'done' ? 100 : 0);
            var bar = '<div class="fc-job-bar"><div class="progress-bar"><div class="progress-fill' +
                (j.state === 'error' ? ' progress-danger' : j.state === 'done' ? ' progress-success' : '') +
                '" style="width:' + pct + '%"></div></div><small>' + fmtSize(j.done) +
                (j.total ? ' of ' + fmtSize(j.total) : '') + (j.rate && j.state === 'running' ? ' &middot; ' + fmtSize(j.rate) + '/s' : '') +
                '</small></div>';
            var status = { queued: ['fa-clock', ''], running: ['fa-spinner fa-spin', ''], done: ['fa-check-circle', 'ok'],
                error: ['fa-exclamation-circle', 'err'], cancelled: ['fa-ban', ''] }[j.state] || ['fa-question', ''];
            var text = j.state === 'error' ? esc(j.error) : j.state;
            var dir = j.kind === 'download'
                ? '<i class="fas fa-arrow-down"></i> ' + esc(j.server) + ' &rarr; router'
                : '<i class="fas fa-arrow-up"></i> router &rarr; ' + esc(j.server);
            var cancel = (j.state === 'queued' || j.state === 'running')
                ? '<button type="button" class="btn btn-secondary btn-sm" data-job="' + esc(j.id) + '">Cancel</button>' : '';
            rows += '<tr><td class="name">' + esc(j.name) + '</td><td>' + dir + '</td><td>' + bar +
                '</td><td><span class="fc-status ' + status[1] + '"><i class="fas ' + status[0] + '"></i> ' + text +
                '</span></td><td class="actions">' + cancel + '</td></tr>';
        });
        if (!jobs.length) {
            rows = '<tr><td colspan="5" class="fc-empty">Downloads from and sends to an FTP server appear here.</td></tr>';
        }
        $('jobs-body').innerHTML = rows;
    }

    // ---------- wiring ----------

    function init() {
        $('lf-body').addEventListener('click', onLocalClick);
        $('lf-crumbs').addEventListener('click', onLocalClick);
        $('lf-refresh').addEventListener('click', function () { loadLocal(); });
        $('lf-upload').addEventListener('click', function () { $('lf-input').click(); });
        $('lf-input').addEventListener('change', function (e) {
            enqueueUploads(e.target.files);
            e.target.value = '';
        });
        $('lf-mkdir').addEventListener('click', function () {
            var name = window.prompt('Folder name');
            if (!name) { return; }
            api('POST', 'api/mkdir', { path: state.localPath, name: name }).then(function () { loadLocal(); })
                .catch(function (e) { toast(e.message, 'error'); });
        });

        var drop = $('lf-drop');
        var depth = 0;
        drop.addEventListener('dragenter', function (e) {
            if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') >= 0) {
                e.preventDefault(); depth++; drop.classList.add('dragging');
            }
        });
        drop.addEventListener('dragover', function (e) { e.preventDefault(); });
        drop.addEventListener('dragleave', function () {
            depth = Math.max(0, depth - 1);
            if (!depth) { drop.classList.remove('dragging'); }
        });
        drop.addEventListener('drop', function (e) {
            e.preventDefault(); depth = 0; drop.classList.remove('dragging');
            if (e.dataTransfer && e.dataTransfer.files.length) { enqueueUploads(e.dataTransfer.files); }
        });

        $('lf-curl').textContent = 'curl -T myfile.bin ' + location.origin + '/files/myfile.bin';

        $('ftp-profile').addEventListener('change', applyProfile);
        $('ftp-connect').addEventListener('click', connect);
        $('ftp-save').addEventListener('click', saveProfile);
        $('ftp-forget').addEventListener('click', forgetProfile);
        $('ftp-disconnect').addEventListener('click', function () {
            api('POST', 'api/ftp/disconnect', {}).then(function () { setConnected(false); });
        });
        ['ftp-host', 'ftp-user', 'ftp-pass'].forEach(function (id) {
            $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') { connect(); } });
        });
        $('rf-body').addEventListener('click', onRemoteClick);
        $('rf-crumbs').addEventListener('click', onRemoteClick);
        $('rf-refresh').addEventListener('click', function () { loadRemote(); });
        $('rf-mkdir').addEventListener('click', function () {
            var name = window.prompt('Folder name');
            if (!name) { return; }
            api('POST', 'api/ftp/mkdir', { path: state.remotePath, name: name })
                .then(function () { loadRemote(); })
                .catch(function (e) { toast(e.message, 'error'); });
        });

        $('jobs-body').addEventListener('click', function (e) {
            var btn = e.target.closest('button[data-job]');
            if (btn) { api('POST', 'api/jobs/cancel', { id: btn.getAttribute('data-job') }).then(pollJobs); }
        });
        $('jobs-clear').addEventListener('click', function () {
            api('POST', 'api/jobs/clear', {}).then(function () { state.jobStates = {}; pollJobs(); });
        });

        loadLocal('');
        loadFtpState();
        pollJobs();
        setInterval(pollJobs, 1500);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
