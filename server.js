const express = require('express');
const rateLimit = require('express-rate-limit');
const mineflayer = require('mineflayer');
const dns = require('dns').promises;
const net = require('net');
const fs = require('fs');
const crypto = require('node:crypto');
const path = require('path');
const { startBehavior } = require('./behavior');
const pino = require('pino');
let baileys; // loaded on first use, so a library error can't take down the dashboard

const explain = m => /SERVER_OFFLINE|version '-1'/.test(m)
  ? 'The server is offline or asleep. Start it from your hosting panel.'
  : /ECONNREFUSED/.test(m) ? `Nothing is listening on that port. Check it (usually 25565). (${m})`
  : /unsupported.*version|protocol version/i.test(m)
  ? `Your server's Minecraft version is too new for this bot (max 26.1). Add ViaVersion + ViaBackwards to the server. (${m})`
  : /unverified_username|verify username/i.test(m)
    ? 'The server is in online mode. It must allow offline (cracked) players.' : m;

// ---------- configuration: set these values as environment variables on Suga Cloud ----------
// Minecraft hosts/ports are still entered per bot in the dashboard; these are defaults/documentation.
const CONFIG = {
  MC_HOST: process.env.MC_HOST || 'YOUR_MINECRAFT_SERVER_IP',
  MC_PORT: Number(process.env.MC_PORT || 25565),
  MC_VERSION: process.env.MC_VERSION || '', // blank = Mineflayer auto-detects
  BOT_USERNAME: process.env.BOT_USERNAME || 'bsrealm',
  WHATSAPP_GROUP_JID: process.env.WHATSAPP_GROUP_JID || 'YOUR_GROUP_JID@g.us',
  WHATSAPP_PHONE_NUMBER: String(process.env.WHATSAPP_PHONE_NUMBER || '').replace(/\D/g, ''), // country code + number, digits only
  WHATSAPP_AUTH_DIR: process.env.WHATSAPP_AUTH_DIR || path.join(process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : '.'), 'auth_info_baileys'),
};

