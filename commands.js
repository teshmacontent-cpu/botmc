const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');

module.exports = ({ bots, CONFIG, DATA_DIR, addBot, stop, save, saveSettings, send }) => {
  const FILE = path.join(DATA_DIR, 'control.json');
  const DEFAULTS = { wander: true, defend: true, autoeat: true, autoarmor: true, idlelook: true, sprint: true, parkour: true, joinalerts: true, deathalerts: true, healthalerts: true, chatrelay: false, greet: false, ingame: false, gap: 3, muteUntil: 0, autoreconnect: true, radius: 16 };
  const state = { admins: [], masters: [], locked: false, last: null, opts: { ...DEFAULTS } };
  try { const s = JSON.parse(fs.readFileSync(FILE, 'utf8')); Object.assign(state, s, { opts: { ...DEFAULTS, ...s.opts } }); } catch {}
  const opts = state.opts, born = Date.now(), C = {};
  let pending = null;
  const persist = () => fs.writeFileSync(FILE, JSON.stringify(state));
  const add = (cat, level, name, help, run) => { C[name] = { cat, level, help, run }; };

  const cur = () => [...bots.values()].find(e => e.status === 'online') || [...bots.values()][0];
  const live = () => { const e = cur(); if (e?.status !== 'online' || !e.bot?.entity) throw new Error('Bot is not online. Try !status or !start'); return e; };
  const bot = () => live().bot;
  const mobile = () => { const e = live(); if (e.mode === 'still') throw new Error('Bot is in still mode. Send !mode human first.'); return e; };
  const player = n => { const k = Object.keys(bot().players).find(x => x.toLowerCase() === String(n).toLowerCase()); if (!k) throw new Error('Player not found. Try !players'); return k; };
  const seen = n => { const t = bot().players[player(n)].entity; if (!t) throw new Error('That player is out of view.'); return t; };
  const item = q => { const i = q && bot().inventory.items().find(x => x.name.includes(q.toLowerCase())); if (!i) throw new Error('No such item. Try !inventory'); return i; };
  const at = p => `${Math.round(p.x)} ${Math.round(p.y)} ${Math.round(p.z)}`;
  const dur = ms => `${Math.floor(ms / 3600000)}h ${Math.floor(ms / 60000) % 60}m`;
  const num = j => String(j || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  const onoff = v => (v ? 'on' : 'off');
  const hostile = x => x.type === 'hostile' || x.kind === 'Hostile mobs';
  const near = filter => {
    const b = bot(), n = {};
    for (const x of Object.values(b.entities)) {
      if (x !== b.entity && filter(x) && x.position.distanceTo(b.entity.position) < 24) n[x.username || x.name] = (n[x.username || x.name] || 0) + 1;
    }
    return Object.entries(n).map(([k, v]) => `${k} ×${v}`).join('\n') || 'Nothing nearby.';
  };
  const pick = ({ owner, host, port, username, mode, target }) => ({ owner, host, port, username, mode, target });
  const launch = cfg => { addBot({ ...cfg, id: crypto.randomUUID(), createdAt: Date.now() }); save(); };
  const restart = (patch = {}) => {
    const e = cur();
    if (!e) { if (state.last) Object.assign(state.last, patch); persist(); return 'Saved. Send !start'; }
    const cfg = { ...pick(e), ...patch };
    stop(e);
    pending = setTimeout(() => { pending = null; launch(cfg); }, 3000);
    return '🔄 Restarting the bot…';
  };

  // ----- monitoring: anyone in the group -----
  const info = (name, help, run) => add('info', 0, name, help, run);
  info('help', '[info|move|act|admin|toggle|all]', ([c]) => c
    ? Object.entries(C).filter(([, v]) => c === 'all' || v.cat === c).map(([n, v]) => `!${n} ${v.help}`).join('\n') || 'No such group.'
    : `🤖 ${Object.keys(C).length} commands\n!help info\n!help move\n!help act\n!help admin\n!help toggle\n!help all`);
  info('ping', 'alive check', () => '🏓 pong');
  info('status', 'bot status', () => [...bots.values()].map(e => `📊 ${e.username} @ ${e.host}:${e.port}: ${e.status} (${e.mode})`).join('\n') || 'No bot running. !start');
  info('uptime', 'uptimes', () => `App ${dur(Date.now() - born)}` + (cur()?.status === 'online' ? ` · Bot ${dur(Date.now() - cur().since)}` : ''));
  info('server', 'server address', () => `${cur()?.host || CONFIG.MC_HOST}:${cur()?.port || CONFIG.MC_PORT} · version ${CONFIG.MC_VERSION || 'auto'}`);
  info('players', 'who is online', () => `👥 ${Object.keys(bot().players).join(', ')}`);
  info('count', 'player count', () => `👥 ${Object.keys(bot().players).length} online`);
  info('health', 'health', () => `❤️ ${Math.round(bot().health)}/20`);
  info('food', 'hunger', () => `🍗 ${bot().food}/20`);
  info('xp', 'level', () => `⭐ Level ${bot().experience.level}`);
  info('pos', 'coordinates', () => `📍 ${at(bot().entity.position)}`);
  info('dimension', 'world', () => `🌍 ${bot().game.dimension}`);
  info('gamemode', 'game mode', () => `🎮 ${bot().game.gameMode}`);
  info('time', 'day or night', () => `🕒 ${bot().time.timeOfDay < 13000 ? 'Day' : 'Night'} (${bot().time.timeOfDay})`);
  info('weather', 'rain', () => (bot().isRaining ? '🌧️ Raining' : '☀️ Clear'));
  info('latency', 'bot ping', () => `📶 ${bot().player?.ping ?? '?'} ms`);
  info('mcversion', 'game version', () => `Minecraft ${bot().version}`);
  info('inventory', 'items', () => bot().inventory.items().map(i => `${i.name} ×${i.count}`).join('\n') || 'Empty.');
  info('held', 'item in hand', () => `✋ ${bot().heldItem?.name || 'nothing'}`);
  info('gear', 'armour worn', () => ['head', 'torso', 'legs', 'feet'].map(s => `${s}: ${bot().inventory.slots[bot().getEquipmentDestSlot(s)]?.name || '-'}`).join('\n'));
  info('nearby', 'things around', () => near(() => true));
  info('mobs', 'hostiles around', () => near(hostile));
  info('where', '<player>', ([n]) => `📍 ${player(n)}: ${at(seen(n).position)}`);
  info('find', '<block>', ([n]) => {
    const id = bot().registry.blocksByName[n]?.id;
    if (id == null) return 'Unknown block. Example: !find oak_log';
    const b = bot().findBlock({ matching: id, maxDistance: 64 });
    return b ? `🔎 ${n} at ${at(b.position)}` : 'None nearby.';
  });
  info('order', 'current task', () => { const e = live(); return `Task: ${e.order?.type || 'free'} · mode ${e.mode}${e.target ? ` · target ${e.target}` : ''}`; });
  info('settings', 'all switches', () => Object.entries(opts).map(([k, v]) => `${k}: ${typeof v === 'boolean' ? onoff(v) : v}`).join('\n') + `\nlocked: ${onoff(state.locked)}`);
  info('error', 'last error', () => cur()?.lastError || 'No errors.');
  info('log', 'recent events', () => cur()?.events?.join('\n') || 'Nothing yet.');
  info('chatlog', 'recent game chat', () => cur()?.chat?.join('\n') || 'Nothing yet.');
  info('memory', 'app memory', () => `🧠 ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  info('whoami', 'your rank', (_, x) => ['Member', 'Admin', 'Owner'][x.level]);

  // ----- movement: admins -----
  const move = (name, help, run) => add('move', 1, name, help, run);
  const order = (o, reply) => { mobile().order = o; return reply; };
  move('follow', '<player>', ([n]) => order({ type: 'follow', name: player(n) }, `🚶 Following ${player(n)}`));
  move('come', '<player>', ([n]) => order({ type: 'goto', pos: seen(n).position.clone() }, '🏃 Coming'));
  move('goto', '<x> <y> <z>', a => {
    const [x, y, z] = a.map(Number);
    if (![x, y, z].every(Number.isFinite)) return 'Use !goto x y z';
    const p = mobile().bot.entity.position;
    return order({ type: 'goto', pos: p.offset(x - p.x, y - p.y, z - p.z) }, `🧭 Going to ${x} ${y} ${z}`);
  });
  move('stay', 'hold position', () => order({ type: 'stay' }, '🛑 Staying here'));
  move('free', 'roam again', () => order(null, '🕊️ Free to roam'));
  move('sethome', 'set home here', () => { const e = mobile(); e.homePos = e.bot.entity.position.clone(); return '🏠 Home set'; });
  move('home', 'walk home', () => (mobile().homePos ? order({ type: 'goto', pos: mobile().homePos }, '🏠 Heading home') : 'Use !sethome first'));
  move('radius', '<4-64> roam size', ([n]) => { if (!(n >= 4 && n <= 64)) return `Radius is ${opts.radius}`; opts.radius = Number(n); persist(); return `✅ Radius ${n}`; });
  move('look', '<player>', async ([n]) => { await bot().lookAt(seen(n).position.offset(0, 1.6, 0)); return '👀 Looking'; });
  move('jump', 'jump once', () => { const b = mobile().bot; b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 400); return '🦘 Jumped'; });
  move('sneak', 'on|off', ([v]) => { mobile().bot.setControlState('sneak', v === 'on'); return `Sneak ${onoff(v === 'on')}`; });

  // ----- actions -----
  const act = (name, help, run, level = 1) => add('act', level, name, help, run);
  act('say', '<text> in game chat', a => {
    const t = a.join(' ').replace(/^[/\s]+/, ''); // no slash commands through !say
    if (!t) return 'Use !say <text>';
    bot().chat(t.slice(0, 256));
    return '💬 Sent';
  }, 0);
  act('whisper', '<player> <text>', ([n, ...t]) => { bot().chat(`/msg ${player(n)} ${t.join(' ')}`.slice(0, 256)); return '🤫 Sent'; });
  act('attack', '<player> (PvP)', ([n]) => { const e = mobile(); e.target = player(n); e.mode = 'pvp'; e.order = null; save(); return `⚔️ Attacking ${e.target}`; });
  act('peace', 'stop PvP', () => { const e = mobile(); e.mode = 'human'; e.target = ''; save(); return '🕊️ PvP off'; });
  act('equip', '<item>', async ([n]) => { const i = item(n); await bot().equip(i, 'hand'); return `✋ ${i.name}`; });
  act('unequip', 'empty hand', async () => { await bot().unequip('hand'); return '✅ Hand emptied'; });
  act('drop', '<item>', async ([n]) => { const i = item(n); await bot().tossStack(i); return `🗑️ Dropped ${i.name}`; });
  act('dropall', 'drop everything', async () => { for (const i of bot().inventory.items()) await bot().tossStack(i); return '🗑️ Inventory emptied'; });
  act('eat', 'eat now', async () => {
    const b = bot(), f = b.inventory.items().find(i => b.registry.foodsByName[i.name]);
    if (!f) return 'No food.';
    await b.equip(f, 'hand'); await b.consume();
    return `🍗 Ate ${f.name}`;
  });
  act('sleep', 'use a nearby bed', async () => {
    const b = bot(), bed = b.findBlock({ matching: x => b.isABed(x), maxDistance: 4 });
    if (!bed) return 'No bed within 4 blocks.';
    await b.sleep(bed);
    return '😴 Sleeping';
  });
  act('wake', 'leave bed', async () => { await bot().wake(); return '🌅 Awake'; });
  act('swing', 'swing arm', () => { bot().swingArm('right'); return '👋'; });
  act('use', 'use held item', () => { const b = bot(); b.activateItem(); setTimeout(() => b.deactivateItem(), 1500); return '✅ Used'; });
  act('slot', '<1-9> hotbar', ([n]) => { if (!(n >= 1 && n <= 9)) return 'Use !slot 1-9'; bot().setQuickBarSlot(n - 1); return `✅ Slot ${n}`; });

  // ----- admin (level 2 = owner only) -----
  const admin = (name, help, run, level = 1) => add('admin', level, name, help, run);
  admin('start', 'start the bot', () => {
    if (cur() || pending) return 'Already running.';
    const cfg = state.last || { owner: 'whatsapp', host: CONFIG.MC_HOST, port: CONFIG.MC_PORT, username: CONFIG.BOT_USERNAME, mode: 'human', target: '' };
    if (cfg.host.startsWith('YOUR_')) return 'Set a server first: !setserver host port';
    launch(cfg);
    return '▶️ Starting…';
  });
  admin('stop', 'stop the bot', () => {
    if (pending) { clearTimeout(pending); pending = null; return '⏹️ Restart cancelled'; }
    const e = cur();
    if (!e) return 'No bot running.';
    state.last = pick(e); persist(); stop(e);
    return '⏹️ Stopped';
  });
  admin('restart', 'rejoin the server', () => restart());
  admin('mode', 'human|still', ([m]) => (['human', 'still'].includes(m) ? restart({ mode: m, target: '' }) : 'Use !mode human|still'));
  admin('rename', '<name> bot username', ([n]) => {
    if (!/^\w{3,16}$/.test(n || '')) return 'Use 3-16 letters, numbers or _';
    CONFIG.BOT_USERNAME = n; saveSettings();
    return restart({ username: n });
  });
  admin('setserver', '<host> [port]', ([h, p = 25565]) => {
    const port = Number(p);
    if (!/^[a-z0-9.-]{3,253}$/i.test(h || '') || !(port >= 1 && port <= 65535)) return 'Use !setserver host port';
    CONFIG.MC_HOST = h.toLowerCase(); CONFIG.MC_PORT = port; saveSettings();
    return restart({ host: CONFIG.MC_HOST, port });
  }, 2);
  admin('setversion', '<1.21.11|auto>', ([v]) => {
    if (!/^(auto|\d+(\.\d+){1,2})$/.test(v || '')) return 'Use !setversion 1.21.11 or auto';
    CONFIG.MC_VERSION = v === 'auto' ? '' : v; saveSettings();
    return restart();
  }, 2);
  admin('cmd', '<server command>', a => { if (!a.length) return 'Use !cmd time set day'; bot().chat(`/${a.join(' ').replace(/^\//, '')}`.slice(0, 256)); return '⚙️ Sent'; }, 2);
  admin('lock', 'on|off (admins only)', ([v]) => { if (v === 'on' || v === 'off') { state.locked = v === 'on'; persist(); } return `🔒 Lock is ${onoff(state.locked)}`; });
  admin('admins', 'list admins', () => state.admins.join('\n') || 'Only the owner.');
  admin('addadmin', '<number>', a => {
    const n = a.join('').replace(/\D/g, '');
    if (n.length < 8) return 'Use !addadmin 263771234567';
    if (!state.admins.includes(n)) state.admins.push(n);
    persist();
    return '✅ Admin added';
  }, 2);
  admin('deladmin', '<number>', a => { state.admins = state.admins.filter(x => x !== a.join('').replace(/\D/g, '')); persist(); return '✅ Removed'; }, 2);
  admin('setgroup', 'control from this group', (_, x) => { CONFIG.WHATSAPP_GROUP_JID = x.jid; saveSettings(); return '✅ This group now controls bsrealm'; }, 2);
  admin('reset', 'default switches', () => { Object.assign(opts, DEFAULTS); persist(); return '✅ Switches reset'; });
  admin('clearlog', 'clear logs', () => { const e = cur(); if (e) { e.events = []; e.chat = []; } return '🧹 Logs cleared'; });

  // ----- on/off switches -----
  const switches = { wander: 'roaming', defend: 'fight mobs', autoeat: 'eat when hungry', autoarmor: 'wear best armour', idlelook: 'look around', sprint: 'sprinting', parkour: 'gap jumps', joinalerts: 'join/leave alerts', deathalerts: 'death alerts', healthalerts: 'low health alerts', chatrelay: 'game chat to WhatsApp', greet: 'welcome players', autoreconnect: 'auto rejoin' };
  for (const [k, help] of Object.entries(switches)) {
    add('toggle', 1, k, `on|off ${help}`, ([v]) => {
      if (v !== 'on' && v !== 'off') return `${k} is ${onoff(opts[k])}`;
      opts[k] = v === 'on'; persist();
      return `✅ ${k} ${v}`;
    });
  }
  add('toggle', 1, 'quiet', 'all alerts off', () => { for (const k of ['joinalerts', 'deathalerts', 'healthalerts', 'chatrelay']) opts[k] = false; persist(); return '🔕 Quiet'; });

  admin('mute', '<minutes> silence alerts', ([m = 60]) => { opts.muteUntil = Date.now() + Math.min(Number(m) || 60, 1440) * 60000; persist(); return '🔇 Alerts muted'; });
  admin('unmute', 'alerts back on', () => { opts.muteUntil = 0; persist(); return '🔔 Alerts on'; });

  const get = () => ({ opts, masters: state.masters });
  const set = body => {
    for (const [k, v] of Object.entries(body.opts || {})) {
      if (typeof DEFAULTS[k] === 'boolean') opts[k] = v === true;
    }
    const clamp = (v, lo, hi, old) => (Number(v) ? Math.min(hi, Math.max(lo, Number(v))) : old);
    opts.radius = clamp(body.opts?.radius, 4, 64, opts.radius);
    opts.gap = clamp(body.opts?.gap, 2, 30, opts.gap);
    if (Array.isArray(body.masters)) state.masters = body.masters.map(x => String(x).trim().toLowerCase()).filter(x => /^\w{3,16}$/.test(x)).slice(0, 10);
    persist();
    return get();
  };

  function attach(e) {
    const b = e.bot;
    const note = t => { e.events = [...(e.events || []).slice(-14), `${new Date().toISOString().slice(11, 19)} ${t}`]; };
    let queue = [], timer = null, warned = 0;
    note('joined the server');
    let lastAsk = 0;
    const ask = async (user, text) => {
      if (!opts.ingame || user === e.username || !state.masters.includes(String(user).toLowerCase())) return;
      const name = String(text).startsWith('!') && text.slice(1).trim();
      const allowed = { come: [user], follow: [user], stay: [], free: [], pos: [], health: [], food: [], ping: [] };
      if (!Object.hasOwn(allowed, name) || Date.now() - lastAsk < 2000) return;
      lastAsk = Date.now();
      let reply;
      try { reply = await C[name].run(allowed[name], { level: 1 }); } catch (err) { reply = err.message; }
      b.chat(`/msg ${user} ${reply}`.slice(0, 256));
    };
    b.on('chat', ask);
    b.on('whisper', ask);
    b.on('messagestr', m => {
      e.chat = [...(e.chat || []).slice(-14), m];
      if (!opts.chatrelay) return;
      queue = [...queue.slice(-19), m];
      timer ||= setTimeout(() => { timer = null; send('💬 ' + queue.splice(0).join('\n')); }, 5000);
    });
    b.on('death', () => { note('died'); if (opts.deathalerts) send(`💀 ${e.username} died`); });
    b.on('health', () => {
      if (opts.healthalerts && b.health > 0 && b.health <= 6 && Date.now() - warned > 60000) { warned = Date.now(); send(`⚠️ Low health: ${Math.round(b.health)}/20`); }
    });
    b.on('kicked', r => note('kicked: ' + JSON.stringify(r).slice(0, 120)));
    b.on('end', r => note('disconnected: ' + r));
    b.on('playerJoined', p => { if (opts.greet && p.username !== e.username && Date.now() - e.since > 5000) b.chat(`Welcome, ${p.username}!`); });
  }

  const lastUse = new Map();
  async function handle({ key, message }) {
    const jid = key?.remoteJid;
    const m = message?.ephemeralMessage?.message || message || {};
    const body = String(m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '').trim();
    if (!jid || !body.startsWith('!')) return;
    const [head, ...args] = body.slice(1).trim().split(/\s+/);
    const name = head.toLowerCase();
    if (jid !== CONFIG.WHATSAPP_GROUP_JID && !(name === 'setgroup' && key.fromMe && jid.endsWith('@g.us'))) return;
    // fromMe is the linked phone itself, so that is the owner
    const level = key.fromMe ? 2 : [key.participant, key.participantAlt].some(j => j?.endsWith('@s.whatsapp.net') && state.admins.includes(num(j))) ? 1 : 0;
    if (state.locked && !level) return;
    const who = key.participant || jid;
    if (level < 2 && Date.now() - (lastUse.get(who) || 0) < 3000) return;
    lastUse.set(who, Date.now());
    const c = Object.hasOwn(C, name) && C[name];
    let reply;
    try {
      reply = !c ? 'Unknown command. Send !help' : level < c.level ? `⛔ ${c.level === 2 ? 'Owner' : 'Admins'} only.` : await c.run(args, { jid, level });
    } catch (err) { reply = '❌ ' + err.message; }
    await send(reply, true);
  }

  return { handle, attach, get, set, opts, commands: C };
};
