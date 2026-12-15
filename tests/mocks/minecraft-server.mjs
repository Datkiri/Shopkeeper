// ============================================================
// @minecraft/server  -  Sandbox Mock v1.0
// ============================================================

const _dynamicProperties = new Map();
const _scoreboardObjectives = new Map();
const _players = new Map();
const _scheduledTasks = [];
const _intervals = new Map();
const _timeouts = new Map();
let _intervalIdCounter = 0;
let _timeoutIdCounter = 0;
const _eventSubscriptions = { after: {}, before: {} };
let _entityIdCounter = 1000;
const _scriptEventHandlers = [];

export function processTick() {
  const now = Date.now();
  for (const [id, t] of _timeouts) {
    if (now >= t.fireAt) { _timeouts.delete(id); try { t.fn(); } catch(e) { console.error("[Sandbox] Timeout:", e); } }
  }
  for (const [id, iv] of _intervals) {
    if (now >= iv.nextFire) { iv.nextFire = now + iv.interval; try { iv.fn(); } catch(e) { console.error("[Sandbox] Interval:", e); } }
  }
}

export function flushEvents() {
  let iter = 0;
  while ((_timeouts.size > 0 || _scheduledTasks.length > 0) && iter < 1000) {
    iter++; const task = _scheduledTasks.shift();
    if (task) try { task(); } catch(e) { console.error("[Sandbox] Task:", e); }
    processTick();
  }
}

export function _resetSandbox() {
  _dynamicProperties.clear(); _scoreboardObjectives.clear(); _players.clear();
  _scheduledTasks.length = 0; _intervals.clear(); _timeouts.clear();
  _eventSubscriptions.after = {}; _eventSubscriptions.before = {};
  _scriptEventHandlers.length = 0; _intervalIdCounter = 0; _timeoutIdCounter = 0; _entityIdCounter = 1000;
  // Clear all dimension entity lists
  if (typeof world !== "undefined" && world._dimensions) {
    Object.values(world._dimensions).forEach(function(d) { d._entities = []; d._blocks.clear(); });
  }
}

export function _addPlayer(data) {
  const p = new Player(data.name, data); _players.set(data.name, p); return p;
}

export function _emitEvent(phase, name, data) {
  const subs = _eventSubscriptions[phase]?.[name];
  if (subs) { for (const fn of subs) { try { fn(data); } catch(e) { console.error("[Sandbox] Event:", e); } } }
}

export function _emitScriptEvent(id, message, sourceEntity) {
  for (const h of _scriptEventHandlers) { try { h({ id, message, sourceEntity }); } catch(e) {} }
}

export function _triggerWorldLoad() {
  _emitEvent("after", "worldLoad", { propertyRegistry: { registerWorldDynamicProperties: function() {} } });
}

export class Container {
  constructor(size = 27) { this.size = size; this._items = new Array(size).fill(null); }
  getItem(slot) { return (slot >= 0 && slot < this.size) ? this._items[slot] : null; }
  setItem(slot, item) { if (slot >= 0 && slot < this.size) this._items[slot] = item ? item.clone() : null; }
  addItem(item) {
    if (!item) return; let r = item.amount;
    for (let i = 0; i < this.size && r > 0; i++) {
      const e = this._items[i];
      if (e && e.typeId === item.typeId && e.amount < 64) { const a = Math.min(64 - e.amount, r); e.amount += a; r -= a; }
    }
    for (let i = 0; i < this.size && r > 0; i++) {
      if (!this._items[i]) { const c = item.clone(); c.amount = Math.min(r, 64); this._items[i] = c; r -= c.amount; }
    }
  }
}

export class ItemStack {
  constructor(typeId, amount = 1) {
    if (!typeId) throw new Error("ItemStack requires typeId");
    this.typeId = typeId; this.amount = amount; this.nameTag = null;
    this.maxAmount = 64; // real Bedrock ItemStack exposes maxAmount
    this.localizationKey = null; this._lore = []; this._components = {}; this._tags = [];
  }
  getComponent(id) { return this._components[id] || null; }
  getTags() { return [...this._tags]; }
  hasTag(t) { return this._tags.includes(t); }
  getLore() { return [...this._lore]; }
  setLore(l) { this._lore = l ? [...l] : []; }
  clone() {
    const c = new ItemStack(this.typeId, this.amount);
    c.nameTag = this.nameTag; c.localizationKey = this.localizationKey;
    c._lore = [...this._lore]; c._tags = [...this._tags];
    c._components = {};
    for (const [k, v] of Object.entries(this._components)) {
      if (v && typeof v.clone === "function") c._components[k] = v.clone();
      else c._components[k] = v;
    }
    return c;
  }
}

export class EnchantmentType { constructor(id) { this.id = id; } }
export class DurabilityComponent {
  constructor(item) { this.item = item; this.damage = 0; this.maxDurability = 250; }
  clone() { const c = new DurabilityComponent(this.item); c.damage = this.damage; c.maxDurability = this.maxDurability; return c; }
}
export class EnchantableComponent {
  constructor(item) { this.item = item; this._enchantments = []; }
  getEnchantments() { return this._enchantments.map(e => ({ type: new EnchantmentType(e.id), level: e.level })); }
  addEnchantment(e) { this._enchantments.push({ id: e.type.id, level: e.level }); }
}
export class InventoryComponent { constructor(item, size = 27) { this.item = item; this.container = new Container(size); } }
export class HealthComponent { constructor() { this.currentValue = 20; this.effectiveMax = 20; this.defaultMax = 20; } }

