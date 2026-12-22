const express = require('express');
const rateLimit = require('express-rate-limit');
const mineflayer = require('mineflayer');
const dns = require('dns').promises;
const net = require('net');
const fs = require('fs');
const crypto = require('node:crypto');
// Baileys versions may reference Node's crypto module as a global.
// Some hosting runtimes (especially Node 18 configurations) do not expose it.
// Set it before loading Baileys so pairing-code generation can use it.
if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.randomBytes !== 'function') {
  globalThis.crypto = crypto;
}
const path = require('path');
const pino = require('pino');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, Browsers } = require('@whiskeysockets/baileys');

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
  e.bot.on('playerJoined', player => {
    if (player && player.username && player.username !== e.username) {
      notifyWhatsApp(`👋 ${player.username} joined ${e.host}:${e.port}`);
    }
  });
  e.bot.on('playerLeft', player => {
    if (player && player.username && player.username !== e.username) {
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
    clearTimeout(e.behave);
    clearMovement(e);
    clearTimeout(e.stable);
    clearTimeout(e.watchdog);
    e.bot = null;
    scheduleReconnect(e);
  });
}

// ---------- player-like behavior and opt-in PvP ----------
// Keep movement commands short and mutually exclusive. Overlapping key timers
// previously allowed stale callbacks to release newer movement commands.
function clearMovement(e) {
  if (e.controlTimers) {
    for (const timer of e.controlTimers.values()) clearTimeout(timer);
    e.controlTimers.clear();
  }
  const b = e.bot;
  if (b) {
    for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
      try { b.setControlState(key, false); } catch {}
    }
  }
}

function holdMovement(e, key, ms) {
  const b = e.bot;
  if (!b || e.stopped) return;
  e.controlTimers ||= new Map();
  const previous = e.controlTimers.get(key);
  if (previous) clearTimeout(previous);
  try { b.setControlState(key, true); } catch { return; }
  const timer = setTimeout(() => {
    try { if (e.bot === b) b.setControlState(key, false); } catch {}
    e.controlTimers?.delete(key);
  }, ms);
  e.controlTimers.set(key, timer);
}

// Only walk into a space that is clear at feet/head height and has a solid
// block underneath. This avoids walking into walls and stepping off ledges.
function hasSafeStep(b) {
  if (!b?.entity?.position) return false;
  const pos = b.entity.position;
  const yaw = b.entity.yaw || 0;
  const dx = -Math.sin(yaw) * 0.8;
  const dz = Math.cos(yaw) * 0.8;
  const x = Math.floor(pos.x + dx);
  const z = Math.floor(pos.z + dz);
  const y = Math.floor(pos.y);
  const feet = b.blockAt({ x, y, z });
  const head = b.blockAt({ x, y: y + 1, z });
  const floor = b.blockAt({ x, y: y - 1, z });
  return !!feet && !!head && !!floor &&
    feet.boundingBox !== 'block' && head.boundingBox !== 'block' &&
    floor.boundingBox === 'block';
}

