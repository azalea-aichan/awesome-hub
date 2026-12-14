// awesome-hub: Terminal page (web shell + saved custom commands) for the Services panel.
(() => {
  const P = window.hubPanel;
  if (!P) return;
  const { h, svg, api, ask, ensurePin } = P;
  const KEY = 'hub-term-session';
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  let info = null, tab = 'shell', root, gate, tabsEl, shellView, cmdView;
  const tabBtns = {};
  let xHost, xInner, statusEl, statusDot, keysEl, ctrlBtn, altBtn;
  let term = null, fit = null, ws = null, ro = null, retry = null;
  let wsWanted = false, fatal = false, ready = false, ctrl = false, alt = false, readyWaiters = [];
  let cmds = [], cmdListEl, cmdMsg, outCard, outTitle, outState, outPre, stopBtn, runAbort = null;
  let ed = null;

  /* ---------- helpers ---------- */
  const loadScript = src => new Promise((ok, no) => {
    const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => no(new Error('Could not load ' + src)); document.head.append(s);
  });
  async function ensureXterm() {
    if (window.Terminal && window.FitAddon) return;
    if (!document.querySelector('link[data-xterm]')) document.head.append(h('link', { rel: 'stylesheet', href: '/vendor/xterm.css', 'data-xterm': '' }));
    await loadScript('/vendor/xterm.js');
    await loadScript('/vendor/addon-fit.js');
  }
  const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";

  // Same rules as the server: sudo is added before each command line; skips comments and continuation lines.
  function procLines(c) {
    let cont = false;
    return String(c.command || '').replace(/\r\n/g, '\n').split('\n').map(raw => {
      let l = raw.replace(/\s+$/, '');
      const was = cont; cont = /\\$/.test(l);
      if (!l.trim() || l.trim().startsWith('#') || was) return l;
      if (c.sudo && !/^\s*sudo(\s|$)/.test(l)) l = 'sudo ' + l;
      return l;
    }).filter(l => l.trim());
  }
  function termText(c) {
    const out = [], cwd = (c.cwd || '').trim();
    if (cwd) { const m = /^~(\/.*)?$/.exec(cwd); out.push(m ? 'cd ~' + (m[1] ? '/' + shq(m[1].slice(1)) : '') : 'cd ' + shq(cwd)); }
    out.push(...procLines(c));
    return out.join('\r') + '\r';
  }

  /* ---------- page shell ---------- */
  function create() {
    gate = h('div', { class: 'tm-gate', hidden: true });
    tabBtns.shell = h('button', { type: 'button', class: 'chip on', onclick: () => setTab('shell') }, 'Shell');
    tabBtns.cmds = h('button', { type: 'button', class: 'chip', onclick: () => setTab('cmds') }, 'Commands');
    tabsEl = h('div', { class: 'tm-tabs' }, tabBtns.shell, tabBtns.cmds);

    xInner = h('div', { class: 'tm-x' });
    xHost = h('div', { class: 'tm-host', onclick: () => term && term.focus() }, xInner);
    statusDot = h('span', { class: 'tm-dot' });
    statusEl = h('span', { class: 'tm-status' });
    ctrlBtn = h('button', { type: 'button', class: 'k', 'aria-pressed': 'false', onpointerdown: e => { e.preventDefault(); setCtrl(!ctrl); } }, 'Ctrl');
    altBtn = h('button', { type: 'button', class: 'k', 'aria-pressed': 'false', onpointerdown: e => { e.preventDefault(); setAlt(!alt); } }, 'Alt');
    const key = (label, seq, aria) => h('button', { type: 'button', class: 'k', 'aria-label': aria || label,
      onpointerdown: e => { e.preventDefault(); press(seq); },
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); press(seq); } } }, label);
    keysEl = h('div', { class: 'tm-keys' },
      key('Esc', '\x1b'), key('Tab', '\t'), ctrlBtn, altBtn,
      key('←', '\x1b[D', 'Left'), key('↑', '\x1b[A', 'Up'), key('↓', '\x1b[B', 'Down'), key('→', '\x1b[C', 'Right'),
      key('^C', '\x03', 'Control C'), key('~', '~'), key('/', '/'), key('-', '-'), key('|', '|'));
    shellView = h('div', { class: 'tm-shell' }, xHost,
      h('div', { class: 'tm-bar' }, statusDot, statusEl, h('button', { type: 'button', class: 'sbtn ghost', onclick: newSession }, 'New session')),
      keysEl);

    cmdMsg = h('p', { class: 'sys-warn', hidden: true });
    stopBtn = h('button', { type: 'button', class: 'sbtn danger', onclick: () => runAbort && runAbort.abort() }, 'Stop');
    outTitle = h('b'); outState = h('span', { class: 'bd n' });
    outPre = h('pre', { class: 'logs tm-out' });
    outCard = h('div', { class: 'cmd-out', hidden: true },
      h('div', { class: 'cmd-out-h' }, outTitle, outState, h('span', { class: 'sp' }), stopBtn,
        h('button', { type: 'button', class: 'sbtn ghost', onclick: () => { navigator.clipboard && navigator.clipboard.writeText(outPre.textContent).catch(() => {}); } }, 'Copy'),
        h('button', { type: 'button', class: 'sbtn ghost', onclick: () => { if (runAbort) runAbort.abort(); outCard.hidden = true; } }, 'Close')),
      outPre);
    cmdListEl = h('div', { class: 'cmd-list' });
    cmdView = h('div', { class: 'tm-cmds', hidden: true }, cmdMsg, outCard, cmdListEl,
      h('button', { type: 'button', class: 'cmd-add', onclick: () => openEditor(null) }, svg('plus'), 'New command'));

    root = h('div', { class: 'tm-page' }, gate, tabsEl, shellView, cmdView);
    return root;
  }

  async function loadInfo() {
    try { info = await (await fetch('/api/term/info', { cache: 'no-store' })).json(); }
    catch { info = { enabled: false, error: true }; }
  }

  function applyGate() {
    const off = !info.enabled;
    gate.hidden = !off; tabsEl.hidden = off;
    if (off) {
      shellView.hidden = true; cmdView.hidden = true;
      gate.replaceChildren(
        h('p', null, info.error ? 'Could not reach the hub.' : 'The terminal is off. Turn it on by setting a control PIN, then restart the hub:'),
        !info.error && h('pre', { class: 'logs' }, 'sudo systemctl edit awesome-hub\n\n[Service]\nEnvironment=CONTROL_PIN=choose-a-pin\n\nsudo systemctl restart awesome-hub'),
        !info.error && h('p', { class: 'sys-note-inline' }, 'The terminal runs a full shell as the hub user, so it never works without a PIN.'));
    }
  }

  async function onShow() {
    await loadInfo(); applyGate();
    if (info.enabled) setTab(tab);
  }
  function onHide() { wsWanted = false; clearTimeout(retry); closeSocket(); }

  function setTab(name) {
    tab = name;
    tabBtns.shell.classList.toggle('on', name === 'shell'); tabBtns.cmds.classList.toggle('on', name === 'cmds');
    shellView.hidden = name !== 'shell'; cmdView.hidden = name !== 'cmds';
    if (name === 'shell') {
      if (!info.pty) { setStatus('Terminal support is not installed on the server. Run "npm install" in the hub folder.', 'bad'); return; }
      wsWanted = true; fatal = false; connect();
      setTimeout(() => { doFit(); if (term) term.focus(); }, 60);
    } else loadCmds();
  }

  /* ---------- terminal ---------- */
  function setStatus(text, kind) { statusEl.textContent = text; statusDot.className = 'tm-dot ' + (kind || ''); }
  function setCtrl(v) { ctrl = v; ctrlBtn.classList.toggle('on', v); ctrlBtn.setAttribute('aria-pressed', String(v)); }
  function setAlt(v) { alt = v; altBtn.classList.toggle('on', v); altBtn.setAttribute('aria-pressed', String(v)); }
  function wsSend(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
  function mods(d) {
    if (ctrl && d.length === 1) { const c = d.toUpperCase().charCodeAt(0); if (c >= 64 && c <= 95) d = String.fromCharCode(c - 64); }
    if (ctrl) setCtrl(false);
    if (alt) { d = '\x1b' + d; setAlt(false); }
    return d;
  }
  function press(seq) { wsSend({ type: 'input', data: mods(seq) }); if (term) term.focus(); }
  function doFit() {
    if (!term || !xInner.clientWidth || !xInner.clientHeight) return;
    try { fit.fit(); } catch {}
  }
  function initTerm() {
    term = new window.Terminal({ cursorBlink: true, fontSize: window.innerWidth < 600 ? 12 : 13, scrollback: 5000,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', theme: { background: '#0f1012', foreground: '#d6dae1' } });
    fit = new window.FitAddon.FitAddon(); term.loadAddon(fit); term.open(xInner);
    term.onData(d => wsSend({ type: 'input', data: mods(d) }));
    term.onResize(({ cols, rows }) => wsSend({ type: 'resize', cols, rows }));
    ro = new ResizeObserver(doFit); ro.observe(xInner);
  }

  async function connect() {
    if (!wsWanted || fatal) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    try { await ensureXterm(); } catch (e) { setStatus(e.message, 'bad'); return; }
    if (!term) initTerm();
    doFit();
    const pin = await ensurePin(false);
    if (!pin) { fatal = true; setStatus('PIN needed. Tap New session to try again.', 'bad'); return; }
    setStatus('Connecting…');
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/terminal`);
    ws = sock; ready = false;
    sock.onopen = () => sock.send(JSON.stringify({ type: 'auth', pin, session: localStorage.getItem(KEY) || '', cols: term.cols, rows: term.rows }));
    sock.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'ready') {
        localStorage.setItem(KEY, m.session); term.reset(); ready = true; setStatus('Connected', 'ok');
        readyWaiters.splice(0).forEach(f => f());
      } else if (m.type === 'out') term.write(m.data);
      else if (m.type === 'exit') { fatal = true; ready = false; localStorage.removeItem(KEY); setStatus('The shell ended. Tap New session.', 'bad'); }
      else if (m.type === 'error') {
        fatal = true; setStatus(m.message, 'bad');
        if (m.badPin) sessionStorage.removeItem('hub-pin');
      }
    };
    sock.onclose = () => {
      if (ws === sock) ws = null;
      ready = false;
      if (wsWanted && !fatal) { setStatus('Disconnected. Reconnecting…', 'bad'); clearTimeout(retry); retry = setTimeout(connect, 3000); }
    };
  }
  function closeSocket() { if (ws) { const s = ws; ws = null; ready = false; try { s.close(); } catch {} } }
  function newSession() {
    wsSend({ type: 'kill' }); localStorage.removeItem(KEY);
    clearTimeout(retry); closeSocket(); fatal = false;
    if (term) term.reset();
    wsWanted = true; setTimeout(connect, 150);
  }
  const waitReady = ms => new Promise((ok, no) => {
    if (ready) return ok();
    const f = () => { clearTimeout(t); ok(); };
    const t = setTimeout(() => { readyWaiters = readyWaiters.filter(w => w !== f); no(new Error('The terminal is not connected.')); }, ms);
    readyWaiters.push(f);
  });

  /* ---------- custom commands ---------- */
  const msg = (text, bad) => { cmdMsg.textContent = text || ''; cmdMsg.hidden = !text; cmdMsg.className = bad ? 'sys-warn' : 'sys-empty'; };

  async function loadCmds() {
    try { cmds = (await api('/api/term/commands')).commands; msg(''); }
    catch (e) { msg(e.message, true); }
    renderCmds();
  }
  async function saveCmds() {
    cmds = (await api('/api/term/commands', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commands: cmds }) })).commands;
  }
  function renderCmds() {
    cmdListEl.replaceChildren(...(cmds.length ? cmds.map(cmdRow)
      : [h('p', { class: 'sys-empty' }, 'No commands yet. Tap New command to save your first one.')]));
  }
  function cmdRow(c) {
    const first = c.command.split('\n').find(l => l.trim()) || '';
    return h('div', { class: 'cmd' },
      h('div', { class: 't' }, h('b', null, c.title), h('code', { title: c.command }, first)),
      c.sudo && h('span', { class: 'bd sudo' }, 'sudo'),
      c.mode === 'output' && h('span', { class: 'bd n' }, 'output'),
      h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': 'Edit ' + c.title, onclick: () => openEditor(c) }, svg('edit')),
      h('button', { type: 'button', class: 'run', 'aria-label': 'Run ' + c.title, onclick: () => runCmd(c) }, svg('play')));
  }

  async function runCmd(c) {
    if (c.confirm) {
      const preview = procLines(c).slice(0, 5).join('\n');
      if (!(await ask(`Run "${c.title}"?\n\n${preview}`, c.sudo))) return;
    }
    if (c.mode === 'output') return runOutput(c);
    if (!info.pty) { msg('Terminal support is not installed on the server. Run "npm install" in the hub folder.', true); return; }
    msg(''); setTab('shell');
    try { await waitReady(8000); } catch (e) { setTab('cmds'); msg(e.message, true); return; }
    wsSend({ type: 'input', data: termText(c) });
    if (term) term.focus();
  }

  async function runOutput(c) {
    if (runAbort) { msg('Another command is still running. Stop it first.', true); return; }
    msg(''); outCard.hidden = false; outTitle.textContent = c.title; outPre.textContent = '';
    outState.textContent = 'running…'; outState.className = 'bd n'; stopBtn.hidden = false;
    const ac = new AbortController(); runAbort = ac;
    let text = '';
    try {
      const pin = await ensurePin(false);
      const r = await fetch('/api/term/exec', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Control-Pin': pin }, body: JSON.stringify({ id: c.id }), signal: ac.signal });
      if (!r.ok) {
        let j = {}; try { j = await r.json(); } catch {}
        if (r.status === 401) sessionStorage.removeItem('hub-pin');
        throw new Error(j.error || 'HTTP ' + r.status);
      }
      const dec = new TextDecoder(), reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text = (text + dec.decode(value, { stream: true })).slice(-300000);
        const stick = outPre.scrollTop + outPre.clientHeight >= outPre.scrollHeight - 30;
        outPre.textContent = text;
        if (stick) outPre.scrollTop = outPre.scrollHeight;
      }
      const m = /\[(exit (-?\d+)|signal \w+|timed out[^\]]*)\]\s*(?:\[hint\].*)?$/s.exec(text);
      outState.textContent = m ? m[1] : 'finished';
      outState.className = 'bd ' + (m && m[2] === '0' ? 'ok' : 'bad');
    } catch (e) {
      if (e.name === 'AbortError') { outState.textContent = 'stopped'; outState.className = 'bd n'; }
      else { outState.textContent = 'failed'; outState.className = 'bd bad'; outPre.textContent = (text ? text + '\n' : '') + e.message; }
    } finally { runAbort = null; stopBtn.hidden = true; }
  }

  /* ---------- command editor ---------- */
  function buildEditor() {
    const e = {};
    e.title = h('input', { type: 'text', maxlength: '80', autocomplete: 'off' });
    e.cwd = h('input', { type: 'text', placeholder: '/home/ubuntu (optional)', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
    e.gut = h('div', { class: 'ed-g', 'aria-hidden': 'true' }, '1');
    e.ta = h('textarea', { class: 'ed-t', wrap: 'off', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', placeholder: 'One command per line' });
    const sync = () => { e.gut.textContent = Array.from({ length: e.ta.value.split('\n').length }, (_, i) => i + 1).join('\n'); e.gut.scrollTop = e.ta.scrollTop; };
    e.sync = sync;
    e.ta.addEventListener('input', sync);
    e.ta.addEventListener('scroll', () => { e.gut.scrollTop = e.ta.scrollTop; });
    e.ta.addEventListener('keydown', ev => {
      if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
        ev.preventDefault(); e.ta.setRangeText('  ', e.ta.selectionStart, e.ta.selectionEnd, 'end'); sync();
      }
    });
    e.sudo = h('input', { type: 'checkbox' }); e.confirm = h('input', { type: 'checkbox' });
    e.mTerm = h('input', { type: 'radio', name: 'tm-mode', value: 'terminal' }); e.mOut = h('input', { type: 'radio', name: 'tm-mode', value: 'output' });
    e.timeout = h('input', { type: 'number', min: '5', max: '900', step: '5', class: 'ed-num' });
    e.timeoutWrap = h('label', { class: 'tm-timeout' }, 'Timeout (seconds)', e.timeout);
    const modeChange = () => { e.timeoutWrap.hidden = !e.mOut.checked; };
    e.mTerm.addEventListener('change', modeChange); e.mOut.addEventListener('change', modeChange); e.modeChange = modeChange;
    e.err = h('p', { class: 'sys-warn', hidden: true });
    e.h2 = h('h2');
    e.del = h('button', { type: 'button', class: 'sbtn danger', onclick: () => delCmd() }, 'Delete');
    e.up = h('button', { type: 'button', class: 'sbtn ghost', 'aria-label': 'Move up', onclick: () => moveCmd(-1) }, svg('up'));
    e.down = h('button', { type: 'button', class: 'sbtn ghost', 'aria-label': 'Move down', onclick: () => moveCmd(1) }, svg('down'));
    e.dlg = h('dialog', { class: 'cmddlg', 'aria-label': 'Edit command' },
      h('div', { class: 'ed-head' }, e.h2, h('button', { type: 'button', class: 'iconbtn sys-x', 'aria-label': 'Close', onclick: () => e.dlg.close() }, svg('x'))),
      h('div', { class: 'ed-body' },
        h('label', null, 'Title', e.title),
        h('label', null, 'Working directory', e.cwd),
        h('label', null, 'Command', h('div', { class: 'ed' }, e.gut, e.ta)),
        h('label', { class: 'chk' }, e.sudo, 'Run with sudo (adds sudo before each line)'),
        h('label', { class: 'chk' }, e.confirm, 'Ask Yes or No before running'),
        h('div', { class: 'tm-mode' }, h('span', null, 'Run mode'),
          h('label', { class: 'chk' }, e.mTerm, 'Type into the terminal (interactive, sudo can ask for a password)'),
          h('label', { class: 'chk' }, e.mOut, 'Run and show output (no password prompts, uses sudo -n)')),
        e.timeoutWrap, e.err),
      h('div', { class: 'ed-foot' }, e.del, e.up, e.down, h('span', { class: 'sp' }),
        h('button', { type: 'button', class: 'sbtn', onclick: () => e.dlg.close() }, 'Cancel'),
        h('button', { type: 'button', class: 'sbtn go-fill', onclick: () => saveCmd() }, 'Save command')));
    document.body.append(e.dlg);
    return e;
  }

  let editingId = null;
  function openEditor(c) {
    if (!ed) ed = buildEditor();
    editingId = c ? c.id : null;
    ed.h2.textContent = c ? 'Edit command' : 'New command';
    ed.title.value = c ? c.title : ''; ed.cwd.value = c ? c.cwd : ''; ed.ta.value = c ? c.command : '';
    ed.sudo.checked = c ? !!c.sudo : false; ed.confirm.checked = c ? c.confirm !== false : true;
    (c && c.mode === 'output' ? ed.mOut : ed.mTerm).checked = true;
    ed.timeout.value = c ? c.timeout || 120 : 120;
    ed.del.hidden = ed.up.hidden = ed.down.hidden = !c;
    ed.err.hidden = true; ed.sync(); ed.modeChange();
    ed.dlg.showModal(); ed.title.focus();
  }
  async function saveCmd() {
    const title = ed.title.value.trim(), command = ed.ta.value.replace(/\s+$/, '');
    if (!title) { ed.err.textContent = 'Enter a title.'; ed.err.hidden = false; return; }
    if (!command.trim()) { ed.err.textContent = 'Enter at least one command.'; ed.err.hidden = false; return; }
    const o = { id: editingId || uid(), title, command, cwd: ed.cwd.value.trim(), sudo: ed.sudo.checked, confirm: ed.confirm.checked,
      mode: ed.mOut.checked ? 'output' : 'terminal', timeout: Math.min(900, Math.max(5, parseInt(ed.timeout.value, 10) || 120)) };
    const before = cmds.slice();
    if (editingId) cmds = cmds.map(c => (c.id === editingId ? o : c)); else cmds.push(o);
    try { await saveCmds(); ed.dlg.close(); renderCmds(); }
    catch (e) { cmds = before; ed.err.textContent = 'Could not save: ' + e.message; ed.err.hidden = false; }
  }
  async function delCmd() {
    const c = cmds.find(x => x.id === editingId); if (!c) return;
    if (!(await ask(`Delete "${c.title}"?`, true))) return;
    const before = cmds.slice(); cmds = cmds.filter(x => x.id !== editingId);
    try { await saveCmds(); ed.dlg.close(); renderCmds(); }
    catch (e) { cmds = before; ed.err.textContent = 'Could not delete: ' + e.message; ed.err.hidden = false; }
  }
  async function moveCmd(dir) {
    const i = cmds.findIndex(x => x.id === editingId), j = i + dir;
    if (i < 0 || j < 0 || j >= cmds.length) return;
    const before = cmds.slice();
    [cmds[i], cmds[j]] = [cmds[j], cmds[i]];
    try { await saveCmds(); renderCmds(); }
    catch (e) { cmds = before; ed.err.textContent = 'Could not reorder: ' + e.message; ed.err.hidden = false; }
  }

  P.register('terminal', { title: 'Terminal', icon: 'terminal', create, onShow, onHide });
})();
