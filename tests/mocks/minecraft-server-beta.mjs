// Beta mock: base @minecraft/server plus the VirtualContainer API from
// @minecraft/server 2.13.0-beta (Bedrock 1.26.70 preview).
//
// Reproduces RESTRICTED-EXECUTION mode that caused the permission/read-only
// errors seen on a real world:
//   - mutators (create/open/close/setItem/addItem/clearAll) THROW while the
//     runtime is in restricted mode (matching @privilege no-restricted-execution)
//   - afterEvent callbacks run in restricted mode
//   - system.run() callbacks run in normal mode (the supported escape hatch)
//   - read access (getItem/getViewers/title) is always allowed
export * from "./minecraft-server.mjs";
import { Container, world } from "./minecraft-server.mjs";
import { flushEvents as baseFlush } from "./minecraft-server.mjs";

let _restricted = false;
export function __setRestricted(v) { _restricted = !!v; }
export function __isRestricted() { return _restricted; }

function assertWritable(label) {
  if (_restricted) {
    throw Object.assign(
      new Error(`${label} can't be called in restricted-execution mode.`),
      { name: "RestrictedExecutionError", restricted: true },
    );
  }
}

class Signal {
  constructor() { this.subs = []; }
  subscribe(fn) { this.subs.push(fn); return fn; }
  unsubscribe(fn) { this.subs = this.subs.filter(f => f !== fn); }
  // afterEvent handlers fire in restricted mode, like the real runtime.
  fire(ev) {
    const prev = _restricted;
    _restricted = true;
    try { for (const f of [...this.subs]) f(ev); }
    finally { _restricted = prev; }
  }
}

export class VirtualContainer extends Container {
  constructor(options) {
    super(options?.size ?? 54);
    this.title = options?.title ?? "";
    this._viewers = [];
    this._seq = ++VirtualContainer._seq;
  }
  setItem(slot, item) { assertWritable("VirtualContainer.setItem"); return super.setItem(slot, item); }
  addItem(item) { assertWritable("VirtualContainer.addItem"); return super.addItem(item); }
  clearAll() { assertWritable("VirtualContainer.clearAll"); return super.clearAll(); }
  open(player) {
    assertWritable("VirtualContainer.open");
    if (!player || !player.isValid) throw Object.assign(new Error("open failed"), { reason: "PlayerDead" });
    if (this._viewers.includes(player)) return;
    this._viewers.push(player);
  }
  close(player) {
    assertWritable("VirtualContainer.close");
    if (player) {
      if (!this._viewers.includes(player)) return 0;
      this._viewers = this._viewers.filter(p => p !== player);
      fireClose(this, player, "ServerClosed");
      return 1;
    }
    const n = this._viewers.length;
    for (const p of [...this._viewers]) { this._viewers = this._viewers.filter(x => x !== p); fireClose(this, p, "ServerClosed"); }
    return n;
  }
  getViewers() { return [...this._viewers]; } // read-only
}
VirtualContainer._seq = 0;

const closeSignal = new Signal();
const changeSignal = new Signal();

function fireClose(container, player, reason) {
  closeSignal.fire({ container, player, reason, items: [...container._items] });
}

export const __created = [];
class VirtualContainerManager {
  create(options) {
    assertWritable("virtualContainerManager.create");
    if (!options || !Number.isInteger(options.size) || options.size < 1 || options.size > 54) {
      throw new Error("size out of bounds");
    }
    const c = new VirtualContainer(options);
    __created.push(c);
    return c;
  }
}

world.virtualContainerManager = new VirtualContainerManager();
world.afterEvents.virtualContainerClose = closeSignal;
world.afterEvents.virtualContainerItemChange = changeSignal;

// Drain system.run callbacks in NORMAL execution mode (the supported escape).
export function flushBetaEvents() {
  const prev = _restricted;
  _restricted = false;
  try { baseFlush(); } finally { _restricted = prev; }
}

export const __signals = { close: closeSignal, change: changeSignal };
export const __fireClose = fireClose;
