const express = require('express');
const rateLimit = require('express-rate-limit');
const mineflayer = require('mineflayer');
const dns = require('dns').promises;
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const MAX_BOTS_PER_OWNER = 1;   // raise if you want
const MAX_BOTS_TOTAL = 5;
// If a volume is mounted at /data (see README) bots are saved there and survive restarts.
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : '.');
const DATA_FILE = path.join(DATA_DIR, 'bots.json');

// never let one bad packet or bug crash the whole site
process.on('uncaughtException', err => console.error('Uncaught:', err && err.message));
process.on('unhandledRejection', err => console.error('Unhandled:', err && err.message));

const bots = new Map(); // id -> entry

// ---------- safety: never let users aim bots at private/internal addresses ----------
function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127);
  }
  const x = ip.toLowerCase();
  return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80');
}
async function assertPublic(host) {
  const results = await dns.lookup(host, { all: true });
  if (!results.length || results.some(r => isPrivate(r.address))) {
    throw new Error('That address is not a public server.');
  }
}

// ---------- persistence ----------
function save() {
  const out = [...bots.values()].map(({ id, owner, host, port, username, createdAt, mode }) =>
    ({ id, owner, host, port, username, createdAt, mode, target }));
  try {
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(out, null, 2));
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (err) { console.error('Could not save bots:', err.message); }
}

// ---------- bot lifecycle ----------
async function connect(e) {
  if (e.stopped) return;
  e.status = 'connecting';
  try {
    await assertPublic(e.host);
    e.bot = mineflayer.createBot({
      host: e.host,
      port: e.port,
      username: e.username,
      auth: 'offline',      // works on offline-mode (cracked) servers
      hideErrors: true,
      checkTimeoutInterval: 60000,
      viewDistance: 'tiny',   // load as few chunks as possible (saves memory on small hosts)
    });
  } catch (err) {
    e.lastError = err.message;
    return scheduleReconnect(e);
  }

  // watchdog: a hung connection attempt (e.g. server mid-restart) gets cut and retried
  clearTimeout(e.watchdog);
  e.watchdog = setTimeout(() => {
    if (e.status === 'connecting') { try { e.bot && e.bot.end(); } catch {} }
  }, 45000);

  // no physics = the bot never sends movement packets (some servers kick with
  // "Invalid move player packet received"). It just stands still.
  e.bot.once('login', () => { e.bot.physicsEnabled = e.mode !== 'still'; });

  e.bot.once('spawn', () => {
    clearTimeout(e.watchdog);
    e.status = 'online';
    e.since = Date.now();
    e.lastError = null;
    // only count the connection as stable after 60s online (avoids fast kick loops)
    e.stable = setTimeout(() => { e.attempts = 0; }, 60000);
    // arm swing every 20s counts as activity, so the idle-kick never fires
    e.afk = setInterval(() => {
      try { e.bot.swingArm('right'); } catch {}
    }, 20000);

    e.home = null;
    if (e.mode !== 'still') e.behave = setTimeout(() => humanStep(e), 2500);
  });
  e.bot.on('kicked', reason => {
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    e.lastError = 'Kicked: ' + text.slice(0, 200);
    // some servers reject the bot's walking packets: fall back to standing still
    if (e.mode !== 'still' && /invalid move/i.test(text)) {
      e.mode = 'still';
      e.lastError = 'The server rejected walking, so the bot switched to standing still.';
      save();
    }
  });
  e.bot.on('error', err => { e.lastError = err.message; });
  e.bot.once('end', () => {
    clearInterval(e.afk);
    clearInterval(e.afk2);
    clearTimeout(e.behave);
    clearTimeout(e.stable);
    clearTimeout(e.watchdog);
    e.bot = null;
    scheduleReconnect(e);
  });
}

// ---------- player-like behavior and opt-in PvP ----------
function humanStep(e) {
  const b = e.bot;
  if (!b || e.stopped || e.mode === 'still' || !b.entity) return;
  const hold = (key, ms) => {
    try { b.setControlState(key, true); } catch {}
    const timer = setTimeout(() => { try { b.setControlState(key, false); } catch {} }, ms);
    e.controlTimers ||= new Set();
    e.controlTimers.add(timer);
  };

  try {
    if (e.mode === 'pvp') {
      // Only attack the exact username selected by the bot owner.
      const target = Object.values(b.players).find(p =>
        p.username && p.username.toLowerCase() === (e.target || '').toLowerCase() && p.entity);
      if (target && target.entity) {
        const distance = b.entity.position.distanceTo(target.entity.position);
        Promise.resolve(b.lookAt(target.entity.position.offset(0, 1.2, 0), true)).catch(() => {});
        if (distance > 3.2) {
          hold('sprint', 900);
          hold('forward', Math.min(900, Math.max(250, distance * 100)));
        } else {
          try { b.setControlState('sprint', false); } catch {}
          try { b.attack(target.entity); } catch {}
          if (Math.random() < 0.35) hold('jump', 180);
          if (Math.random() < 0.2) hold('sneak', 250);
        }
      } else {
        Promise.resolve(b.look(b.entity.yaw + (Math.random() - 0.5) * 1.5, (Math.random() - 0.5) * 0.3)).catch(() => {});
      }
    } else {
      const r = Math.random();
      if (r < 0.22) {
        Promise.resolve(b.look(b.entity.yaw + (Math.random() - 0.5) * 2.8, (Math.random() - 0.5) * 0.55)).catch(() => {});
      } else if (r < 0.52) {
        const home = e.home || (e.home = b.entity.position.clone());
        const far = b.entity.position.distanceTo(home) > 9;
        const aim = far ? b.lookAt(home.offset(0, 1.4, 0), false) : b.look(b.entity.yaw + (Math.random() - 0.5) * 2.2, 0);
        Promise.resolve(aim).catch(() => {}).then(() => hold('forward', 650 + Math.random() * 1500));
      } else if (r < 0.68) {
        hold('sprint', 1200);
        hold('forward', 700 + Math.random() * 1100);
      } else if (r < 0.79) {
        hold('sneak', 700 + Math.random() * 1300);
        hold('forward', 300 + Math.random() * 500);
      } else if (r < 0.9) {
        hold('jump', 180);
      } else if (r < 0.96) {
        try { b.swingArm('right'); } catch {}
      } else {
        try { b.setQuickBarSlot(Math.floor(Math.random() * 9)); } catch {}
      }
    }
  } catch {}
  e.behave = setTimeout(() => humanStep(e), 1800 + Math.random() * 5200);
}