export class Entity {
  constructor(typeId, opts = {}) {
    this.id = "entity_" + (++_entityIdCounter); this.typeId = typeId;
    this.nameTag = opts.nameTag || null; this.location = opts.location || { x: 0, y: 0, z: 0 };
    this.dimension = opts.dimension || new Dimension("overworld");
    this._tags = opts.tags || []; this._components = {};
    this.isSneaking = false; this.isSprinting = false;
    this.isOnGround = true; this.isInWater = false;
    this.scoreboardIdentity = { displayName: this.nameTag || typeId, name: this.nameTag || typeId };
    this._entityDefinition = opts.entityDefinition || null;
    this._isDead = false;
    // Initialize components from definition if provided
    if (opts.entityDefinition && opts.entityDefinition.components) {
      this._initFromDefinition(opts.entityDefinition);
    }
  }
  _initFromDefinition(def) {
    const comps = def.components || {};
    // Health
    if (comps["minecraft:health"]) {
      this._components["minecraft:health"] = new EntityHealthComponent(this);
      this._components["minecraft:health"].currentValue = comps["minecraft:health"].value || 20;
      this._components["minecraft:health"].effectiveMax = comps["minecraft:health"].max || comps["minecraft:health"].value || 20;
      this._components["minecraft:health"].defaultMax = comps["minecraft:health"].max || 20;
    }
    // Movement
    if (comps["minecraft:movement"]) {
      const mc = new EntityMovementComponent();
      mc.value = comps["minecraft:movement"].value || 0.1;
      mc.current = mc.value;
      this._components["minecraft:movement"] = mc;
    }
    // Collision box
    if (comps["minecraft:collision_box"]) {
      const cb = new EntityCollisionBoxComponent();
      cb.width = comps["minecraft:collision_box"].width || 0.6;
      cb.height = comps["minecraft:collision_box"].height || 1.8;
      this._components["minecraft:collision_box"] = cb;
    }
    // Type family
    if (comps["minecraft:type_family"]) {
      const fam = new EntityFamilyComponent();
      fam.families = comps["minecraft:type_family"].family || [];
      this._components["minecraft:type_family"] = fam;
    }
    // Equipment
    if (comps["minecraft:equippable"] || comps["minecraft:equipment"]) {
      this._components["minecraft:equippable"] = new EntityEquippableComponent(this);
    }
    // Inventory
    if (comps["minecraft:inventory"]) {
      const size = comps["minecraft:inventory"].size || 5;
      this._components["minecraft:inventory"] = new EntityInventoryComponent(this, size);
    }
    // Nameable
    if (comps["minecraft:nameable"]) {
      const nc = new EntityNameableComponent();
      nc.alwaysShow = comps["minecraft:nameable"].alwaysShow || false;
      this._components["minecraft:nameable"] = nc;
    }
  }
  getComponent(id) {
    // Normalize component IDs
    if (id === "health" || id === "minecraft:health") {
      if (!this._components["minecraft:health"]) {
        this._components["minecraft:health"] = new EntityHealthComponent(this);
      }
      return this._components["minecraft:health"];
    }
    if (id === "equippable" || id === "minecraft:equippable") {
      if (!this._components["minecraft:equippable"]) {
        this._components["minecraft:equippable"] = new EntityEquippableComponent(this);
      }
      return this._components["minecraft:equippable"];
    }
    if (id === "inventory" || id === "minecraft:inventory") {
      if (!this._components["minecraft:inventory"]) {
        this._components["minecraft:inventory"] = new EntityInventoryComponent(this, 5);
      }
      return this._components["minecraft:inventory"];
    }
    if (id === "movement" || id === "minecraft:movement") {
      if (!this._components["minecraft:movement"]) {
        this._components["minecraft:movement"] = new EntityMovementComponent();
      }
      return this._components["minecraft:movement"];
    }
    if (id === "collision_box" || id === "minecraft:collision_box") {
      if (!this._components["minecraft:collision_box"]) {
        this._components["minecraft:collision_box"] = new EntityCollisionBoxComponent();
      }
      return this._components["minecraft:collision_box"];
    }
    if (id === "type_family" || id === "minecraft:type_family") {
      if (!this._components["minecraft:type_family"]) {
        this._components["minecraft:type_family"] = new EntityFamilyComponent();
      }
      return this._components["minecraft:type_family"];
    }
    if (id === "nameable" || id === "minecraft:nameable") {
      if (!this._components["minecraft:nameable"]) {
        this._components["minecraft:nameable"] = new EntityNameableComponent();
      }
      return this._components["minecraft:nameable"];
    }
    if (id === "leashable" || id === "minecraft:leashable") {
      if (!this._components["minecraft:leashable"]) {
        this._components["minecraft:leashable"] = new EntityLeashableComponent();
      }
      return this._components["minecraft:leashable"];
    }
    if (id === "tameable" || id === "minecraft:tameable") {
      if (!this._components["minecraft:tameable"]) {
        this._components["minecraft:tameable"] = new EntityTameableComponent();
      }
      return this._components["minecraft:tameable"];
    }
    return this._components[id] || null;
  }
  getTags() { return [...this._tags]; }
  hasTag(t) { return this._tags.includes(t); }
  addTag(t) { if (!this._tags.includes(t)) this._tags.push(t); }
  removeTag(t) { this._tags = this._tags.filter(x => x !== t); }
  kill() {
    if (this._isDead) return;
    this._isDead = true;
    const health = this.getComponent("minecraft:health");
    if (health) health.currentValue = 0;
    _emitEvent("after", "entityDie", {
      deadEntity: this,
      damageSource: new EntityDamageSource({ cause: "suicide" })
    });
    _emitEvent("before", "entityDie", { deadEntity: this });
  }
  isValid() { return !this._isDead; }
  isDead() { return this._isDead; }
  getComponentCount() { return Object.keys(this._components).length; }

