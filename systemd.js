// awesome-hub: systemd service manager API (Linux only, no dependencies)
// Routes: GET /api/systemd/units  GET /api/systemd/logs  GET /api/systemd/info
//         POST /api/systemd/action  POST /api/systemd/pin
'use strict';
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

const UNIT_RE = /^[A-Za-z0-9:_.@-]{1,200}\.service$/;
const ACTIONS = new Set(['start', 'stop', 'restart', 'enable', 'disable']);
const SYSTEMCTL = fs.existsSync('/usr/bin/systemctl') ? '/usr/bin/systemctl' : 'systemctl';
const JOURNALCTL = fs.existsSync('/usr/bin/journalctl') ? '/usr/bin/journalctl' : 'journalctl';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const PIN = process.env.CONTROL_PIN || ''; // optional: set to require a PIN for start/stop/restart/enable/disable
const PROTECTED = new Set(['tailscaled.service', 'ssh.service', 'sshd.service', 'ssh@.service']);
const PROPS = ['Id', 'Description', 'LoadState', 'ActiveState', 'SubState', 'UnitFileState', 'MainPID', 'MemoryCurrent',
  'ActiveEnterTimestampMonotonic', 'NRestarts', 'WorkingDirectory', 'FragmentPath', 'ExecStart', 'User', 'Result'];
const ENV = { ...process.env, LC_ALL: 'C', SYSTEMD_COLORS: '0', SYSTEMD_PAGER: '' };

function run(cmd, args, { timeout = 8000 } = {}) {
  return new Promise(resolve => {
    let out = '', err = '', done = false, child;
    const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ code: -2, stdout: out, stderr: err + '\nTimed out' }); }, timeout);
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: ENV }); }
    catch (e) { return finish({ code: -1, stdout: '', stderr: e.message }); }
    child.stdout.on('data', d => { if (out.length < 2e6) out += d; });
    child.stderr.on('data', d => { if (err.length < 2e5) err += d; });
    child.on('error', e => finish({ code: -1, stdout: out, stderr: e.message }));
    child.on('close', code => finish({ code, stdout: out, stderr: err }));
  });
}

// The unit this hub runs under (null when started manually), read from the process's own cgroup.
function detectSelf() {
  try {
    const m = /\/([^/\n]+\.service)(?:\/|$)/m.exec(fs.readFileSync('/proc/self/cgroup', 'utf8'));
    return m ? m[1] : null;
  } catch { return null; }
}

