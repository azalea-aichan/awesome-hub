// awesome-hub: services panel (systemd). Button appears next to the gear while edit mode is on.
(() => {
  const $ = s => document.querySelector(s);
  const gear = $('#btnGear'), btn = $('#btnSystem'), dlg = $('#sysDlg');
  if (!gear || !btn || !dlg) return;

  const ICON = {
    server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
    pin: '<path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>',
    play: '<path d="M7 4l13 8-13 8z"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    up: '<path d="M6 15l6-6 6 6"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    check: '<path d="M5 12l5 5 9-10"/>'
  };
  const svg = n => { const t = document.createElement('template'); t.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[n]}</svg>`; return t.content.firstChild; };
  btn.append(svg('server'));

  // Show the button only while edit mode is on (watches the gear's pressed state, no changes to app.js needed).
  const sync = () => { btn.hidden = gear.getAttribute('aria-pressed') !== 'true'; };
  new MutationObserver(sync).observe(gear, { attributes: true, attributeFilter: ['aria-pressed'] });
  sync();

  const h = (tag, props, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, '');
      else if (v !== false && v != null) e.setAttribute(k, v);
    }
    for (const c of kids.flat()) { if (c == null || c === false) continue; e.append(c.nodeType ? c : document.createTextNode(c)); }
    return e;
  };
  const cap = s => s[0].toUpperCase() + s.slice(1);
  const fmtBytes = b => { if (b == null) return ''; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (b >= 1024 && i < 3) { b /= 1024; i++; } return (i ? b.toFixed(b < 10 ? 1 : 0) : b) + ' ' + u[i]; };
  const fmtUp = s => { if (s == null) return ''; const d = Math.floor(s / 86400), hh = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d}d ${hh}h` : hh ? `${hh}h ${m}m` : m ? `${m}m` : `${s}s`; };

  let scope = 'active', q = '', data = null, err = '', loading = false, built = false, timer = null, reconnecting = false;
  const expanded = new Set(), busy = new Set(), logs = new Map();
  let elList, elCount, elStatus, elNote, elSearch, chips = {};

  async function api(path, opts = {}, retried = false) {
    const headers = { ...(opts.headers || {}) };
    const pin = sessionStorage.getItem('hub-pin');
    if (pin) headers['X-Control-Pin'] = pin;
    const r = await fetch(path, { ...opts, headers });
    let j = {}; try { j = await r.json(); } catch {}
    if (r.status === 401 && j.pinRequired && !retried) {
      const v = prompt('Enter the control PIN');
      if (v) { sessionStorage.setItem('hub-pin', v); return api(path, opts, true); }
    }
    if (r.status === 401) sessionStorage.removeItem('hub-pin');
    if (!r.ok) throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { hint: j.hint });
    return j;
  }

  let flashTimer;
  function flash(msg, bad) {
    elStatus.textContent = msg; elStatus.className = 'sys-status ' + (bad ? 'bad' : 'ok'); elStatus.hidden = !msg;
    clearTimeout(flashTimer);
    if (msg && !bad) flashTimer = setTimeout(() => { elStatus.hidden = true; }, 5000);
  }

  // ---------- pages (Services, Terminal, ...) ----------
  const pages = { services: { title: 'Services', icon: 'server', el: null, onShow() { render(); load(); startTimer(); }, onHide() { stopTimer(); } } };
  let current = 'services', elTitle, elMenu, elMenuBtn, elPages;

  function renderMenu() {
    if (!elMenu) return;
    elMenu.replaceChildren(...Object.entries(pages).map(([k, pg]) =>
      h('button', { type: 'button', class: 'sys-mi' + (k === current ? ' on' : ''), role: 'menuitem', onclick: () => show(k) },
        svg(pg.icon), pg.title, k === current && h('span', { class: 'sys-mi-check' }, svg('check')))));
  }
  function toggleMenu() { const open = elMenu.hidden; elMenu.hidden = !open; elMenuBtn.setAttribute('aria-expanded', String(open)); }
  function closeMenu() { if (!elMenu) return; elMenu.hidden = true; elMenuBtn.setAttribute('aria-expanded', 'false'); }

  function show(name) {
    const d = pages[name]; if (!d) return;
    if (!d.el) { d.el = d.create(); d.el.classList.add('sys-page'); elPages.append(d.el); }
    const prev = pages[current];
    if (prev && prev !== d && prev.onHide) prev.onHide();
    current = name;
    for (const [k, pg] of Object.entries(pages)) if (pg.el) pg.el.hidden = k !== name;
    elTitle.textContent = d.title; elCount.hidden = name !== 'services';
    closeMenu(); renderMenu();
    if (d.onShow) d.onShow();
  }

  function startTimer() {
    stopTimer();
    timer = setInterval(() => { if (!document.hidden && !busy.size && !reconnecting && current === 'services') load(); }, 5000);
  }
  function stopTimer() { clearInterval(timer); timer = null; }

  function build() {
    built = true;
    elSearch = h('input', { type: 'text', class: 'sys-search', placeholder: 'Search name, description or directory', autocomplete: 'off', spellcheck: 'false',
      oninput: e => { q = e.target.value; render(); } });
    const chip = (key, label) => (chips[key] = h('button', { type: 'button', class: 'chip', onclick: () => { scope = key; render(); load(); } }, label));
    elCount = h('span', { class: 'sys-count' });
    elStatus = h('div', { class: 'sys-status', hidden: true, role: 'status' });
    elNote = h('div', { class: 'sys-note' });
    elList = h('div', { class: 'sys-list' });
    elTitle = h('h2', null, 'Services');
    elMenuBtn = h('button', { type: 'button', class: 'iconbtn sys-menu-btn', 'aria-label': 'Menu', 'aria-haspopup': 'true', 'aria-expanded': 'false',
      onclick: e => { e.stopPropagation(); toggleMenu(); } }, svg('menu'));
    elMenu = h('div', { class: 'sys-menu', role: 'menu', hidden: true });
    pages.services.el = h('div', { class: 'sys-page sys-services' },
      h('div', { class: 'sys-tools' }, elSearch, h('div', { class: 'chips' }, chip('active', 'Active'), chip('failed', 'Failed'), chip('all', 'All')),
        h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Refresh', onclick: () => load() }, svg('refresh'))),
      elStatus, elList, elNote);
    elPages = h('div', { class: 'sys-pages' }, pages.services.el);
    dlg.append(
      h('div', { class: 'sys-head' }, elMenuBtn, elTitle, elCount,
        h('button', { type: 'button', class: 'iconbtn sys-x', 'aria-label': 'Close', onclick: () => dlg.close() }, svg('x'))),
      elMenu, elPages);
    renderMenu();
  }

  async function load() {
    if (loading || !dlg.open) return;
    loading = true;
    try { data = await api('/api/systemd/units?scope=' + scope); err = ''; }
    catch (e) { err = e.message; }
    finally { loading = false; }
    render();
  }

  async function loadLogs(u, force) {
    if (!force && logs.has(u.unit) && !logs.get(u.unit).loading) return;
    logs.set(u.unit, { loading: true }); render();
    try { logs.set(u.unit, await api('/api/systemd/logs?unit=' + encodeURIComponent(u.unit) + '&lines=60')); }
    catch (e) { logs.set(u.unit, { error: e.message }); }
    render();
  }

  function render() {
    if (!built) return;
    for (const k of Object.keys(chips)) chips[k].classList.toggle('on', k === scope);
    const top = elList.scrollTop;
    elList.replaceChildren();
    if (err && !data) { elList.append(h('p', { class: 'sys-empty' }, err)); return; }
    if (!data) { elList.append(h('p', { class: 'sys-empty' }, 'Loading…')); return; }
    const needle = q.trim().toLowerCase();
    const rows = data.units.filter(u => !needle || [u.name, u.description, u.dir, u.file, u.exec, u.user].join(' ').toLowerCase().includes(needle));
    elCount.textContent = `${rows.length} of ${data.total}`;
    elNote.textContent = (data.root ? 'Hub runs as root.' : 'Actions use sudo -n.') + (data.pinRequired ? ' Control PIN is on.' : ' No control PIN set.');
    if (err) elList.append(h('p', { class: 'sys-warn' }, 'Refresh failed: ' + err));
    if (!rows.length) {
      elList.append(h('p', { class: 'sys-empty' }, needle && scope !== 'all' ? 'No match in this filter. Try "All".' : 'No services to show.'));
    }
    let last = null;
    for (const u of rows) {
      const grp = u.pinned ? 'Pinned' : (rows.some(x => x.pinned) ? 'Services' : null);
      if (grp && grp !== last) elList.append(h('div', { class: 'sys-group' }, grp));
      last = grp || last;
      elList.append(row(u));
    }
    elList.scrollTop = top;
  }

  function row(u) {
    const open = expanded.has(u.unit), isBusy = busy.has(u.unit);
    const running = ['active', 'activating', 'reloading'].includes(u.active);
    const en = u.enabled || '';
    const enCls = en.startsWith('enabled') ? 'en' : en === 'disabled' ? 'dis' : '';
    const btnA = (label, fn, cls) => h('button', { type: 'button', class: 'sbtn ' + (cls || ''), disabled: isBusy, onclick: fn }, label);
    const actions = [];
    if (running) actions.push(btnA('Stop', () => act(u, 'stop'), 'danger'), btnA('Restart', () => act(u, 'restart')));
    else if (!u.self) actions.push(btnA('Start', () => act(u, 'start'), 'go'), btnA('Restart', () => act(u, 'restart')));
    if (en.startsWith('enabled')) actions.push(btnA('Disable', () => act(u, 'disable'), 'danger'));
    else if (en === 'disabled') actions.push(btnA('Enable', () => act(u, 'enable'), 'go'));
    actions.push(h('button', { type: 'button', class: 'sbtn ghost', 'aria-expanded': String(open),
      onclick: () => { open ? expanded.delete(u.unit) : expanded.add(u.unit); render(); if (!open) loadLogs(u); } }, open ? 'Hide details' : 'Details'));

    const meta = [];
    meta.push(h('span', null, `${u.active} · ${u.sub}`));
    if (running && u.pid) meta.push(h('span', null, 'PID ' + u.pid));
    if (running && u.memory != null) meta.push(h('span', null, fmtBytes(u.memory)));
    if (running && u.uptime != null) meta.push(h('span', null, 'up ' + fmtUp(u.uptime)));
    if (u.restarts) meta.push(h('span', null, `${u.restarts} restart${u.restarts > 1 ? 's' : ''}`));
    if (u.result && u.result !== 'success') meta.push(h('span', { class: 'bad' }, 'result: ' + u.result));

    return h('div', { class: 'svc' + (isBusy ? ' busy' : '') + (u.pinned ? ' pinned' : ''), 'data-unit': u.unit },
      h('div', { class: 'svc-top' },
        h('button', { type: 'button', class: 'pinbtn' + (u.pinned ? ' on' : ''), 'aria-pressed': String(u.pinned),
          'aria-label': (u.pinned ? 'Unpin ' : 'Pin ') + u.name, title: u.pinned ? 'Unpin' : 'Pin to top', onclick: () => togglePin(u) }, svg('pin')),
        h('span', { class: 'dot ' + (u.active === 'failed' ? 'bad' : running ? 'ok' : 'off'), title: u.active }),
        h('div', { class: 'svc-main' },
          h('div', { class: 'svc-name' }, u.name,
            en && h('span', { class: 'badge ' + enCls }, en),
            u.self && h('span', { class: 'badge self' }, 'this hub')),
          h('div', { class: 'svc-desc', title: u.description }, u.description))),
      h('div', { class: 'svc-meta' }, meta),
      (u.dir || u.file) && h('div', { class: 'svc-path', title: u.dir || u.file }, (u.dir ? 'dir ' : 'unit ') + (u.dir || u.file)),
      h('div', { class: 'svc-actions' }, actions),
      open && detail(u));
  }

  function detail(u) {
    const kv = (k, v) => v ? [h('dt', null, k), h('dd', null, v)] : [];
    const lg = logs.get(u.unit);
    return h('div', { class: 'svc-detail' },
      h('dl', null, kv('Unit file', u.file), kv('Working directory', u.dir), kv('Command', u.exec), kv('User', u.user || 'root'), kv('Load state', u.load), kv('Result', u.result)),
      h('div', { class: 'logs-head' }, h('strong', null, 'Recent logs'),
        h('button', { type: 'button', class: 'sbtn ghost', onclick: () => loadLogs(u, true) }, 'Refresh')),
      h('pre', { class: 'logs' }, !lg || lg.loading ? 'Loading…' : (lg.text || lg.error || '(no log lines)')),
      lg && lg.hint && h('p', { class: 'sys-warn' }, lg.hint));
  }

  async function togglePin(u) {
    u.pinned = !u.pinned; render();
    try { await api('/api/systemd/pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unit: u.unit, pinned: u.pinned }) }); }
    catch (e) { flash('Pin failed: ' + e.message, true); }
    load();
  }

  // Yes / No confirmation (Esc = No)
  function ask(message, danger) {
    return new Promise(resolve => {
      const d = h('dialog', { class: 'askdlg', 'aria-label': 'Confirm' });
      const done = v => { d.close(); d.remove(); resolve(v); };
      d.addEventListener('cancel', e => { e.preventDefault(); done(false); });
      const no = h('button', { type: 'button', class: 'sbtn', onclick: () => done(false) }, 'No');
      d.append(h('p', { class: 'ask-msg' }, message),
        h('div', { class: 'ask-actions' }, no,
          h('button', { type: 'button', class: 'sbtn ' + (danger ? 'danger-fill' : 'go-fill'), onclick: () => done(true) }, 'Yes')));
      document.body.append(d); d.showModal(); no.focus();
    });
  }

  async function act(u, action) {
    let msg;
    const danger = action === 'stop' || action === 'disable' || (u.protected && action === 'restart');
    if (u.self && action === 'stop') msg = `Stop ${u.name}? This is the hub itself. Its UI will go offline and you must run "sudo systemctl start ${u.unit}" over SSH to bring it back.`;
    else if (u.self && action === 'disable') msg = `Disable ${u.name}? It keeps running now but will not start at boot.`;
    else if (u.self && action === 'restart') msg = `Restart ${u.name}? This page will reconnect automatically.`;
    else if (u.protected && ['stop', 'disable', 'restart'].includes(action)) msg = `${u.name} may be your remote access to this server. ${cap(action)} it anyway? You could lock yourself out.`;
    else if (action === 'enable') msg = `Enable ${u.name}? It will start automatically at boot.`;
    else if (action === 'disable') msg = `Disable ${u.name}? It will not start at boot.`;
    else msg = `${cap(action)} ${u.name}?`;
    if (!(await ask(msg, danger))) return;
    busy.add(u.unit); render();
    try {
      const j = await api('/api/systemd/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unit: u.unit, action }) });
      if (j.self) { await waitForHub(action); return; }
      flash(`${cap(action)} ${u.name}: done`);
    } catch (e) { flash(`${cap(action)} ${u.name} failed: ${e.message}${e.hint ? ' — ' + e.hint : ''}`, true); }
    finally { busy.delete(u.unit); }
    await load();
  }

  async function waitForHub(action) {
    if (action === 'stop') {
      flash('The hub is stopping. Start it again over SSH: sudo systemctl start awesome-hub', true);
      return;
    }
    reconnecting = true; flash('Restarting. Waiting for the hub to come back…');
    await new Promise(r => setTimeout(r, 1500));
    for (let i = 0; i < 90; i++) {
      try {
        const ac = new AbortController(), t = setTimeout(() => ac.abort(), 2000);
        const r = await fetch('/api/systemd/info', { signal: ac.signal, cache: 'no-store' }); clearTimeout(t);
        if (r.ok) { location.reload(); return; }
      } catch {}
      await new Promise(r => setTimeout(r, 1000));
    }
    reconnecting = false; flash('The hub did not come back within 90 seconds. Check it over SSH.', true);
  }

  btn.addEventListener('click', () => {
    if (!built) build();
    dlg.showModal();
    show(current);
  });
  dlg.addEventListener('close', () => {
    stopTimer(); closeMenu();
    const pg = pages[current]; if (pg && pg.onHide) pg.onHide();
  });
  dlg.addEventListener('click', e => {
    if (e.target === dlg) dlg.close();
    else if (elMenu && !elMenu.hidden && !e.target.closest('.sys-menu, .sys-menu-btn')) closeMenu();
  });

  async function ensurePin(force) {
    let pin = sessionStorage.getItem('hub-pin');
    if (!pin || force) { pin = prompt('Enter the control PIN') || ''; if (pin) sessionStorage.setItem('hub-pin', pin); }
    return pin;
  }

  // Shared with the other panel pages (terminal.js)
  window.hubPanel = {
    dlg, h, svg, api, ask, ensurePin, ICON,
    register(name, def) { pages[name] = def; renderMenu(); }
  };
})();