  // Apply damage to this entity - fires events
  applyDamage(amount, options) {
    options = options || {};
    const cause = options.cause || "none";
    const damagingEntity = options.damagingEntity || null;
    const damagingProjectile = options.damagingProjectile || null;

    const health = this.getComponent("minecraft:health");
    if (!health || this._isDead) return false;

    // Fire before event (can cancel)
    const beforeEvent = { hurtEntity: this, damage: amount, cause: cause, damagingEntity: damagingEntity, cancel: false };
    _emitEvent("before", "entityHurt", beforeEvent);
    if (beforeEvent.cancel) return false;

    // Apply damage
    const oldHealth = health.currentValue;
    health.currentValue = Math.max(0, health.currentValue - amount);

    // Fire after event
    _emitEvent("after", "entityHurt", {
      hurtEntity: this,
      damage: amount,
      cause: cause,
      damagingEntity: damagingEntity,
      damagingProjectile: damagingProjectile,
      hadEffect: oldHealth !== health.currentValue
    });

    // Check death
    if (health.currentValue <= 0 && oldHealth > 0) {
      this._isDead = true;
      _emitEvent("after", "entityDie", {
        deadEntity: this,
        damageSource: new EntityDamageSource({ cause: cause, damagingEntity: damagingEntity })
      });
    }

    return true;
  }

  // Heal the entity
  heal(amount) {
    const health = this.getComponent("minecraft:health");
    if (!health || this._isDead) return false;
    health.currentValue = Math.min(health.effectiveMax, health.currentValue + amount);
    _emitEvent("after", "entityHeal", { entity: this, amount: amount });
    return true;
  }
}


export class Player extends Entity {
  constructor(name, opts = {}) {
    super("minecraft:player", opts); this.name = name; this.nameTag = opts.nameTag || name;
    this.scoreboardIdentity = { displayName: name, name };
    const inv = new Container(36); this._components["inventory"] = { container: inv }; this._inventory = inv;
    // Cursor inventory (minecraft:cursor_inventory) — item held on the mouse cursor.
    const self = this;
    this._cursor = new Container(1);
    this._cursorComp = {
      componentId: "minecraft:cursor_inventory",
      get item() { return self._cursor.getItem(0) ?? undefined; },
      clear() { self._cursor.setItem(0, undefined); },
    };
    this.location = opts.location || { x: 0, y: 64, z: 0 };
  }
  sendMessage(msg) {
    if (typeof msg === "string") { console.log("[MSG to " + this.name + "] " + msg); }
    else if (msg && msg.rawtext) { console.log("[MSG to " + this.name + "] " + msg.rawtext.map(t => t.translate || t.text || "").join("")); }
    else { console.log("[MSG to " + this.name + "] " + JSON.stringify(msg)); }
  }
  runCommand(cmd) { console.log("[CMD by " + this.name + "] " + cmd); return { successCount: 1 }; }
  getGameMode() { return "survival"; }
  getComponent(id) {
    if (id === "inventory" || id === "minecraft:inventory") return this._components["inventory"];
    if (id === "cursor_inventory" || id === "minecraft:cursor_inventory") return this._cursorComp;
    return super.getComponent(id);
  }
  addExperience(amount) { this._xp = (this._xp || 0) + amount; }
  getTotalXp() { return this._xp || 0; }
  getLevel() { return Math.floor((this._xp || 0) / 100); }
  playSound(soundName, options) { console.log("[Sound to " + this.name + "] " + soundName); }
  teleport(loc, opts) { this.location = { x: loc.x || 0, y: loc.y || 0, z: loc.z || 0 }; if (opts && opts.dimension) this.dimension = opts.dimension; }
  setGameMode(mode) { this._gameMode = mode; }
  getGameMode() { return this._gameMode || "survival"; }
  setRotation(rot) { this._xRot = rot.x || 0; this._yRot = rot.y || 0; }
  get rotation() { return { x: this._xRot || 0, y: this._yRot || 0 }; }
  get headLocation() { return { x: this.location.x, y: this.location.y + 1.6, z: this.location.z }; }
  get isOnGround() { return this._isOnGround !== false; }
  set isOnGround(v) { this._isOnGround = v; }
  get isInWater() { return this._isInWater || false; }
  set isInWater(v) { this._isInWater = v; }
  getVelocity() { return { x: 0, y: 0, z: 0 }; }
  setSpawnPoint(sp) { this._spawnPoint = sp; }
  getSpawnPoint() { return this._spawnPoint || null; }
  addEffect(typeId, duration, amplifier, showParticles) { if (!this._effects) this._effects = []; var e = new Effect(typeId, duration, amplifier, showParticles); this._effects.push(e); return e; }
  removeEffect(typeId) { if (!this._effects) return false; var l = this._effects.length; this._effects = this._effects.filter(function(x) { return x.typeId !== typeId; }); return this._effects.length < l; }
  getEffect(typeId) { return this._effects ? this._effects.find(function(x) { return x.typeId === typeId; }) : null; }

}


export class Block {
  constructor(dimension, pos) { this.dimension = dimension; this.location = pos; this.typeId = "minecraft:air"; this.permutation = { type: { id: "minecraft:air" } }; this._components = {}; }
  setType(type) { const id = typeof type === "string" ? type : (type?.id || "minecraft:air"); this.typeId = id; this.permutation = { type: { id } }; }
  setPermutation(p) { this.permutation = p; this.typeId = p?.type?.id || "minecraft:air"; }
  getComponent(id) {
    if (id === "minecraft:inventory") { if (!this._components[id]) this._components[id] = { container: new Container(27) }; return this._components[id]; }
    return this._components[id] || null;
  }
}
const _bt = { air: { id: "minecraft:air" }, chest: { id: "minecraft:chest" }, stone: { id: "minecraft:stone" }, dirt: { id: "minecraft:dirt" }, shulker_box: { id: "minecraft:shulker_box" } };
export class BlockTypes { static get(id) { return _bt[id] || { id: "minecraft:" + id }; } }
BlockTypes.air = _bt.air; BlockTypes.chest = _bt.chest; BlockTypes.stone = _bt.stone;
export class BlockPermutation { constructor(type) { this.type = type; } static resolve(typeId) { return new BlockPermutation({ id: typeId }); } clone() { return new BlockPermutation(this.type); } }

