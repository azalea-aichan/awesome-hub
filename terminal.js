// awesome-hub: web terminal (WebSocket + pty) and saved custom commands.
// Needs CONTROL_PIN to be set. Routes:
//   GET  /api/term/info
//   GET/PUT /api/term/commands
//   POST /api/term/exec          (streams plain-text output of a saved command)
//   WS   /ws/terminal            (first message: {type:'auth', pin, session, cols, rows})
'use strict';
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

let pty = null;
for (const name of ['node-pty', '@homebridge/node-pty-prebuilt-multiarch']) {
  try { pty = require(name); break; } catch {}
}
let WebSocketServer = null;
try { WebSocketServer = require('ws').WebSocketServer; } catch {}

const PIN = process.env.CONTROL_PIN || '';
const MAX_SESSIONS = 5;
const IDLE_MS = 10 * 60 * 1000;      // keep a detached shell alive this long
const MAX_BUFFER = 200000;           // characters replayed when re-attaching
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const childEnv = () => { const e = { ...process.env }; delete e.CONTROL_PIN; return e; };

// Same sudo rules as the browser: prefix `sudo ` to each command line, and use `sudo -n` when no tty is available.
function procLines(cmd, nonInteractive) {
  let cont = false;
  return String(cmd.command || '').replace(/\r\n/g, '\n').split('\n').map(raw => {
    let l = raw.replace(/\s+$/, '');
    const wasCont = cont; cont = /\\$/.test(l);
    if (!l.trim() || l.trim().startsWith('#') || wasCont) return l;
    if (cmd.sudo && !/^\s*sudo(\s|$)/.test(l)) l = 'sudo ' + l;
    if (nonInteractive) l = l.replace(/^(\s*)sudo\s+(?!-n\b)/, '$1sudo -n ');
    return l;
  }).filter(l => l.trim());
}