const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const MAX_BOTS_PER_OWNER = 1;   // raise if you want
const MAX_BOTS_TOTAL = 5;
// If a volume is mounted at /data (see README) bots are saved there and survive restarts.
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : '.');
const DATA_FILE = path.join(DATA_DIR, 'bots.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin_auth.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Dashboard settings override environment defaults and persist across restarts.
try {
  const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  for (const key of ['MC_HOST', 'MC_PORT', 'MC_VERSION', 'BOT_USERNAME', 'WHATSAPP_GROUP_JID', 'WHATSAPP_PHONE_NUMBER']) {
    if (saved[key] !== undefined) CONFIG[key] = key === 'MC_PORT' ? Number(saved[key]) : key === 'WHATSAPP_PHONE_NUMBER' ? String(saved[key]).replace(/\D/g, '') : saved[key];
  }
} catch {}

function saveSettings() {
  const safe = {
    MC_HOST: CONFIG.MC_HOST, MC_PORT: CONFIG.MC_PORT, MC_VERSION: CONFIG.MC_VERSION,
    BOT_USERNAME: CONFIG.BOT_USERNAME, WHATSAPP_GROUP_JID: CONFIG.WHATSAPP_GROUP_JID,
    WHATSAPP_PHONE_NUMBER: CONFIG.WHATSAPP_PHONE_NUMBER
  };
  fs.writeFileSync(SETTINGS_FILE + '.tmp', JSON.stringify(safe, null, 2));
  fs.renameSync(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
}

// never let one bad packet or bug crash the whole site
process.on('uncaughtException', err => console.error('Uncaught:', err && err.message));
process.on('unhandledRejection', err => console.error('Unhandled:', err && err.message));

const bots = new Map(); // id -> entry
const control = require('./commands')({ bots, CONFIG, DATA_DIR, addBot, stop, save, saveSettings, send: (m, reply) => notifyWhatsApp(m, reply) });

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
  const out = [...bots.values()].map(({ id, owner, host, port, username, createdAt, mode, target }) =>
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
    const info = await Promise.race([
      require('minecraft-protocol').ping({ host: e.host, port: e.port }).catch(err => { if (err.code === 'ECONNREFUSED') throw err; return null; }),
      new Promise(r => setTimeout(r, 8000, null)),
    ]);
    if (info?.version?.protocol < 0) throw new Error('SERVER_OFFLINE');
    if (e.stopped) return;
    e.bot = mineflayer.createBot({
      host: e.host,
      port: e.port,
      username: e.username,
      auth: 'offline',      // works on offline-mode (cracked) servers
      hideErrors: true,
      checkTimeoutInterval: 60000,
      viewDistance: 'tiny',   // load as few chunks as possible (saves memory on small hosts)
      ...(CONFIG.MC_VERSION ? { version: CONFIG.MC_VERSION } : {}),
    });
  } catch (err) {
    e.lastError = explain(err.message);
    console.log('[MC]', err.message);
    return scheduleReconnect(e);
  }

  // watchdog: a hung connection attempt (e.g. server mid-restart) gets cut and retried
  clearTimeout(e.watchdog);
  const attempt = e.bot;
  e.watchdog = setTimeout(() => {
    if (e.status !== 'connecting') return;
    try { attempt.end(); } catch {}
    // some failures never emit 'end', which left the bot "connecting" forever
    e.watchdog = setTimeout(() => {
      if (e.bot !== attempt || e.status !== 'connecting') return;
      attempt.removeAllListeners('end');
      e.bot = null;
      scheduleReconnect(e);
    }, 5000);
  }, 45000);

  // no physics = the bot never sends movement packets (some servers kick with
  // "Invalid move player packet received"). It just stands still.
  e.bot.once('login', () => { e.bot.physicsEnabled = e.mode !== 'still'; });

  e.bot.once('spawn', () => {
    clearTimeout(e.watchdog);
    e.status = 'online';
    e.wasOnline = true;
    notifyWhatsApp(`🟢 Minecraft server online\n${e.host}:${e.port} · bot ${e.username}`);
    e.since = Date.now();
    e.lastError = null;
    // only count the connection as stable after 60s online (avoids fast kick loops)
    e.stable = setTimeout(() => { e.attempts = 0; }, 60000);
    // arm swing every 20s counts as activity, so the idle-kick never fires
    e.afk = setInterval(() => {
      try { e.bot.swingArm('right'); } catch {}
    }, 20000);

    e.stopBehavior?.();
    e.stopBehavior = startBehavior(e.bot, e, control.opts);
    control.attach(e);
  });
  e.bot.on('kicked', reason => {
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    e.lastError = explain('Kicked: ' + text.slice(0, 200));
    console.log('[MC]', e.lastError);
    // some servers reject the bot's walking packets: fall back to standing still
    if (e.mode !== 'still' && /invalid move/i.test(text)) {
      e.mode = 'still';
      e.lastError = 'The server rejected walking, so the bot switched to standing still.';
      save();
    }
  });
  e.bot.on('error', err => { e.lastError = explain(err.message); console.log('[MC]', err.message); });
  e.bot.on('playerJoined', player => {
    if (control.opts.joinalerts && player?.username && player.username !== e.username && e.status === 'online' && Date.now() - e.since > 5000) {
      notifyWhatsApp(`👋 ${player.username} joined ${e.host}:${e.port}`);
    }
  });
  e.bot.on('playerLeft', player => {
    if (control.opts.joinalerts && player?.username && player.username !== e.username) {
      notifyWhatsApp(`🚪 ${player.username} left ${e.host}:${e.port}`);
    }
  });
  e.bot.once('end', () => {
    if (e.wasOnline) {
      notifyWhatsApp(`🔴 Minecraft server offline / bot disconnected\n${e.host}:${e.port} · bot ${e.username}`);
      e.wasOnline = false;
    }
    clearInterval(e.afk);
    clearInterval(e.afk2);
    e.stopBehavior?.();
    clearTimeout(e.stable);
    clearTimeout(e.watchdog);
    e.bot = null;
    scheduleReconnect(e);
  });
}

function scheduleReconnect(e) {
  if (e.stopped) return;
  if (!control.opts.autoreconnect) { e.status = 'offline'; return; }
  if (e.attempts >= 6) {
    e.status = 'offline';
    console.log('[MC] Gave up after 6 tries:', e.lastError);
    return;
  }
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
  e.stopBehavior?.();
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

// ---------- WhatsApp (Baileys) ----------
let waSocket = null;
let waState = 'disabled';
let waPairingCode = null;
let waLastError = null;
let waReconnectTimer = null;
let waPairingTimer = null;
let waStarting = false;
let waLinked = false, pairAskedAt = 0;
let waGeneration = 0;
let waReconnectAttempts = 0;
let waReconnectScheduled = false;
const waLogger = pino({ level: 'silent' });

function whatsappPhoneConfigured() {
  return CONFIG.WHATSAPP_PHONE_NUMBER.length >= 8;
}

function whatsappGroupConfigured() {
  return /^[0-9-]+@g\.us$/.test(CONFIG.WHATSAPP_GROUP_JID) && !CONFIG.WHATSAPP_GROUP_JID.startsWith('YOUR_');
}

function whatsappConfigured() {
  return whatsappPhoneConfigured() && whatsappGroupConfigured();
}

const outbox = [], recent = new Map();
let draining = false, pairWanted = false, pairBlockedUntil = 0;
// every WhatsApp message goes through one slow queue; repeated alerts are dropped for 5 minutes
async function notifyWhatsApp(message, isReply) {
  const text = String(message).slice(0, 6000);
  if (!isReply) {
    if (control.opts.muteUntil > Date.now() || Date.now() - (recent.get(text) || 0) < 300000) return;
    if (recent.size > 200) recent.clear();
    recent.set(text, Date.now());
  }
  if (outbox.length >= 10) return;
  outbox.push(text);
  if (draining) return;
  draining = true;
  while (outbox.length) {
    const next = outbox.shift();
    if (waSocket && waState === 'connected' && whatsappGroupConfigured()) {
      try { await waSocket.sendMessage(CONFIG.WHATSAPP_GROUP_JID, { text: next }); }
      catch (err) { console.error('[WhatsApp] Send failed:', err.message); }
      await new Promise(r => setTimeout(r, control.opts.gap * 1000));
    }
  }
  draining = false;
}

const handleWhatsAppMessage = m => control.handle(m);

function scheduleWhatsAppReconnect(generation, delay) {
  if (generation !== waGeneration || waReconnectScheduled || !whatsappPhoneConfigured()) return;
  waReconnectScheduled = true;
  clearTimeout(waReconnectTimer);
  waReconnectTimer = setTimeout(() => {
    if (generation !== waGeneration) return;
    waReconnectScheduled = false;
    startWhatsApp();
  }, delay);
}

async function startWhatsApp() {
  if (!whatsappPhoneConfigured()) {
    waState = 'not_configured';
    return;
  }
  // A live socket owns the connection. Never create a second one while it exists.
  if (waStarting || waSocket) return;
  waStarting = true;
  const generation = waGeneration;
  clearTimeout(waReconnectTimer);
  waReconnectScheduled = false;
  try {
    baileys ||= await import('@whiskeysockets/baileys');
    const { useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, Browsers } = baileys;
    const makeWASocket = typeof baileys.default === 'function' ? baileys.default : baileys.makeWASocket;
    fs.mkdirSync(CONFIG.WHATSAPP_AUTH_DIR, { recursive: true });
    let { state, saveCreds } = await useMultiFileAuthState(CONFIG.WHATSAPP_AUTH_DIR);
    waLinked = !!state.creds.account;
    // a half-finished pairing gets treated as a login and rejected, so start it clean
    if (state.creds.me && !state.creds.account) {
      fs.rmSync(path.join(CONFIG.WHATSAPP_AUTH_DIR, 'creds.json'), { force: true });
      ({ state, saveCreds } = await useMultiFileAuthState(CONFIG.WHATSAPP_AUTH_DIR));
    }
    if (generation !== waGeneration) return;

    const waWeb = await fetchLatestWaWebVersion?.().catch(() => null);
    if (generation !== waGeneration) return;

    const sock = makeWASocket({
      auth: state,
      ...(waWeb?.isLatest ? { version: waWeb.version } : {}),
      browser: Browsers.macOS('Chrome'),
      logger: waLogger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
    });
    waSocket = sock;
    waState = state.creds.registered ? 'connecting' : 'connecting';
    waLastError = null;
    waPairingCode = null;
    let closed = false;
    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (generation !== waGeneration || waSocket !== sock || type !== 'notify') return;
      for (const message of messages) {
        try { await handleWhatsAppMessage(message); }
        catch (err) { console.error('[WhatsApp] Command error:', err.message); }
      }
    });

    // Pairing codes are requested once per socket, after Baileys has begun connecting.
    const requestPairingCode = async () => {
      if (pairingRequested || state.creds.registered || generation !== waGeneration || waSocket !== sock || closed) return;
      pairingRequested = true;
      try {
        const code = await sock.requestPairingCode(CONFIG.WHATSAPP_PHONE_NUMBER);
        if (generation !== waGeneration || waSocket !== sock || closed) return;
        waPairingCode = String(code).replace(/\s+/g, '');
        waState = 'pairing_required';
        console.log('[WhatsApp] Pairing code generated. Retrieve it from the authenticated dashboard.');
      } catch (err) {
        if (generation !== waGeneration || waSocket !== sock || closed) return;
        if (/rate-overlimit|429/.test(err.message)) pairBlockedUntil = Date.now() + 3600000;
        waLastError = `Pairing code request failed: ${err.message}`;
        waState = 'error';
        console.error('[WhatsApp]', waLastError);
        // Do not spin up another socket immediately; allow the current close/reconnect flow to settle.
      }
    };

    sock.ev.on('connection.update', update => {
      if (generation !== waGeneration || waSocket !== sock) return;
      const { connection, lastDisconnect, qr } = update;
      if (qr && pairWanted) { pairWanted = false; requestPairingCode(); } // only when asked in the dashboard
      if (connection === 'open') {
        waState = 'connected';
        waPairingCode = null;
        waLastError = null;
        waReconnectAttempts = 0;
        console.log('[WhatsApp] Connected.');
      } else if (connection === 'close' && !closed) {
        closed = true;
        clearTimeout(waPairingTimer);
        waPairingTimer = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMessage = lastDisconnect?.error?.message || 'Connection closed without an error message';
        if (waSocket === sock) waSocket = null;
        waPairingCode = null;
        waState = statusCode === DisconnectReason.loggedOut ? 'logged_out' : 'reconnecting';
        waLastError = `${errorMessage}${statusCode ? ` (code ${statusCode})` : ''}`;
        console.error('[WhatsApp] Connection closed:', waLastError);
        if (!state.creds.account) { waState = 'not_paired'; return; } // never loop pairing attempts
        if (statusCode !== DisconnectReason.loggedOut) {
          waReconnectAttempts++;
          const delay = Math.min(5000 * (2 ** Math.min(waReconnectAttempts - 1, 4)), 60000);
          scheduleWhatsAppReconnect(generation, statusCode === DisconnectReason.connectionReplaced ? 60000 : delay);
        } else {
          waState = 'logged_out';
          try {
            fs.renameSync(CONFIG.WHATSAPP_AUTH_DIR, `${CONFIG.WHATSAPP_AUTH_DIR}.old-${Date.now()}`);
            scheduleWhatsAppReconnect(generation, 5000);
          } catch (err) { console.error('[WhatsApp] Could not set aside old session:', err.message); }
        }
      }
    });
  } catch (err) {
    if (generation === waGeneration) {
      waState = 'error';
      waLastError = err.message;
      console.error('[WhatsApp] Startup failed:', err.message);
      waReconnectAttempts++;
      scheduleWhatsAppReconnect(generation, Math.min(5000 * (2 ** Math.min(waReconnectAttempts - 1, 4)), 60000));
    }
  } finally {
    if (generation === waGeneration) waStarting = false;
  }
}