export class Dimension {
  constructor(id) { this.id = id; this._blocks = new Map(); this._entities = []; }
  getBlock(pos) {
    const key = pos.x + "," + pos.y + "," + pos.z;
    if (!this._blocks.has(key)) { this._blocks.set(key, new Block(this, { ...pos })); }
    return this._blocks.get(key);
  }
  getEntities(opts = {}) {
    let r = [...this._entities, ...Array.from(_players.values())];
    r = r.filter(e => { try { return typeof e.isDead === "function" ? !e.isDead() : true; } catch (_) { return true; } });
    if (opts.type) r = r.filter(e => e.typeId === opts.type);
    if (opts.tags) r = r.filter(e => opts.tags.some(t => e.hasTag(t)));
    return r;
  }
  spawnEntity(typeId, location) { const e = new Entity(typeId, { location, dimension: this }); this._entities.push(e); return e; }
  // Dropped items land in a sandbox list so tests can assert no item was lost.
  spawnItem(itemStack, location) {
    if (!this._droppedItems) this._droppedItems = [];
    this._droppedItems.push({ item: itemStack, location });
    return itemStack;
  }
  runCommand(cmd) { console.log("[DIM " + this.id + "] " + cmd); return { successCount: 1 }; }
}

export class ScoreboardObjective {
  constructor(id, displayName) { this.id = id; this.displayName = displayName; this._scores = new Map(); }
  getScore(target) { const k = typeof target === "object" ? (target.name || String(target)) : String(target); return this._scores.get(k) ?? 0; }
  setScore(target, score) { const k = typeof target === "object" ? (target.name || String(target)) : String(target); this._scores.set(k, score); }
  addScore(target, a) { const k = typeof target === "object" ? (target.name || String(target)) : String(target); this._scores.set(k, (this._scores.get(k) ?? 0) + a); }
  get entries() { return Array.from(this._scores.entries()).map(([n, s]) => ({ score: s, identifier: { displayName: n, name: n, type: "player" } })); }
}

class Scoreboard {
  getObjective(name) { return _scoreboardObjectives.get(name) || null; }
  addObjective(name, displayName) { if (_scoreboardObjectives.has(name)) throw new Error("Objective exists: " + name); const o = new ScoreboardObjective(name, displayName || name); _scoreboardObjectives.set(name, o); return o; }
  removeObjective(name) { _scoreboardObjectives.delete(name); }
}

class EventSignal {
  constructor(phase, eventName) { this.phase = phase; this.eventName = eventName; }
  subscribe(cb) { if (!_eventSubscriptions[this.phase][this.eventName]) _eventSubscriptions[this.phase][this.eventName] = []; _eventSubscriptions[this.phase][this.eventName].push(cb); }
  unsubscribe(cb) { if (_eventSubscriptions[this.phase][this.eventName]) _eventSubscriptions[this.phase][this.eventName] = _eventSubscriptions[this.phase][this.eventName].filter(f => f !== cb); }
}

class AfterEvents {
  get worldLoad() { return new EventSignal("after", "worldLoad"); }
  get playerLeave() { return new EventSignal("after", "playerLeave"); }
  get entityHurt() { return new EventSignal("after", "entityHurt"); }
  get entityDie() { return new EventSignal("after", "entityDie"); }
  get entityHeal() { return new EventSignal("after", "entityHeal"); }
  get entitySpawn() { return new EventSignal("after", "entitySpawn"); }
  get playerBreakBlock() { return new EventSignal("after", "playerBreakBlock"); }
  get playerInteractWithBlock() { return new EventSignal("after", "playerInteractWithBlock"); }
  get itemUse() { return new EventSignal("after", "itemUse"); }
}
class BeforeEvents {
  get entityHurt() { return new EventSignal("before", "entityHurt"); }
  get chatSend() { return new EventSignal("before", "chatSend"); }
  get playerBreakBlock() { return new EventSignal("before", "playerBreakBlock"); }
}

class SystemAfterEvents {
  get scriptEventReceive() { return { subscribe: h => _scriptEventHandlers.push(h), unsubscribe: h => { _scriptEventHandlers = _scriptEventHandlers.filter(x => x !== h); } }; }
}
class SystemBeforeEvents {
  get startup() { return { subscribe: h => _scheduledTasks.push(h) }; }
}

class System {
  constructor() { this.afterEvents = new SystemAfterEvents(); this.beforeEvents = new SystemBeforeEvents(); }
  run(cb) { _scheduledTasks.push(cb); }
  runTimeout(cb, ticks) { const id = ++_timeoutIdCounter; _timeouts.set(id, { fn: cb, fireAt: Date.now() + ticks * 50 }); return id; }
  runInterval(cb, ticks) { const id = ++_intervalIdCounter; _intervals.set(id, { fn: cb, interval: ticks * 50, nextFire: Date.now() + ticks * 50 }); return id; }
  clearRun(id) { _timeouts.delete(id); _intervals.delete(id); }
}

class World {
  get structureManager() {
    if (!this._structureManager) this._structureManager = new StructureManager();
    return this._structureManager;
  }
  constructor() { this.scoreboard = new Scoreboard(); this.afterEvents = new AfterEvents(); this.beforeEvents = new BeforeEvents(); this._dimensions = { overworld: new Dimension("overworld"), nether: new Dimension("nether"), the_end: new Dimension("the_end") }; }
  getDynamicProperty(key) { return _dynamicProperties.get(key); } // real Bedrock returns undefined when unset
  setDynamicProperty(key, value) { if (value === undefined || value === null) _dynamicProperties.delete(key); else _dynamicProperties.set(key, value); }
  getDynamicPropertyIds() { return Array.from(_dynamicProperties.keys()); }
  getDimension(id) { return this._dimensions[id] || this._dimensions["overworld"]; }
  getPlayers(opts) {
    let list = Array.from(_players.values());
    if (opts?.name) list = list.filter(p => p.name === opts.name);
    if (opts?.tags) list = list.filter(p => opts.tags.some(t => p.hasTag(t)));
    if (opts?.excludeTags) list = list.filter(p => !opts.excludeTags.some(t => p.hasTag(t)));
    return list;
  }
  sendMessage(msg) { if (typeof msg === "string") { console.log("[Broadcast] " + msg); } else if (msg?.rawtext) { console.log("[Broadcast] " + msg.rawtext.map(t => t.translate || t.text || "").join("")); } }
  getEntity(id) { for (const p of _players.values()) { if (p.id === id) return p; } for (const d of Object.values(this._dimensions)) { for (const e of d._entities) { if (e.id === id) return e; } } return undefined; }
}

