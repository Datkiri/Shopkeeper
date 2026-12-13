// Beta mock: base @minecraft/server plus the VirtualContainer API from
// @minecraft/server 2.13.0-beta (Bedrock 1.26.70 preview).
export * from "./minecraft-server.mjs";
import { Container, world } from "./minecraft-server.mjs";

class Signal {
  constructor() { this.subs = []; }
  subscribe(fn) { this.subs.push(fn); return fn; }
  unsubscribe(fn) { this.subs = this.subs.filter(f => f !== fn); }
  fire(ev) { for (const f of [...this.subs]) f(ev); }
}

export class VirtualContainer extends Container {
  constructor(options) {
    super(options?.size ?? 54);
    this.title = options?.title ?? "";
    this._viewers = [];
    this._seq = ++VirtualContainer._seq;
  }
  open(player) {
    if (!player || !player.isValid) throw Object.assign(new Error("open failed"), { reason: "PlayerDead" });
    if (this._viewers.includes(player)) return;
    this._viewers.push(player);
  }
  close(player) {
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
  getViewers() { return [...this._viewers]; }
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

export const __signals = { close: closeSignal, change: changeSignal };
export const __fireClose = fireClose;