function humanStep(e) {
  const b = e.bot;
  if (!b || e.stopped || e.mode === 'still' || !b.entity) return;
  clearMovement(e);

  try {
    // Do not issue movement while airborne, during a respawn, or before the
    // server has completed the player's spawn state.
    if (b.entity.onGround === false) {
      e.behave = setTimeout(() => humanStep(e), 900);
      return;
    }

    if (e.mode === 'pvp') {
      const target = Object.values(b.players).find(p =>
        p.username && p.username.toLowerCase() === (e.target || '').toLowerCase() && p.entity);
      if (target?.entity) {
        const distance = b.entity.position.distanceTo(target.entity.position);
        Promise.resolve(b.lookAt(target.entity.position.offset(0, 1.2, 0), true)).catch(() => {});
        if (distance > 3.2 && hasSafeStep(b)) {
          holdMovement(e, 'forward', Math.min(450, Math.max(180, distance * 45)));
        } else if (distance <= 3.2) {
          try { b.attack(target.entity); } catch {}
        }
      } else {
        Promise.resolve(b.look(b.entity.yaw + (Math.random() - 0.5) * 1.2, 0)).catch(() => {});
      }
    } else {
      const r = Math.random();
      if (r < 0.28) {
        Promise.resolve(b.look(b.entity.yaw + (Math.random() - 0.5) * 2.4, 0)).catch(() => {});
      } else if (r < 0.76) {
        const home = e.home || (e.home = b.entity.position.clone());
        const distanceHome = b.entity.position.distanceTo(home);
        if (distanceHome > 8) {
          Promise.resolve(b.lookAt(home.offset(0, 1.2, 0), false)).catch(() => {});
        } else {
          Promise.resolve(b.look(b.entity.yaw + (Math.random() - 0.5) * 1.4, 0)).catch(() => {});
        }
        if (hasSafeStep(b)) holdMovement(e, 'forward', 350 + Math.random() * 650);
      } else if (r < 0.88) {
        try { b.swingArm('right'); } catch {}
      } else {
        try { b.setQuickBarSlot(Math.floor(Math.random() * 9)); } catch {}
      }
    }
  } catch (err) {
    e.lastError = `Movement paused: ${err.message}`;
    clearMovement(e);
  }
  e.behave = setTimeout(() => humanStep(e), 2200 + Math.random() * 3500);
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
  clearMovement(e);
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

async function notifyWhatsApp(message) {
  const sock = waSocket;
  if (!sock || waState !== 'connected' || !whatsappGroupConfigured()) return;
  try { await sock.sendMessage(CONFIG.WHATSAPP_GROUP_JID, { text: String(message).slice(0, 3500) }); }
  catch (err) { console.error('[WhatsApp] Notification failed:', err.message); }
}

function getOnlineBot() {
  return [...bots.values()].find(e => e.status === 'online' && e.bot);
}

async function handleWhatsAppMessage(message) {
  const remoteJid = message.key && message.key.remoteJid;
  if (!remoteJid || remoteJid !== CONFIG.WHATSAPP_GROUP_JID || message.key.fromMe) return;
  const content = message.message || {};
  const body = content.conversation || content.extendedTextMessage?.text ||
    content.imageMessage?.caption || content.videoMessage?.caption || '';
  const input = String(body).trim();
  if (!input.startsWith('!')) return;
  const [command, ...parts] = input.split(/\s+/);
  const arg = parts.join(' ').trim();
  const online = getOnlineBot();

  if (command === '!help') {
    await notifyWhatsApp('bsrealm commands:\n!status — Minecraft bot/server status\n!players — list online Minecraft players\n!say <message> — send chat into Minecraft\n!help — show this help');
  } else if (command === '!status') {
    const all = [...bots.values()];
    const summary = all.length ? all.map(e => `${e.host}:${e.port} — ${e.status} (${e.username})`).join('\n') : 'No Minecraft bots are configured.';
    await notifyWhatsApp(`📊 bsrealm status\n${summary}`);
  } else if (command === '!players') {
    if (!online) return notifyWhatsApp('No Minecraft bot is currently online.');
    const names = Object.keys(online.bot.players || {}).filter(name => name !== online.username).sort();
    await notifyWhatsApp(names.length ? `👥 Players on ${online.host}:${online.port} (${names.length}):\n${names.join(', ')}` : 'No other players are currently visible online.');
  } else if (command === '!say') {
    if (!arg) return notifyWhatsApp('Usage: !say <message>');
    if (!online) return notifyWhatsApp('No Minecraft bot is currently online.');
    try {
      online.bot.chat(arg.slice(0, 256));
      await notifyWhatsApp(`Sent to Minecraft as ${online.username}: ${arg.slice(0, 256)}`);
    } catch (err) { await notifyWhatsApp(`Could not send Minecraft chat: ${err.message}`); }
  }
}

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
    fs.mkdirSync(CONFIG.WHATSAPP_AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(CONFIG.WHATSAPP_AUTH_DIR);
    if (generation !== waGeneration) return;

    // WhatsApp periodically rejects Baileys' bundled Web client revision with HTTP 405.
    // Resolve the live WhatsApp Web revision for each new socket instead of using
    // the stale revision bundled in older Baileys releases.
    if (typeof fetchLatestWaWebVersion !== 'function') {
      throw new Error('This Baileys build does not provide fetchLatestWaWebVersion; install the pinned supported version.');
    }
    const waWeb = await fetchLatestWaWebVersion();
    if (generation !== waGeneration) return;
    if (!waWeb || !Array.isArray(waWeb.version) || waWeb.version.length !== 3) {
      throw new Error('Could not resolve a valid live WhatsApp Web version.');
    }
    console.log(`[WhatsApp] Using live WhatsApp Web version ${waWeb.version.join('.')}.`);

    const sock = makeWASocket({
      auth: state,
      version: waWeb.version,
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
        waLastError = `Pairing code request failed: ${err.message}`;
        waState = 'error';
        console.error('[WhatsApp]', waLastError);
        // Do not spin up another socket immediately; allow the current close/reconnect flow to settle.
      }
    };

    sock.ev.on('connection.update', update => {
      if (generation !== waGeneration || waSocket !== sock) return;
      const { connection, lastDisconnect } = update;
      if (connection === 'connecting') {
        if (!state.creds.registered && !pairingRequested && !waPairingTimer) {
          waPairingTimer = setTimeout(() => {
            waPairingTimer = null;
            requestPairingCode();
          }, 5000);
        }
      } else if (connection === 'open') {
        clearTimeout(waPairingTimer);
        waPairingTimer = null;
        waState = 'connected';
        waPairingCode = null;
        waLastError = null;
        waReconnectAttempts = 0;
        console.log('[WhatsApp] Connected. Select a notification group in the dashboard to enable group commands and notifications.');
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
        if (statusCode !== DisconnectReason.loggedOut) {
          waReconnectAttempts++;
          const delay = Math.min(5000 * (2 ** Math.min(waReconnectAttempts - 1, 4)), 60000);
          scheduleWhatsAppReconnect(generation, delay);
        } else {
          waState = 'logged_out';
          console.error('[WhatsApp] Session logged out. Re-pair from the dashboard; existing credentials were preserved.');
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
app.get('/version', (req, res) => res.send('bsrealm v11 running. Saving bots to: ' + DATA_FILE + (DATA_DIR === '.' ? ' (NOT persistent: add a volume)' : ' (persistent)')));
app.get('/api/config', (req, res) => res.json({ host: CONFIG.MC_HOST.startsWith('YOUR_') ? '' : CONFIG.MC_HOST, port: CONFIG.MC_PORT, username: CONFIG.BOT_USERNAME }));
app.get('/', (req, res) => {
  const f = path.join(__dirname, 'index.html');
  if (!fs.existsSync(f)) return res.status(500).send('index.html is missing. Upload it beside server.js.');
  res.sendFile(f);
});
app.use('/api', rateLimit({ windowMs: 60_000, limit: 30 }));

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
  CONFIG.WHATSAPP_PHONE_NUMBER = phoneNumber; CONFIG.WHATSAPP_GROUP_JID = groupJid;
  try { saveSettings(); } catch (err) { return res.status(500).json({ error: 'Could not save settings: ' + err.message }); }
  // Existing Minecraft bots keep their own host/port; these values apply to new bots.
  restartWhatsApp();
  res.json({ ok: true, message: 'Settings saved. WhatsApp is starting with the new settings.' });
});

// Pairing code is deliberately hidden unless the caller is authenticated with the dashboard password.
app.get('/api/whatsapp/status', (req, res) => {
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
  if (!username || !/^[A-Za-z0-9_]{3,16}$/.test(username)) username = CONFIG.BOT_USERNAME;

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

app.listen(PORT, '0.0.0.0', () => {
  console.log('Running on http://localhost:' + PORT);
  startWhatsApp();
});