export const Item = { create(typeId, amount = 1) { return new ItemStack(typeId, amount); } };
export const EquipmentSlot = { Mainhand: "mainhand", Offhand: "offhand", Head: "head", Chest: "chest", Legs: "legs", Feet: "feet" };
export const CommandPermissionLevel = { Any: "any", GameDirectors: "game_directors", Admin: "admin", Host: "host", Owner: "owner" };
export const CustomCommandParamType = { String: "string", Int: "int", Float: "float", Boolean: "boolean", Player: "player", Entity: "entity" };
export const GameMode = { Survival: "survival", Creative: "creative", Adventure: "adventure", Spectator: "spectator" };
export const DisplaySlotId = { BelowName: "belowname", List: "list", Sidebar: "sidebar" };
export const ObjectiveSortOrder = { Ascending: 0, Descending: 1 };
export const world = new World();
export const system = new System();

// ------------------------------------------------------------------
// Entity Components (enhanced)
// ------------------------------------------------------------------
export class EntityDamageSource {
  constructor(data = {}) {
    this.cause = data.cause || "none";
    this.damagingEntity = data.damagingEntity || null;
    this.damagingProjectile = data.damagingProjectile || null;
  }
}

export const EntityDamageCause = {
  None: "none",
  Contact: "contact",
  EntityAttack: "entity_attack",
  Projectile: "projectile",
  Suffocation: "suffocation",
  Fall: "fall",
  Fire: "fire",
  FireTick: "fire_tick",
  Lava: "lava",
  Drowning: "drowning",
  BlockExplosion: "block_explosion",
  EntityExplosion: "entity_explosion",
  Void: "void",
  Suicide: "suicide",
  Magma: "magma",
  Lightning: "lightning",
};

// Enhanced HealthComponent with events
export class EntityHealthComponent {
  constructor(entity) {
    this._entity = entity;
    this.currentValue = 20;
    this.effectiveMax = 20;
    this.defaultMax = 20;
  }
  resetToMaxValue() { this.currentValue = this.effectiveMax; }
  resetToMinValue() { this.currentValue = 0; }
  setCurrent(value) {
    const old = this.currentValue;
    this.currentValue = Math.max(0, Math.min(value, this.effectiveMax));
    if (this.currentValue <= 0 && old > 0) {
      // Emit entityDie
      _emitEvent("after", "entityDie", {
        deadEntity: this._entity,
        damageSource: new EntityDamageSource({ cause: "none" })
      });
    }
    return this.currentValue;
  }
  get damage() { return this.effectiveMax - this.currentValue; }
  set damage(val) { this.currentValue = Math.max(0, this.effectiveMax - val); if (this.currentValue <= 0) { _emitEvent("after", "entityDie", { deadEntity: this._entity, damageSource: new EntityDamageSource() }); } }
}

export class EntityMovementComponent {
  constructor() { this.value = 0.1; this.current = 0.1; }
}

export class EntityCollisionBoxComponent {
  constructor() { this.width = 0.6; this.height = 1.8; }
}

export class EntityFamilyComponent {
  constructor() { this.families = []; }
  addFamily(f) { if (!this.families.includes(f)) this.families.push(f); }
  removeFamily(f) { this.families = this.families.filter(x => x !== f); }
  hasFamily(f) { return this.families.includes(f); }
}

export class EntityEquippableComponent {
  constructor(entity) {
    this.entity = entity;
    this._items = {};
  }
  getEquipment(slot) { return this._items[slot] || null; }
  setEquipment(slot, item) { this._items[slot] = item ? item.clone() : null; }
  clearEquipment() { this._items = {}; }
}

export class EntityInventoryComponent {
  constructor(entity, size) {
    this.entity = entity;
    this.container = new Container(size || 5);
  }
}

export class EntityLeashableComponent {
  constructor() { this.leashHolder = null; }
  leash(holder) { this.leashHolder = holder; }
  unleash() { this.leashHolder = null; }
}

export class EntityTameableComponent {
  constructor() { this.tamed = false; this.owner = null; }
  tame(owner) { this.tamed = true; this.owner = owner; }
}

export class EntityNameableComponent {
  constructor() { this.name = null; this.alwaysShow = false; }
  setName(n, always) { this.name = n; this.alwaysShow = always || false; }
  getName() { return this.name; }
}

export class EntityRideableComponent {
  constructor() { this.rider = null; this.seats = []; }
  addRider(entity) { this.rider = entity; }
  removeRider() { this.rider = null; }
  getRider() { return this.rider; }
}

export class EntityAgeableComponent {
  constructor() { this.age = 0; this.growUpTime = 1200; }
  setAge(a) { this.age = a; }
  getAge() { return this.age; }
  isBaby() { return this.age < 0; }
  growUp() { this.age = 0; }
}


// ------------------------------------------------------------------
// StructureManager
// ------------------------------------------------------------------
export class StructureManager {
  constructor() { this._structures = new Map(); }
  createFromWorld(name, dim, from, to, saveMode) {
    const blocks = [];
    for (let x = from.x; x <= to.x; x++) {
      for (let y = from.y; y <= to.y; y++) {
        for (let z = from.z; z <= to.z; z++) {
          const block = dim.getBlock({ x, y, z });
          blocks.push({ location: { x: x - from.x, y: y - from.y, z: z - from.z }, typeId: block.typeId, permutation: block.permutation });
        }
      }
    }
    const struct = { name, size: { x: to.x - from.x + 1, y: to.y - from.y + 1, z: to.z - from.z + 1 }, blocks, saveMode: saveMode !== false };
    this._structures.set(name, struct); return struct;
  }
  get(name) { return this._structures.get(name) || null; }
  place(name, dim, loc) {
    const s = this._structures.get(name);
    if (!s) return false;
    for (const b of s.blocks) {
      const p = { x: loc.x + b.location.x, y: loc.y + b.location.y, z: loc.z + b.location.z };
      const wb = dim.getBlock(p);
      wb.setType(b.typeId);
      if (b.permutation) wb.permutation = b.permutation;
    }
    return true;
  }
  save(name, dim, from, to) { this.createFromWorld(name, dim, from, to, true); return true; }
  delete(name) { return this._structures.delete(name); }
  list() { return Array.from(this._structures.keys()); }
}


