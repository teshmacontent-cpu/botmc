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
  const out = [...bots.values()].map(({ id, owner, host, port, username, createdAt }) =>
    ({ id, owner, host, port, username, createdAt }));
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
  e.bot.once('login', () => { e.bot.physicsEnabled = false; });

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
    // arm swings alone did not stop the server's idle kick, so also run a harmless
    // command and switch hotbar slots. Chat/commands reset the idle timer on vanilla.
    let slot = 0;
    e.afk2 = setInterval(() => {
      try { e.bot.setQuickBarSlot(slot = (slot + 1) % 9); } catch {}
      try { e.bot.chat('/list'); } catch {}
    }, 120000);
  });
  e.bot.on('kicked', reason => { e.lastError = 'Kicked: ' + String(reason).slice(0, 200); });
  e.bot.on('error', err => { e.lastError = err.message; });
  e.bot.once('end', () => {
    clearInterval(e.afk);
    clearInterval(e.afk2);
    clearTimeout(e.stable);
    clearTimeout(e.watchdog);
    e.bot = null;
    scheduleReconnect(e);
  });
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
  clearTimeout(e.stable);
  clearTimeout(e.watchdog);
  try { e.bot && e.bot.quit(); } catch {}
  bots.delete(e.id);
  save();
}

function addBot({ id, owner, host, port, username, createdAt }) {
  const e = { id, owner, host, port, username, createdAt, status: 'connecting', attempts: 0, lastError: null, stopped: false };
  bots.set(id, e);
  connect(e);
  return e;
}

const view = e => ({
  id: e.id, host: e.host, port: e.port, username: e.username,
  status: e.status, since: e.since || null, lastError: e.lastError,
});

// ---------- API ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));
app.use(express.static(path.join(__dirname, 'public')));
// serve the page even if index.html was uploaded outside the public folder
app.get('/version', (req, res) => res.send('afk-bots v7 running. Saving bots to: ' + DATA_FILE + (DATA_DIR === '.' ? ' (NOT persistent: add a volume)' : ' (persistent)')));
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
  let { host, port, username } = req.body || {};
  host = String(host || '').trim().toLowerCase();
  port = parseInt(port || 25565, 10);

  if (!/^[a-z0-9.-]{3,253}$/.test(host)) return res.status(400).json({ error: 'Enter a valid server IP or domain.' });
  if (!(port >= 1 && port <= 65535)) return res.status(400).json({ error: 'Port must be 1–65535.' });
  if (!username || !/^[A-Za-z0-9_]{3,16}$/.test(username)) username = 'AFK_' + crypto.randomBytes(3).toString('hex');

  const mine = [...bots.values()].filter(b => b.owner === req.owner);
  if (mine.length >= MAX_BOTS_PER_OWNER) return res.status(429).json({ error: 'You already have a bot running. Stop it first.' });
  if (bots.size >= MAX_BOTS_TOTAL) return res.status(503).json({ error: 'The service is full right now.' });

  try { await assertPublic(host); }
  catch (e) { return res.status(400).json({ error: e.code === 'ENOTFOUND' ? 'Could not find that server.' : e.message }); }

  const e = addBot({ id: crypto.randomUUID(), owner: req.owner, host, port, username, createdAt: Date.now() });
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