module.exports = function createSystemd({ dataDir, send, readBody }) {
  const PINS_FILE = path.join(dataDir, 'systemd-pins.json');
  const selfUnit = detectSelf();
  const locks = new Set();
  const json = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Cache-Control': 'no-store' });

  const readPins = () => {
    try { const l = JSON.parse(fs.readFileSync(PINS_FILE, 'utf8')); return Array.isArray(l) ? l.filter(u => UNIT_RE.test(u)) : []; }
    catch { return []; }
  };
  const writePins = list => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(PINS_FILE + '.tmp', JSON.stringify(list, null, 2));
    fs.renameSync(PINS_FILE + '.tmp', PINS_FILE);
  };

  const pinOk = req => {
    if (!PIN) return true;
    const a = crypto.createHash('sha256').update(String(req.headers['x-control-pin'] || '')).digest();
    const b = crypto.createHash('sha256').update(PIN).digest();
    return crypto.timingSafeEqual(a, b);
  };

  const cleanName = s => {
    s = String(s || '').trim();
    return /\.service$/.test(s) ? s : s + '.service';
  };

  async function listNames() {
    const [a, b] = await Promise.all([
      run(SYSTEMCTL, ['list-units', '--type=service', '--all', '--no-legend', '--no-pager', '--plain']),
      run(SYSTEMCTL, ['list-unit-files', '--type=service', '--no-legend', '--no-pager', '--plain'])
    ]);
    if (a.code !== 0 && !a.stdout) throw new Error((a.stderr || 'systemctl failed').trim().slice(0, 300));
    const loaded = new Map();
    for (const line of a.stdout.split('\n')) {
      const t = line.replace(/^[^A-Za-z0-9]+/, '').trim().split(/\s+/);
      if (t.length < 4 || !UNIT_RE.test(t[0])) continue;
      loaded.set(t[0], { active: t[2], sub: t[3], description: t.slice(4).join(' ') });
    }
    const names = new Set(loaded.keys());
    for (const line of b.stdout.split('\n')) {
      const n = line.trim().split(/\s+/)[0];
      if (UNIT_RE.test(n || '')) names.add(n);
    }
    for (const n of [...names]) if (n.endsWith('@.service')) names.delete(n);
    return { names, loaded };
  }

  async function showBatch(names) {
    const out = new Map();
    for (let i = 0; i < names.length; i += 60) {
      const chunk = names.slice(i, i + 60);
      const r = await run(SYSTEMCTL, ['show', '--no-pager', '-p', PROPS.join(','), ...chunk], { timeout: 15000 });
      for (const block of r.stdout.split(/\n\s*\n/)) {
        const o = {};
        for (const line of block.split('\n')) {
          const k = line.indexOf('=');
          if (k > 0) o[line.slice(0, k)] = line.slice(k + 1);
        }
        if (o.Id) out.set(o.Id, o);
      }
    }
    return out;
  }

  async function units(scope) {
    const { names, loaded } = await listNames();
    const pins = readPins();
    const pinSet = new Set(pins);
    const pick = [];
    for (const n of names) {
      const st = (loaded.get(n) || {}).active || 'inactive';
      const inScope = scope === 'all' ||
        (scope === 'failed' ? st === 'failed' : ['active', 'activating', 'reloading'].includes(st));
      if (inScope || pinSet.has(n)) pick.push(n);
    }
    const props = await showBatch(pick);
    let bootSec = 0;
    try { bootSec = parseFloat(fs.readFileSync('/proc/uptime', 'utf8')); } catch {}
    const list = pick.map(n => {
      const p = props.get(n) || {}, l = loaded.get(n) || {};
      const active = p.ActiveState || l.active || 'inactive';
      const mem = /^\d+$/.test(p.MemoryCurrent || '') && p.MemoryCurrent !== '18446744073709551615' ? +p.MemoryCurrent : null;
      const ent = +p.ActiveEnterTimestampMonotonic || 0;
      const up = active === 'active' && ent > 0 && bootSec ? Math.max(0, Math.round(bootSec - ent / 1e6)) : null;
      const argv = /argv\[\]=(.*?) ;/.exec(p.ExecStart || '');
      return {
        unit: n, name: n.replace(/\.service$/, ''),
        description: p.Description || l.description || '',
        load: p.LoadState || '', active, sub: p.SubState || l.sub || '',
        enabled: p.UnitFileState || '',
        pid: +p.MainPID || 0, memory: mem, uptime: up, restarts: +p.NRestarts || 0,
        dir: (p.WorkingDirectory || '').replace(/^!/, ''), file: p.FragmentPath || '',
        exec: argv ? argv[1] : '', user: p.User || '', result: p.Result || '',
        pinned: pinSet.has(n), self: n === selfUnit, protected: PROTECTED.has(n)
      };
    });
    const rank = u => (u.active === 'failed' ? 0 : u.active === 'active' ? 1 : 2);
    list.sort((x, y) => (y.pinned - x.pinned) || (rank(x) - rank(y)) || x.name.localeCompare(y.name));
    return { units: list, total: names.size };
  }

  const sudoHint = msg => /password is required|not in the sudoers|may not run sudo|a terminal is required|no new privileges/i.test(msg)
    ? 'sudo is not set up for this user. Add a sudoers rule (see README: "Services panel"), and make sure the unit does not set NoNewPrivileges=yes.'
    : '';

  async function handle(req, res, p, query) {
    try {
      if (process.platform !== 'linux') return json(res, 501, { error: 'The services panel needs Linux with systemd.' });
      const route = p.replace(/\/+$/, '');

      if (route === '/api/systemd/info' && req.method === 'GET') {
        return json(res, 200, { ok: true, self: selfUnit, pinRequired: !!PIN, root: IS_ROOT, user: os.userInfo().username });
      }

      if (route === '/api/systemd/units' && req.method === 'GET') {
        const scope = ['active', 'failed', 'all'].includes(query.get('scope')) ? query.get('scope') : 'active';
        const r = await units(scope);
        return json(res, 200, { ...r, scope, self: selfUnit, pinRequired: !!PIN, root: IS_ROOT });
      }

      if (route === '/api/systemd/logs' && req.method === 'GET') {
        const unit = cleanName(query.get('unit'));
        if (!UNIT_RE.test(unit)) return json(res, 400, { error: 'Invalid unit name' });
        const n = Math.min(200, Math.max(10, parseInt(query.get('lines'), 10) || 60));
        const r = await run(JOURNALCTL, ['-u', unit, '-n', String(n), '--no-pager', '-o', 'short-iso'], { timeout: 10000 });
        const text = (r.stdout || '').trim();
        const warn = (r.stderr || '').trim();
        const hint = /insufficient permissions|not seeing messages/i.test(text + warn)
          ? 'No permission to read the journal. Run: sudo usermod -aG adm <user>, then restart this service.' : '';
        return json(res, 200, { unit, text, error: r.code !== 0 && !text ? (warn || 'journalctl failed').slice(0, 400) : '', hint });
      }

      if (route === '/api/systemd/pin' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 1e4)).toString() || '{}');
        const unit = cleanName(body.unit);
        if (!UNIT_RE.test(unit)) return json(res, 400, { error: 'Invalid unit name' });
        const set = new Set(readPins());
        if (body.pinned) { if (set.size >= 200) return json(res, 400, { error: 'Too many pinned services' }); set.add(unit); }
        else set.delete(unit);
        writePins([...set]);
        return json(res, 200, { ok: true, pinned: set.has(unit) });
      }

      if (route === '/api/systemd/action' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 1e4)).toString() || '{}');
        const unit = cleanName(body.unit), action = String(body.action || '');
        if (!UNIT_RE.test(unit) || !ACTIONS.has(action)) return json(res, 400, { error: 'Invalid unit or action' });
        if (!pinOk(req)) {
          await new Promise(r => setTimeout(r, 600));
          return json(res, 401, { error: 'PIN required or incorrect', pinRequired: true });
        }
        const base = IS_ROOT ? [SYSTEMCTL] : ['sudo', '-n', SYSTEMCTL];
        const isSelf = unit === selfUnit;

        // Stopping/restarting the hub itself: answer first, then queue the job without waiting.
        if (isSelf && (action === 'restart' || action === 'stop')) {
          json(res, 200, { ok: true, self: true, action });
          setTimeout(() => {
            try {
              spawn(base[0], [...base.slice(1), '--no-block', action, unit], { detached: true, stdio: 'ignore', env: ENV }).unref();
            } catch {}
          }, 300);
          return;
        }

        if (locks.has(unit)) return json(res, 409, { error: 'Another action on this service is still running' });
        locks.add(unit);
        try {
          const r = await run(base[0], [...base.slice(1), action, unit], { timeout: 60000 });
          if (r.code !== 0) {
            const msg = (r.stderr || r.stdout || 'Command failed').trim().slice(0, 500);
            return json(res, 500, { error: msg, hint: sudoHint(msg) });
          }
          return json(res, 200, { ok: true, action, unit });
        } finally { locks.delete(unit); }
      }

      return json(res, 404, { error: 'Not found' });
    } catch (e) {
      return json(res, e.status || 500, { error: e.message });
    }
  }

  return { handle };
};