// ------------------------------------------------------------------
// Weather / Time
// ------------------------------------------------------------------
export class Weather {
  constructor() { this._rainLevel = 0; this._thunderLevel = 0; this._time = 6000; }
  get rainLevel() { return this._rainLevel; }
  set rainLevel(v) { this._rainLevel = Math.max(0, v); }
  get thunderLevel() { return this._thunderLevel; }
  set thunderLevel(v) { this._thunderLevel = Math.max(0, v); }
  reset() { this._rainLevel = 0; this._thunderLevel = 0; }
  setRain(d) { this._rainLevel = 1; }
  setThunder(d) { this._thunderLevel = 1; this._rainLevel = 1; }
}
export class TimeManager {
  constructor() { this._time = 6000; }
  get day() { return Math.floor(this._time / 24000); }
  get timeOfDay() { return this._time % 24000; }
  set timeOfDay(v) { this._time = (this.day * 24000) + (v % 24000); }
  addTick(v) { this._time = (this._time + v) % 2147483647; }
}


// ------------------------------------------------------------------
// BlockStateType / BlockStates
// ------------------------------------------------------------------
export class BlockStateType {
  constructor(id, values) { this.id = id; this.validValues = values || []; }
}
export class BlockStates {
  static get(name) {
    const map = {
      facing_direction: new BlockStateType("facing_direction", [0,1,2,3,4,5]),
      age: new BlockStateType("age", [0,1,2,3,4,5,6,7]),
      open: new BlockStateType("open", ["true","false"]),
      triggered: new BlockStateType("triggered", ["true","false"]),
      direction: new BlockStateType("direction", [0,1,2,3]),
      color: new BlockStateType("color", ["white","orange","magenta","light_blue","yellow","lime","pink","gray","silver","cyan","purple","blue","brown","green","red","black"]),
      wood_type: new BlockStateType("wood_type", ["oak","spruce","birch","jungle","acacia","dark_oak"]),
    };
    return map[name] || new BlockStateType(name, []);
  }
}


// ------------------------------------------------------------------
// GameRule / GameRules
// ------------------------------------------------------------------
export class GameRule {
  constructor(name, defaultValue) {
    this.name = name;
    this._value = defaultValue;
  }
  get value() { return this._value; }
  set value(v) { this._value = v; }
}

export const GameRules = {
  doDayLightCycle: new GameRule("doDayLightCycle", true),
  doWeatherCycle: new GameRule("doWeatherCycle", true),
  doEntityDrops: new GameRule("doEntityDrops", true),
  doFireTick: new GameRule("doFireTick", true),
  doMobLoot: new GameRule("doMobLoot", true),
  doMobSpawning: new GameRule("doMobSpawning", true),
  doTileDrops: new GameRule("doTileDrops", true),
  keepInventory: new GameRule("keepInventory", false),
  mobGriefing: new GameRule("mobGriefing", true),
  naturalRegeneration: new GameRule("naturalRegeneration", true),
  pvp: new GameRule("pvp", true),
  showCoordinates: new GameRule("showCoordinates", true),
  tntExplodes: new GameRule("tntExplodes", true),
};


export const Direction = { Down: 0, Up: 1, North: 2, South: 3, West: 4, East: 5 };
export const Difficulty = { Peaceful: 0, Easy: 1, Normal: 2, Hard: 3 };
export const TimeOfDay = { Day: 1000, Noon: 6000, Sunset: 12000, Night: 13000, Midnight: 18000, Sunrise: 23000 };
export const WeatherType = { Clear: "clear", Rain: "rain", Thunder: "thunder" };
export const MoonPhase = { NewMoon: 0, WaxingCrescent: 1, FirstQuarter: 2, WaxingGibbous: 3, FullMoon: 4, WaningGibbous: 5, LastQuarter: 6, WaningCrescent: 7 };
export const StructureRotation = { None: "none", Rotate90: "rotate_90", Rotate180: "rotate_180", Rotate270: "rotate_270" };
export const StructureMirrorAxis = { None: "none", X: "x", Z: "z", XZ: "xz" };
export const StructureSaveMode = { Memory: 0, Disk: 1 };
export const EasingType = { Linear: "linear", Spring: "spring", EaseIn: "ease_in", EaseOut: "ease_out", EaseInOut: "ease_in_out" };
export const EntityComponentTypes = { Health: "minecraft:health", Movement: "minecraft:movement" };
export const PlayerPermissionLevel = { Visitor: 0, Member: 1, Operator: 2, Custom: 3 };
export const ScoreboardIdentityType = { Entity: "entity", Player: "player", FakePlayer: "fakePlayer" };
export const ScriptEventSource = { Block: "block", Entity: "entity", Server: "server", Command: "command" };

export class EffectType {
  constructor(id) { this.id = id; }
  getName() { return this.id.replace("minecraft:", ""); }
}
export class EffectTypes {
  static getAll() { return []; }
  static get(name) {
    var map = { speed: "minecraft:speed", strength: "minecraft:strength", regeneration: "minecraft:regeneration" };
    return new EffectType(map[name] || ("minecraft:" + name));
  }
}
export class Effect {
  constructor(typeId, duration, amplifier, showParticles) {
    this.typeId = typeId; this.type = new EffectType(typeId);
    this.duration = duration || 0; this.amplifier = amplifier || 0;
  }
}

