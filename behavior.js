const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chicken', 'suspicious_stew', 'chorus_fruit']);
const TIERS = ['netherite', 'diamond', 'iron', 'chainmail', 'stone', 'golden', 'leather', 'wooden'];
const rank = item => { const i = TIERS.findIndex(t => item.name.startsWith(t)); return i < 0 ? TIERS.length : i; };
const best = (bot, re) => bot.inventory.items().filter(i => re.test(i.name)).sort((a, b) => rank(a) - rank(b))[0];

// One loop owns all movement, so tasks can never fight each other.
function startBehavior(bot, entry, opts) {
  entry.order = null;
  let movements, busy = false, goalKey = '', home = null, nextWander = 0, nextAttack = 0, nextGear = 0;
  let lastPos = null, lastMoved = Date.now();
  const moves = entry.mode !== 'still';

  if (moves) {
    bot.loadPlugin(pathfinder);
    const m = movements = new Movements(bot);
    m.canDig = false;              // never damage the world
    m.allow1by1towers = false;
    m.scafoldingBlocks = [];
    m.maxDropDown = 3;
    m.liquidCost = 100;            // strongly prefer dry routes
    for (const name of ['lava', 'fire', 'cactus', 'magma_block', 'sweet_berry_bush']) {
      const b = bot.registry.blocksByName[name];
      if (b) m.blocksToAvoid.add(b.id);
    }
    bot.pathfinder.setMovements(m);
    bot.pathfinder.thinkTimeout = 3000;
  }

  const setGoal = (key, goal, dynamic = false) => {
    if (!moves || key === goalKey) return;
    goalKey = key;
    lastMoved = Date.now();
    bot.pathfinder.setGoal(goal, dynamic);
  };

  async function upkeep() {
    if (opts.autoeat && bot.food <= 14) {
      const food = bot.inventory.items().find(i => bot.registry.foodsByName[i.name] && !BAD_FOOD.has(i.name));
      if (food) { await bot.equip(food, 'hand'); await bot.consume(); return; }
    }
    if (!opts.autoarmor || Date.now() < nextGear) return;
    nextGear = Date.now() + 10000;
    for (const [slot, re] of [['head', /_helmet$/], ['torso', /_chestplate$/], ['legs', /_leggings$/], ['feet', /_boots$/]]) {
      const item = best(bot, re);
      const worn = bot.inventory.slots[bot.getEquipmentDestSlot(slot)];
      if (item && (!worn || rank(item) < rank(worn))) await bot.equip(item, slot);
    }
  }

  function findThreat() {
    const me = bot.entity.position;
    if (entry.mode === 'pvp') {
      // the only player ever attacked is the one chosen in the dashboard
      const name = Object.keys(bot.players).find(n => n.toLowerCase() === entry.target.toLowerCase());
      const t = name && bot.players[name].entity;
      if (t && t.position.distanceTo(me) < 32) return t;
    }
    if (!opts.defend) return null;
    return bot.nearestEntity(x => (x.type === 'hostile' || x.kind === 'Hostile mobs') &&
      !['enderman', 'zombified_piglin', 'piglin'].includes(x.name) && x.position.distanceTo(me) < 8);
  }

  async function fight(t) {
    const d = bot.entity.position.distanceTo(t.position);
    if (bot.health <= 8 || t.name === 'creeper') {
      setGoal('flee' + t.id, new goals.GoalInvert(new goals.GoalFollow(t, 12)), true);
      return;
    }
    setGoal('chase' + t.id, new goals.GoalFollow(t, 2), true);
    if (d > 3.2 || Date.now() < nextAttack) return;
    const weapon = best(bot, /_sword$/) || best(bot, /_axe$/);
    if (weapon && bot.heldItem?.type !== weapon.type) await bot.equip(weapon, 'hand');
    await bot.lookAt(t.position.offset(0, (t.height || 1.6) * 0.8, 0), true);
    bot.attack(t);
    nextAttack = Date.now() + (weapon?.name.endsWith('_axe') ? 1100 : 650) + Math.random() * 150;
  }

  async function idle() {
    const now = Date.now();
    if (/^(chase|flee|follow|stay|goto)/.test(goalKey)) { goalKey = ''; bot.pathfinder?.setGoal(null); }
    if (now < nextWander) return;
    nextWander = now + 4000 + Math.random() * 8000;
    if (opts.wander && moves && !bot.pathfinder.isMoving() && Math.random() < 0.55) {
      const base = entry.homePos || (home ||= bot.entity.position.clone());
      const x = base.x + (Math.random() - 0.5) * opts.radius, z = base.z + (Math.random() - 0.5) * opts.radius;
      setGoal(`walk${now}`, new goals.GoalNearXZ(x, z, 1));
    } else if (opts.idlelook && !bot.pathfinder?.isMoving()) {
      await bot.look(bot.entity.yaw + (Math.random() - 0.5) * 2.4, (Math.random() - 0.5) * 0.5);
    }
  }

  function obey(o) {
    if (o.type === 'stay') return setGoal('stay', null);
    if (o.type === 'follow') {
      const t = bot.players[o.name]?.entity;
      return t && setGoal('follow' + t.id, new goals.GoalFollow(t, 2), true);
    }
    if (bot.entity.position.distanceTo(o.pos) < 2.5) { entry.order = null; return; }
    setGoal(`goto${o.pos}`, new goals.GoalNear(o.pos.x, o.pos.y, o.pos.z, 1));
  }

  function checkStuck() {
    const p = bot.entity.position;
    if (!bot.pathfinder?.isMoving() || !lastPos || p.distanceTo(lastPos) > 0.6) {
      lastPos = p.clone(); lastMoved = Date.now();
    } else if (Date.now() - lastMoved > 6000) {
      bot.pathfinder.setGoal(null); goalKey = ''; nextWander = 0; lastMoved = Date.now();
    }
  }

  const timer = setInterval(async () => {
    if (busy || !bot.entity || bot.health <= 0) return;
    busy = true;
    try {
      const threat = moves && findThreat();
      if (movements) { movements.allowSprinting = opts.sprint; movements.allowParkour = opts.parkour; }
      if (threat) await fight(threat);
      else {
        await upkeep();
        if (moves && entry.order) obey(entry.order);
        else if (moves) await idle();
      }
      if (moves) checkStuck();
    } catch (err) { entry.lastError = `Behaviour: ${err.message}`; }
    finally { busy = false; }
  }, 250);

  const onDeath = () => { goalKey = ''; home = null; entry.order = null; bot.pathfinder?.setGoal(null); };
  bot.on('death', onDeath);
  return () => { clearInterval(timer); bot.removeListener('death', onDeath); };
}

module.exports = { startBehavior };