function restartWhatsApp() {
  // Invalidate all callbacks from the previous socket before closing it.
  waGeneration++;
  clearTimeout(waReconnectTimer);
  clearTimeout(waPairingTimer);
  waReconnectTimer = null;
  waPairingTimer = null;
  waReconnectScheduled = false;
  waPairingCode = null;
  waLastError = null;
  const oldSocket = waSocket;
  waSocket = null;
  waState = 'restarting';
  if (oldSocket) {
    try { oldSocket.end(new Error('WhatsApp settings changed')); } catch {}
  }
  waStarting = false;
  setTimeout(() => startWhatsApp(), 1200);
}

function validAdminToken(req) {
  const supplied = String(req.get('x-admin-token') || '');
  if (!supplied || !fs.existsSync(ADMIN_FILE)) return false;
  try {
    const saved = JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8'));
    const actual = crypto.scryptSync(supplied, Buffer.from(saved.salt, 'hex'), 64);
    const expected = Buffer.from(saved.hash, 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

function adminIsConfigured() {
  return fs.existsSync(ADMIN_FILE);
}

function createInitialAdminPassword(password) {
  if (adminIsConfigured()) throw new Error('Dashboard password is already set.');
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('Choose a password between 12 and 128 characters.');
  }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  const record = JSON.stringify({ salt: salt.toString('hex'), hash: hash.toString('hex'), createdAt: new Date().toISOString() }, null, 2);
  // wx makes first-time setup one-time even if two requests arrive together.
  fs.writeFileSync(ADMIN_FILE, record, { flag: 'wx', mode: 0o600 });
}

// ---------- API ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));

// serve the page even if index.html was uploaded outside the public folder
app.get('/version', (req, res) => res.send('bsrealm v15 running. Saving bots to: ' + DATA_FILE + (DATA_DIR === '.' ? ' (NOT persistent: add a volume)' : ' (persistent)')));
app.get('/api/config', (req, res) => res.json({ host: CONFIG.MC_HOST.startsWith('YOUR_') ? '' : CONFIG.MC_HOST, port: CONFIG.MC_PORT, username: CONFIG.BOT_USERNAME }));
app.get('/', (req, res) => {
  const f = path.join(__dirname, 'index.html');
  if (!fs.existsSync(f)) return res.status(500).send('index.html is missing. Upload it beside server.js.');
  res.sendFile(f);
});
app.use('/api', rateLimit({ windowMs: 60_000, limit: 120 }));
// failed password attempts are limited much more tightly
app.use('/api', rateLimit({ windowMs: 60_000, limit: 10, skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.statusCode !== 401 }));

// First-run dashboard password setup. The password is scrypt-hashed on disk;
// no Suga environment variable is required. Setup is permanently locked once created.
app.get('/api/admin/setup-status', (req, res) => {
  res.json({ configured: adminIsConfigured() });
});
app.post('/api/admin/setup', (req, res) => {
  if (adminIsConfigured()) return res.status(409).json({ error: 'Dashboard password has already been created. Sign in instead.' });
  try {
    createInitialAdminPassword(String((req.body || {}).password || ''));
    res.json({ ok: true, message: 'Dashboard password created. You are now signed in on this device.' });
  } catch (err) {
    const status = adminIsConfigured() ? 409 : 400;
    res.status(status).json({ error: err.message || 'Could not create dashboard password.' });
  }
});
app.post('/api/admin/login', (req, res) => {
  if (!adminIsConfigured()) return res.status(409).json({ error: 'Create your dashboard password first.' });
  const password = String((req.body || {}).password || '');
  if (!validAdminToken({ get: name => name.toLowerCase() === 'x-admin-token' ? password : '' })) {
    return res.status(401).json({ error: 'Incorrect password.' });
  }
  res.json({ ok: true });
});

// Settings are edited from the mobile-friendly dashboard. Admin password hashes live separately in admin_auth.json.
app.get('/api/settings', (req, res) => {
  if (!validAdminToken(req)) return res.status(401).json({ error: 'Invalid admin token.' });
  res.json({ host: CONFIG.MC_HOST.startsWith('YOUR_') ? '' : CONFIG.MC_HOST, port: CONFIG.MC_PORT, version: CONFIG.MC_VERSION, username: CONFIG.BOT_USERNAME, phoneNumber: CONFIG.WHATSAPP_PHONE_NUMBER, groupJid: CONFIG.WHATSAPP_GROUP_JID.startsWith('YOUR_') ? '' : CONFIG.WHATSAPP_GROUP_JID });
});

app.get('/api/whatsapp/groups', async (req, res) => {
  if (!validAdminToken(req)) return res.status(401).json({ error: 'Invalid admin token.' });
  if (!waSocket || waState !== 'connected') return res.status(409).json({ error: 'Connect WhatsApp first, then load your groups.' });
  try {
    const groups = await waSocket.groupFetchAllParticipating();
    res.json(Object.entries(groups || {}).map(([jid, group]) => ({ jid, subject: group.subject || jid })).sort((a, b) => a.subject.localeCompare(b.subject)));
  } catch (err) { res.status(500).json({ error: 'Could not load WhatsApp groups: ' + err.message }); }
});

app.post('/api/settings', (req, res) => {
  if (!validAdminToken(req)) return res.status(401).json({ error: 'Invalid admin token.' });
  const body = req.body || {};
  const host = String(body.host || '').trim().toLowerCase();
  const port = Number(body.port || 25565);
  const version = String(body.version || '').trim();
  const username = String(body.username || 'bsrealm').trim();
  const phoneNumber = String(body.phoneNumber || '').replace(/\D/g, '');
  const groupJid = String(body.groupJid || '').trim();
  if (!/^[a-z0-9.-]{3,253}$/.test(host)) return res.status(400).json({ error: 'Enter a valid public Minecraft IP or domain.' });
  if (!Number.isInteger(port) || port < 1 || port > 65535) return res.status(400).json({ error: 'Port must be between 1 and 65535.' });
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return res.status(400).json({ error: 'Minecraft bot username must be 3–16 letters, numbers or underscores.' });
  if (phoneNumber && phoneNumber.length < 8) return res.status(400).json({ error: 'Enter the WhatsApp phone number with country code, digits only.' });
  if (groupJid && !/^[0-9-]+@g\.us$/.test(groupJid)) return res.status(400).json({ error: 'Group JID should look like 123456789-123456789@g.us.' });
  CONFIG.MC_HOST = host; CONFIG.MC_PORT = port; CONFIG.MC_VERSION = version; CONFIG.BOT_USERNAME = username;
  const phoneChanged = phoneNumber !== CONFIG.WHATSAPP_PHONE_NUMBER;
  CONFIG.WHATSAPP_PHONE_NUMBER = phoneNumber; CONFIG.WHATSAPP_GROUP_JID = groupJid;
  try { saveSettings(); } catch (err) { return res.status(500).json({ error: 'Could not save settings: ' + err.message }); }
  // Existing Minecraft bots keep their own host/port; these values apply to new bots.
  if (phoneChanged || waState !== 'connected') restartWhatsApp();
  res.json({ ok: true, message: 'Settings saved. WhatsApp is starting with the new settings.' });
});

// Pairing code is deliberately hidden unless the caller is authenticated with the dashboard password.
app.get('/api/whatsapp/status', (req, res) => {
  // the status button asks for a code: at most one request every 3 minutes
  if (validAdminToken(req) && !waLinked && waState !== 'connected' && !waPairingCode && whatsappPhoneConfigured()) {
    if (Date.now() < pairBlockedUntil) waLastError = 'WhatsApp rate-limit: wait a few hours, then try again.';
    else if (Date.now() - pairAskedAt > 180000) { pairAskedAt = Date.now(); pairWanted = true; restartWhatsApp(); }
  }
  if (!validAdminToken(req)) return res.status(401).json({ error: 'Invalid admin token.' });
  res.json({ state: waState, pairingCode: waPairingCode, lastError: waLastError, configured: whatsappPhoneConfigured(), groupConfigured: whatsappGroupConfigured() });
});

const owner = (req, res, next) => {
  const t = req.get('x-owner');
  if (!t || t.length < 16 || t.length > 64) return res.status(401).json({ error: 'Missing owner token.' });
  req.owner = crypto.createHash('sha256').update(t).digest('hex');
  next();
};

app.get('/api/bots', owner, (req, res) => {
  res.json([...bots.values()].filter(b => [req.owner, 'whatsapp'].includes(b.owner)).map(view));
});

app.post('/api/bots', owner, async (req, res) => {
  if (!validAdminToken(req)) return res.status(401).json({ error: 'Scroll down to Dashboard setup, unlock with your password, then try again.' });
  let { host, port, username, mode, target } = req.body || {};
  mode = ['human', 'pvp'].includes(mode) ? mode : 'still';
  target = String(target || '').trim();
  if (mode === 'pvp' && !/^[A-Za-z0-9_]{3,16}$/.test(target)) return res.status(400).json({ error: 'Enter the exact Minecraft username to spar with in PvP mode.' });
  host = String(host || '').trim().toLowerCase();
  port = parseInt(port || 25565, 10);

  if (!/^[a-z0-9.-]{3,253}$/.test(host)) return res.status(400).json({ error: 'Enter a valid server IP or domain.' });
  if (!(port >= 1 && port <= 65535)) return res.status(400).json({ error: 'Port must be 1–65535.' });
  if (!username || !/^[A-Za-z0-9_]{3,16}$/.test(username)) username = CONFIG.BOT_USERNAME;

  const mine = [...bots.values()].filter(b => [req.owner, 'whatsapp'].includes(b.owner));
  if (mine.length >= MAX_BOTS_PER_OWNER) return res.status(429).json({ error: 'You already have a bot running. Stop it first.' });
  if (bots.size >= MAX_BOTS_TOTAL) return res.status(503).json({ error: 'The service is full right now.' });

  try { await assertPublic(host); }
  catch (e) { return res.status(400).json({ error: e.code === 'ENOTFOUND' ? 'Could not find that server.' : e.message }); }

  const e = addBot({ id: crypto.randomUUID(), owner: req.owner, host, port, username, createdAt: Date.now(), mode, target });
  save();
  res.status(201).json(view(e));
});

app.delete('/api/bots/:id', owner, (req, res) => {
  if (!validAdminToken(req)) return res.status(401).json({ error: 'Scroll down to Dashboard setup, unlock with your password, then try again.' });
  const e = bots.get(req.params.id);
  if (!e || ![req.owner, 'whatsapp'].includes(e.owner)) return res.status(404).json({ error: 'Bot not found.' });
  stop(e);
  res.json({ ok: true });
});

// ---------- restore bots after restart ----------
try {
  JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).forEach((b, i) => setTimeout(() => addBot(b), i * 3000));
  console.log('Restoring saved bots from ' + DATA_FILE);
} catch {}

app.get('/api/control', (req, res) => validAdminToken(req) ? res.json(control.get()) : res.status(401).json({ error: 'Unlock the dashboard first.' }));
app.post('/api/control', (req, res) => validAdminToken(req) ? res.json(control.set(req.body || {})) : res.status(401).json({ error: 'Unlock the dashboard first.' }));
app.listen(PORT, '0.0.0.0', () => {
  console.log('Running on http://localhost:' + PORT);
  startWhatsApp();
});