function scheduleReconnect(e) {
  if (e.stopped) return;
  e.status = 'reconnecting';
  e.attempts++;
  const delay = Math.min(5000 + e.attempts * 5000, 60000) + Math.random() * 3000; // 10s .. 60s
  e.timer = setTimeout(() => connect(e), delay);
}

function stop(e) {
  e.stopped = true;
  clearTimeout(e.timer);
  clearInterval(e.afk);
  clearInterval(e.afk2);
  clearTimeout(e.behave);
  if (e.controlTimers) for (const t of e.controlTimers) clearTimeout(t);
  clearTimeout(e.stable);
  clearTimeout(e.watchdog);
  try { e.bot && e.bot.quit(); } catch {}
  bots.delete(e.id);
  save();
}

function addBot({ id, owner, host, port, username, createdAt, mode, target }) {
  const e = { id, owner, host, port, username, createdAt, mode: ['human', 'pvp'].includes(mode) ? mode : 'still', target: String(target || ''), status: 'connecting', attempts: 0, lastError: null, stopped: false };
  bots.set(id, e);
  connect(e);
  return e;
}

const view = e => ({
  id: e.id, host: e.host, port: e.port, username: e.username, mode: e.mode, target: e.target || null,
  status: e.status, since: e.since || null, lastError: e.lastError,
});

// ---------- API ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));
app.use(express.static(path.join(__dirname, 'public')));
// serve the page even if index.html was uploaded outside the public folder
app.get('/version', (req, res) => res.send('bsrealm v10 running. Saving bots to: ' + DATA_FILE + (DATA_DIR === '.' ? ' (NOT persistent: add a volume)' : ' (persistent)')));
app.get('/', (req, res) => {
  const f = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(fs.existsSync);
  if (!f) return res.status(500).send('index.html is missing. Upload the public folder (with index.html inside) next to server.js.');
  res.sendFile(f);
});
app.use('/api', rateLimit({ windowMs: 60_000, limit: 30 }));

const owner = (req, res, next) => {
  const t = req.get('x-owner');
  if (!t || t.length < 16 || t.length > 64) return res.status(401).json({ error: 'Missing owner token.' });
  req.owner = crypto.createHash('sha256').update(t).digest('hex');
  next();
};

app.get('/api/bots', owner, (req, res) => {
  res.json([...bots.values()].filter(b => b.owner === req.owner).map(view));
});

app.post('/api/bots', owner, async (req, res) => {
  let { host, port, username, mode, target } = req.body || {};
  mode = ['human', 'pvp'].includes(mode) ? mode : 'still';
  target = String(target || '').trim();
  if (mode === 'pvp' && !/^[A-Za-z0-9_]{3,16}$/.test(target)) return res.status(400).json({ error: 'Enter the exact Minecraft username to spar with in PvP mode.' });
  host = String(host || '').trim().toLowerCase();
  port = parseInt(port || 25565, 10);

  if (!/^[a-z0-9.-]{3,253}$/.test(host)) return res.status(400).json({ error: 'Enter a valid server IP or domain.' });
  if (!(port >= 1 && port <= 65535)) return res.status(400).json({ error: 'Port must be 1–65535.' });
  if (!username || !/^[A-Za-z0-9_]{3,16}$/.test(username)) username = 'bsrealm';

  const mine = [...bots.values()].filter(b => b.owner === req.owner);
  if (mine.length >= MAX_BOTS_PER_OWNER) return res.status(429).json({ error: 'You already have a bot running. Stop it first.' });
  if (bots.size >= MAX_BOTS_TOTAL) return res.status(503).json({ error: 'The service is full right now.' });

  try { await assertPublic(host); }
  catch (e) { return res.status(400).json({ error: e.code === 'ENOTFOUND' ? 'Could not find that server.' : e.message }); }

  const e = addBot({ id: crypto.randomUUID(), owner: req.owner, host, port, username, createdAt: Date.now(), mode, target });
  save();
  res.status(201).json(view(e));
});

app.delete('/api/bots/:id', owner, (req, res) => {
  const e = bots.get(req.params.id);
  if (!e || e.owner !== req.owner) return res.status(404).json({ error: 'Bot not found.' });
  stop(e);
  res.json({ ok: true });
});

// ---------- restore bots after restart ----------
try {
  JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).forEach((b, i) => setTimeout(() => addBot(b), i * 3000));
  console.log('Restoring saved bots from ' + DATA_FILE);
} catch {}

app.listen(PORT, '0.0.0.0', () => console.log('Running on http://localhost:' + PORT));