export class Camera {
  constructor(player) { this._player = player; }
  setCamera(preset, opts) {} fade(opts) {} clear() {}
}
export class ScreenDisplay {
  constructor(player) { this._title = null; this._actionBar = null; }
  setTitle(t, o) { this._title = t; } setActionBar(t) { this._actionBar = t; }
  clearTitle() { this._title = null; }
  isValid() { return true; }
}
export class CommandResult {
  constructor(d) { this.successCount = (d && d.successCount) || 0; }
}
export class ContainerSlot {
  constructor(container, slot) { this.container = container; this.slot = slot; }
  getItem() { return this.container.getItem(this.slot); }
  setItem(item) { this.container.setItem(this.slot, item); }
}
export class MolangVariableMap {
  constructor() { this._vars = {}; }
  setColor(k, c) { this._vars[k] = c; } setFloat(k, v) { this._vars[k] = v; }
  setVector3(k, v) { this._vars[k] = v; }
}
export class BlockVolumeBase {
  constructor() { this._blocks = []; }
  contains(loc) { return this._blocks.some(function(b) { return b.x === loc.x && b.y === loc.y && b.z === loc.z; }); }
}
export class BlockVolume extends BlockVolumeBase {
  constructor(from, to) {
    super(); this.from = from || {x:0,y:0,z:0}; this.to = to || {x:0,y:0,z:0};
    for (var x = this.from.x; x <= this.to.x; x++)
      for (var y = this.from.y; y <= this.to.y; y++)
        for (var z = this.from.z; z <= this.to.z; z++)
          this._blocks.push({x:x,y:y,z:z});
  }
}


export class ScoreboardIdentity {
  constructor(data) { this.displayName = (data && data.displayName) || ''; this.id = (data && data.id) || -1; this.type = (data && data.type) || 'player'; }
  getEntity() { return null; }
  isValid() { return true; }
}

export class ScoreboardScoreInfo {
  constructor(data) { this.participant = (data && data.participant) || null; this.score = (data && data.score) || 0; }
}

export class EntityType {
  constructor(id) { this.id = id; }
}

export class EntityTypes {
  static get(id) { return new EntityType(id); }
  static getAll() { return []; }
}

export class DimensionType {
  constructor(id) { this.id = id; }
}

export class DimensionTypes {
  static get(id) {
    var map = { overworld: 'minecraft:overworld', nether: 'minecraft:nether', the_end: 'minecraft:the_end' };
    return new DimensionType(map[id] || id);
  }
  static getAll() { return Object.values({ overworld: 'minecraft:overworld', nether: 'minecraft:nether', the_end: 'minecraft:the_end' }).map(function(x) { return new DimensionType(x); }); }
}

export class Trigger {
  constructor(eventName) { this.eventName = eventName; }
}

export class Structure {
  constructor(name) { this.id = name; this.name = name; }
  getIsValid() { return true; }
  save() { return true; }
}

export class CompoundBlockVolume {
  constructor() { this._volumes = []; }
  clear() { this._volumes = []; }
  add(volume) { this._volumes.push(volume); }
  remove(volume) { this._volumes = this._volumes.filter(function(v) { return v !== volume; }); }
  getCapacity() { return this._volumes.length; }
  isEmpty() { return this._volumes.length === 0; }
  isValid() { return true; }
}


export class BlockSignComponent {
  constructor(block) { this.block = block; this._text = ''; this._textOwner = ''; }
  getText() { return this._text; }
  setText(text) { this._text = text; }
  getTextRawText() { return { rawtext: [{ text: this._text }] }; }
  setTextRawText(rawtext) { this._text = rawtext ? (rawtext.rawtext || []).map(function(t) { return t.text || ''; }).join('') : ''; }
  getTextOwner() { return this._textOwner; }
  setTextOwner(owner) { this._textOwner = owner; }
  isValid() { return true; }
}

export class BlockPistonComponent {
  constructor(block) { this.block = block; this._isMoving = false; this._isExpanded = false; this._isRetracted = true; this._attachedBlocks = []; }
  get isMoving() { return this._isMoving; }
  get isExpanded() { return this._isExpanded; }
  get isRetracted() { return this._isRetracted; }
  getAttachedBlocks() { return this._attachedBlocks; }
  getAttachedBlockLocations() { return this._attachedBlocks.map(function(b) { return b.location; }); }
}

export class BlockFluidContainerComponent {
  constructor(block) { this.block = block; this._fluidType = 'empty'; }
  getFluidType() { return this._fluidType; }
  setFluidType(t) { this._fluidType = t; }
  getFillLevel() { return 0; }
  setFillLevel(l) {}
}

export class BlockMapColorComponent {
  constructor(block) { this.block = block; this.color = { r: 0, g: 0, b: 0, a: 1 }; }
}

export class BiomeType {
  constructor(id) { this.id = id; }
}

export class BiomeTypes {
  static get(id) {
    var map = { plains: 'minecraft:plains', desert: 'minecraft:desert', forest: 'minecraft:forest', ocean: 'minecraft:ocean' };
    return new BiomeType(map[id] || id);
  }
  static getAll() { return []; }
}

export class PotionDeliveryType {
  constructor(id) { this.id = id; }
}
export class PotionEffectType {
  constructor(id) { this.id = id; this.displayName = id.replace('minecraft:', ''); }
}
export class Potions {
  static getPotionType(potionId) { return new PotionEffectType(potionId); }
  static getAllPotionTypes() { return []; }
  static getPotionDeliveryMethod(deliveryId) { return new PotionDeliveryType(deliveryId); }
  static getAllPotionDeliveryMethods() { return []; }
}

export class BannerPattern {
  constructor(id) { this.id = id; }
}