module.exports = function createTerminal({ dataDir, send, readBody }) {
  const CMD_FILE = path.join(dataDir, 'commands.json');
  const sessions = new Map();
  const fails = new Map(); // ip -> {n, until}

  const json = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Cache-Control': 'no-store' });
  const ip = req => (req.socket && req.socket.remoteAddress) || '?';

  function blocked(addr) {
    const f = fails.get(addr);
    return !!(f && f.until > Date.now());
  }
  function recordFail(addr) {
    const f = fails.get(addr) || { n: 0, until: 0 };
    f.n++; if (f.n >= 8) { f.until = Date.now() + 10 * 60 * 1000; f.n = 0; }
    fails.set(addr, f);
  }
  function pinMatches(candidate) {
    const a = crypto.createHash('sha256').update(String(candidate || '')).digest();
    const b = crypto.createHash('sha256').update(PIN).digest();
    return crypto.timingSafeEqual(a, b);
  }

  // ---------- saved commands ----------
  function readCommands() {
    try { const l = JSON.parse(fs.readFileSync(CMD_FILE, 'utf8')); return Array.isArray(l) ? l : []; } catch { return []; }
  }
  function cleanCommands(list) {
    if (!Array.isArray(list) || list.length > 200) throw Object.assign(new Error('Invalid list'), { status: 400 });
    return list.map(c => {
      c = c || {};
      const cwd = str(c.cwd, 300);
      return {
        id: str(c.id, 40) || crypto.randomUUID(),
        title: str(c.title, 80) || 'Untitled',
        command: String(c.command || '').replace(/\r\n/g, '\n').slice(0, 20000),
        cwd: /^[^\0\r\n]*$/.test(cwd) ? cwd : '',
        sudo: c.sudo === true,
        confirm: c.confirm !== false,
        mode: c.mode === 'output' ? 'output' : 'terminal',
        timeout: Math.min(900, Math.max(5, parseInt(c.timeout, 10) || 120))
      };
    }).filter(c => c.command.trim());
  }
  function writeCommands(list) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(CMD_FILE + '.tmp', JSON.stringify(list, null, 2));
    fs.renameSync(CMD_FILE + '.tmp', CMD_FILE);
  }
  const resolveCwd = c => {
    let d = c.cwd || '';
    if (d === '~' || d.startsWith('~/')) d = path.join(os.homedir(), d.slice(1));
    try { if (d && fs.statSync(d).isDirectory()) return d; } catch {}
    return os.homedir();
  };

  // ---------- HTTP API ----------
  async function handle(req, res, p) {
    try {
      const route = p.replace(/\/+$/, '');
      if (route === '/api/term/info' && req.method === 'GET') {
        return json(res, 200, { enabled: !!PIN, pty: !!(pty && WebSocketServer), pinRequired: true });
      }
      if (!PIN) return json(res, 403, { error: 'The terminal is off. Set CONTROL_PIN to turn it on.', disabled: true });
      const addr = ip(req);
      if (blocked(addr)) return json(res, 429, { error: 'Too many wrong PINs. Try again in a few minutes.' });
      if (!pinMatches(req.headers['x-control-pin'])) {
        recordFail(addr);
        await new Promise(r => setTimeout(r, 600));
        return json(res, 401, { error: 'PIN required or incorrect', pinRequired: true });
      }

      if (route === '/api/term/commands' && req.method === 'GET') return json(res, 200, { commands: readCommands() });
      if (route === '/api/term/commands' && req.method === 'PUT') {
        const body = JSON.parse((await readBody(req, 2e6)).toString() || '{}');
        const list = cleanCommands(body.commands);
        writeCommands(list);
        return json(res, 200, { commands: list });
      }
      if (route === '/api/term/exec' && req.method === 'POST') return exec(req, res);
      return json(res, 404, { error: 'Not found' });
    } catch (e) {
      return json(res, e.status || 500, { error: e.message });
    }
  }

  async function exec(req, res) {
    const body = JSON.parse((await readBody(req, 1e4)).toString() || '{}');
    const cmd = readCommands().find(c => c.id === body.id);
    if (!cmd) return json(res, 404, { error: 'Command not found. Save it first.' });
    const script = procLines(cmd, true).join('\n');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    let child, finished = false, tail = '';
    const end = line => { if (!finished) { finished = true; clearTimeout(timer); res.end(line); } };
    const killTree = () => { try { child.kill('SIGTERM'); } catch {} setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000); };
    const timer = setTimeout(() => { res.write(`\n[timed out after ${cmd.timeout}s]`); killTree(); }, cmd.timeout * 1000);
    try { child = spawn('/bin/bash', ['-c', script], { cwd: resolveCwd(cmd), env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return end(`[could not start: ${e.message}]`); }
    const onData = d => { tail = (tail + d).slice(-600); if (!finished) res.write(d); };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('error', e => end(`\n[could not start: ${e.message}]`));
    child.on('close', (code, signal) => {
      let line = signal ? `\n[signal ${signal}]` : `\n[exit ${code}]`;
      if (/a password is required|a terminal is required/i.test(tail)) {
        line += '\n[hint] sudo cannot ask for a password in output mode. Use Terminal mode, or add a NOPASSWD sudoers rule for this command.';
      }
      end(line);
    });
    res.on('close', () => { if (!finished) { finished = true; clearTimeout(timer); killTree(); } });
  }

  // ---------- terminal sessions ----------
  function sendWs(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

  function scheduleIdle(s) {
    clearTimeout(s.idle);
    if (s.clients.size === 0) s.idle = setTimeout(() => destroy(s), IDLE_MS);
  }
  function destroy(s) {
    clearTimeout(s.idle);
    sessions.delete(s.id);
    for (const c of s.clients) { sendWs(c, { type: 'exit', code: -1 }); try { c.close(); } catch {} }
    try { s.p.kill(); } catch {}
  }
  function createSession(cols, rows) {
    const shell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/bash';
    const env = childEnv(); env.TERM = 'xterm-256color'; env.COLORTERM = 'truecolor';
    const p = pty.spawn(shell, ['-l'], { name: 'xterm-256color', cols, rows, cwd: os.homedir(), env });
    const s = { id: crypto.randomBytes(16).toString('hex'), p, buf: '', clients: new Set(), idle: null };
    p.onData(d => {
      s.buf = (s.buf + d).slice(-MAX_BUFFER);
      for (const c of s.clients) sendWs(c, { type: 'out', data: d });
    });
    p.onExit(({ exitCode }) => {
      clearTimeout(s.idle);
      sessions.delete(s.id);
      for (const c of s.clients) { sendWs(c, { type: 'exit', code: exitCode }); }
    });
    sessions.set(s.id, s);
    return s;
  }

  const clamp = (n, lo, hi, d) => { n = parseInt(n, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };

  function attach(server) {
    if (!WebSocketServer) return;
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
    server.on('upgrade', (req, socket, head) => {
      let pathname = '';
      try { pathname = new URL(req.url, 'http://x').pathname; } catch {}
      if (pathname !== '/ws/terminal') return;           // leave other upgrades alone
      const origin = req.headers.origin;
      let sameOrigin = true;
      if (origin) { try { sameOrigin = new URL(origin).host === req.headers.host; } catch { sameOrigin = false; } }
      if (!sameOrigin) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
      wss.handleUpgrade(req, socket, head, ws => onConnection(ws, req));
    });
    setInterval(() => { for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch {} } }, 25000).unref();
  }

  function onConnection(ws, req) {
    const addr = ip(req);
    let session = null, authed = false;
    ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
    const authTimer = setTimeout(() => { if (!authed) ws.close(); }, 10000);
    const fail = (message, extra = {}) => { sendWs(ws, { type: 'error', message, ...extra }); setTimeout(() => { try { ws.close(); } catch {} }, 300); };

    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (!authed) {
        if (m.type !== 'auth') return;
        if (!PIN) return fail('The terminal is off. Set CONTROL_PIN to turn it on.');
        if (blocked(addr)) return fail('Too many wrong PINs. Try again in a few minutes.');
        if (!pinMatches(m.pin)) { recordFail(addr); return setTimeout(() => fail('Wrong PIN', { badPin: true }), 600); }
        if (!pty) return fail('Terminal support is not installed on the server. Run "npm install" in the hub folder.');
        authed = true; clearTimeout(authTimer);
        const cols = clamp(m.cols, 10, 500, 80), rows = clamp(m.rows, 3, 200, 24);
        session = typeof m.session === 'string' ? sessions.get(m.session) : null;
        if (!session) {
          if (sessions.size >= MAX_SESSIONS) return fail('Too many open shells on the server.');
          try { session = createSession(cols, rows); } catch (e) { return fail('Could not start a shell: ' + e.message); }
        } else { try { session.p.resize(cols, rows); } catch {} }
        clearTimeout(session.idle);
        session.clients.add(ws);
        sendWs(ws, { type: 'ready', session: session.id });
        if (session.buf) sendWs(ws, { type: 'out', data: session.buf, replay: true });
        return;
      }
      if (!session) return;
      if (m.type === 'input' && typeof m.data === 'string') { try { session.p.write(m.data); } catch {} }
      else if (m.type === 'resize') { try { session.p.resize(clamp(m.cols, 10, 500, 80), clamp(m.rows, 3, 200, 24)); } catch {} }
      else if (m.type === 'kill') destroy(session);
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      if (session) { session.clients.delete(ws); if (sessions.has(session.id)) scheduleIdle(session); }
    });
    ws.on('error', () => {});
  }

  return { handle, attach };
};