// Event Signal classes
export class EntityHurtAfterEvent {
  constructor(data) { this.damage = (data && data.damage) || 0; this.cause = (data && data.cause) || 'none'; this.hurtEntity = (data && data.hurtEntity) || null; this.damagingEntity = (data && data.damagingEntity) || null; this.damagingProjectile = (data && data.damagingProjectile) || null; }
}
export class EntityHurtBeforeEvent {
  constructor(data) { this.damage = (data && data.damage) || 0; this.cause = (data && data.cause) || 'none'; this.hurtEntity = (data && data.hurtEntity) || null; this.damagingEntity = (data && data.damagingEntity) || null; this.cancel = false; }
}
export class EntityDieAfterEvent {
  constructor(data) { this.deadEntity = (data && data.deadEntity) || null; this.damageSource = (data && data.damageSource) || null; }
}
export class EntitySpawnAfterEvent {
  constructor(data) { this.entity = (data && data.entity) || null; this.dimension = (data && data.dimension) || null; this.location = (data && data.location) || null; }
}
export class EntityLoadAfterEvent {
  constructor(data) { this.entity = (data && data.entity) || null; }
}
export class EntityRemoveAfterEvent {
  constructor(data) { this.removedEntityId = (data && data.removedEntityId) || ''; }
}
export class EntityRemoveBeforeEvent {
  constructor(data) { this.removedEntity = (data && data.removedEntity) || null; this.cancel = false; }
}

export class PlayerJoinAfterEvent {
  constructor(data) { this.playerId = (data && data.playerId) || ''; this.playerName = (data && data.playerName) || ''; }
}
export class PlayerLeaveAfterEvent {
  constructor(data) { this.playerId = (data && data.playerId) || ''; this.playerName = (data && data.playerName) || ''; }
}
export class PlayerPlaceBlockAfterEvent {
  constructor(data) { this.player = (data && data.player) || null; this.block = (data && data.block) || null; this.location = (data && data.location) || null; }
}
export class PlayerBreakBlockAfterEvent {
  constructor(data) { this.player = (data && data.player) || null; this.block = (data && data.block) || null; this.location = (data && data.location) || null; }
}
export class PlayerSpawnAfterEvent {
  constructor(data) { this.player = (data && data.player) || null; this.initialSpawn = (data && data.initialSpawn) || false; this.location = (data && data.location) || null; }
}
export class PlayerInteractWithBlockAfterEvent {
  constructor(data) { this.player = (data && data.player) || null; this.block = (data && data.block) || null; this.location = (data && data.location) || null; this.itemStack = (data && data.itemStack) || null; }
}
export class PlayerInteractWithEntityAfterEvent {
  constructor(data) { this.player = (data && data.player) || null; this.target = (data && data.target) || null; this.itemStack = (data && data.itemStack) || null; }
}
export class ItemCompleteUseAfterEvent {
  constructor(data) { this.source = (data && data.source) || null; this.itemStack = (data && data.itemStack) || null; }
}
export class ItemReleaseUseAfterEvent {
  constructor(data) { this.source = (data && data.source) || null; this.itemStack = (data && data.itemStack) || null; }
}
export class ItemStartUseAfterEvent {
  constructor(data) { this.source = (data && data.source) || null; this.itemStack = (data && data.itemStack) || null; }
}
export class ItemStopUseAfterEvent {
  constructor(data) { this.source = (data && data.source) || null; this.itemStack = (data && data.itemStack) || null; }
}
export class ChatSendAfterEvent {
  constructor(data) { this.message = (data && data.message) || ''; this.sender = (data && data.sender) || null; }
}
export class ChatSendBeforeEvent {
  constructor(data) { this.message = (data && data.message) || ''; this.sender = (data && data.sender) || null; this.cancel = false; }
}
export class ButtonPushAfterEvent {
  constructor(data) { this.block = (data && data.block) || null; this.location = (data && data.location) || null; this.source = (data && data.source) || null; }
}
export class LeverActionAfterEvent {
  constructor(data) { this.block = (data && data.block) || null; this.location = (data && data.location) || null; this.isPowered = (data && data.isPowered) || false; this.source = (data && data.source) || null; }
}

export default { world, system, Item, ItemStack, Player, Entity, Container, Block, Dimension, BlockTypes, BlockPermutation, EquipmentSlot, CommandPermissionLevel, CustomCommandParamType, GameMode, DisplaySlotId, ObjectiveSortOrder, EntityDamageSource, EntityDamageCause, EntityHealthComponent, EntityMovementComponent, EntityCollisionBoxComponent, EntityFamilyComponent, EntityEquippableComponent, EntityInventoryComponent, EntityNameableComponent, EntityAgeableComponent, EntityLeashableComponent, EntityTameableComponent, EntityRideableComponent, StructureManager, Weather, TimeManager, BlockStateType, BlockStates, GameRule, GameRules, Direction, Difficulty, TimeOfDay, WeatherType, MoonPhase, StructureRotation, StructureMirrorAxis, StructureSaveMode, EasingType, EntityComponentTypes, PlayerPermissionLevel, ScoreboardIdentityType, ScriptEventSource, EffectType, EffectTypes, Effect, Camera, ScreenDisplay, CommandResult, ContainerSlot, MolangVariableMap, BlockVolumeBase, BlockVolume, ScoreboardIdentity, ScoreboardScoreInfo, EntityType, EntityTypes, DimensionType, DimensionTypes, Trigger, Structure, CompoundBlockVolume, BlockSignComponent, BlockPistonComponent, BlockFluidContainerComponent, BlockMapColorComponent, BiomeType, BiomeTypes, PotionDeliveryType, PotionEffectType, Potions, BannerPattern, EntityHurtAfterEvent, EntityHurtBeforeEvent, EntityDieAfterEvent, EntitySpawnAfterEvent, EntityLoadAfterEvent, EntityRemoveAfterEvent, EntityRemoveBeforeEvent, PlayerJoinAfterEvent, PlayerLeaveAfterEvent, PlayerPlaceBlockAfterEvent, PlayerBreakBlockAfterEvent, PlayerSpawnAfterEvent, PlayerInteractWithBlockAfterEvent, PlayerInteractWithEntityAfterEvent, ItemCompleteUseAfterEvent, ItemReleaseUseAfterEvent, ItemStartUseAfterEvent, ItemStopUseAfterEvent, ChatSendAfterEvent, ChatSendBeforeEvent, ButtonPushAfterEvent, LeverActionAfterEvent };






