/* ServeFlow Smart Wait: the screen people see while the app connects to ServeFlow, and the two calls pages use.
 *
 *   await smartWait.ensureBackend()          wait until the server answers (a refresh within two minutes of a good answer skips this)
 *   await smartWait.critical(() => api.get)  ensureBackend(), then run the page's first data request; if the connection fails
 *                                            while loading it, the same screen explains and offers Retry
 *
 * Reserved for the first load of a page. Small actions (adding to the cart, saving) keep their own small indicators.
 * The connection logic is in smart-wait-core.js, every number and word in smart-wait-config.js, the look in css/smart-wait.css. */
import { el, icon } from "./ui.js";
import { smartWaitConfig, messageFor } from "./smart-wait-config.js";
import { Connection, STATE, browserEnv } from "./smart-wait-core.js";

/** Which picture comes next: cycles through the pictures, skipping any that failed to load. */
export class Rotation {
  constructor(count) { this.count = count; this.failed = new Set(); this.index = -1; }
  fail(i) { this.failed.add(i); }
  alive() { return this.count - this.failed.size; }
  peek() {
    for (let step = 1; step <= this.count; step += 1) { const i = (this.index + step) % this.count; if (!this.failed.has(i)) return i; }
    return null;
  }
  next() { const i = this.peek(); if (i !== null) this.index = i; return i; }
}

/** "12 s", "1 min 05 s". */
export function formatWait(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} min ${String(total % 60).padStart(2, "0")} s`;
}

// ---------------------------------------------------------------------------------------------- pictures
class Slideshow {
  constructor(stage, cfg, dots, env) {
    this.cfg = cfg; this.stage = stage; this.dots = dots; this.env = env;
    this.rotation = new Rotation(cfg.images.length);
    this.layers = [...stage.querySelectorAll(".sw__img")];
    this.front = 1; this.stopped = false; this.timer = null;
  }

  start() {
    if (typeof Image === "undefined" || !this.cfg.images.length) { this.stage.classList.add("sw__stage--plain"); return; }
    this.#advance();
    const next = () => { this.timer = this.env.setTimeout(() => { if (!document.hidden) this.#advance(); next(); }, this.cfg.imageIntervalMs); };
    next();
  }

  stop() { this.stopped = true; this.env.clearTimeout(this.timer); }

  #sizes() { return "(min-width: 56rem) 480px, 100vw"; }

  #load(i) {
    const image = this.cfg.images[i];
    return new Promise((resolve) => {
      const probe = new Image();
      probe.onload = () => resolve(true);
      probe.onerror = () => { this.rotation.fail(i); resolve(false); };
      probe.sizes = this.#sizes();
      probe.srcset = image.srcset.split(",").map((part) => this.cfg.imageBase + part.trim()).join(", ");
      probe.src = this.cfg.imageBase + image.fallback;
    });
  }

  async #advance() {
    for (let tries = 0; tries < this.cfg.images.length; tries += 1) {
      const i = this.rotation.next();
      if (i === null) break;
      const ok = await this.#load(i);
      if (this.stopped) return;
      if (ok) { this.#show(i); const upcoming = this.rotation.peek(); if (upcoming !== null && upcoming !== i) this.#load(upcoming); return; } // warm the next one
    }
    if (this.rotation.alive() <= 0) this.stage.classList.add("sw__stage--plain"); // no picture could load: a calm plain surface instead
  }

  #show(i) {
    const image = this.cfg.images[i];
    const back = this.layers[1 - this.front];
    const front = this.layers[this.front];
    back.setAttribute("sizes", this.#sizes());
    back.setAttribute("srcset", image.srcset.split(",").map((part) => this.cfg.imageBase + part.trim()).join(", "));
    back.setAttribute("src", this.cfg.imageBase + image.fallback);
    back.setAttribute("style", `object-position:${image.position}`);
    back.classList.add("is-on");
    front.classList.remove("is-on");
    this.front = 1 - this.front;
    this.dots.forEach((dot, n) => (n === i ? dot.classList.add("is-on") : dot.classList.remove("is-on")));
  }
}

// ---------------------------------------------------------------------------------------------- the screen
const TERMINAL = new Set([STATE.OFFLINE, STATE.UNAVAILABLE, STATE.DATA_FAILED]);
const WAITING = new Set([STATE.CONNECTING, STATE.WAKING, STATE.SLOW]);

function copyFor(snap) {
  const retryIn = snap.nextRetryInMs > 0 ? ` Trying again in ${Math.ceil(snap.nextRetryInMs / 1000)} s.` : "";
  switch (snap.state) {
    case STATE.OFFLINE:
      return { eyebrow: "You're offline", title: "No internet connection", body: "Check your connection. We'll carry on as soon as you're back online.", retry: true, live: "You are offline." };
    case STATE.UNAVAILABLE:
      return {
        eyebrow: "Can't reach ServeFlow", title: "ServeFlow isn't responding right now", retry: true, live: "ServeFlow is not responding.",
        body: snap.reason === "server-error"
          ? "ServeFlow answered with an error several times in a row. Please try again in a few minutes."
          : "We tried for a couple of minutes without an answer. Please try again, or come back in a few minutes.",
      };
    case STATE.DATA_FAILED:
      return { eyebrow: "Almost there", title: "We couldn't load this page's details", body: "ServeFlow is reachable, but the details didn't load. Please try again.", retry: true, live: "The details could not be loaded." };
    case STATE.CONNECTED:
      return { eyebrow: "Connected", title: "You're connected", body: "Taking you in…", retry: false, live: "Connected." };
    case STATE.SLOW:
      return { eyebrow: "Slow connection", body: `Your connection looks slow, so this can take longer than usual. We'll keep trying.${retryIn}`, retry: false, live: "Your connection is slow." };
    case STATE.WAKING: {
      const kind = snap.lastError?.kind;
      const body = kind === "server" || kind === "badbody"
        ? `ServeFlow replied with an error.${retryIn || " Trying again shortly."}`
        : `ServeFlow hasn't replied yet. After a quiet period it can take up to a minute to start.${retryIn}`;
      return { eyebrow: "Waking up", body, retry: false, live: "ServeFlow is taking a while to reply." };
    }
    default:
      return { eyebrow: "Connecting", body: "Contacting ServeFlow…", retry: false, live: "" };
  }
}

class Screen {
  constructor(connection, cfg, env) {
    this.connection = connection; this.cfg = cfg; this.env = env;
    this.root = null; this.visible = false; this.slides = null; this.timers = {}; this.inerted = []; this.lastState = null;
    this.unsubscribe = connection.subscribe((snap) => this.onSnapshot(snap));
  }

  onSnapshot(snap) {
    if (snap.state === STATE.IDLE) return;
    if (snap.state === STATE.CONNECTED) return this.onConnected(snap);
    this.#cancel("success");
    this.#cancel("fade");
    if (this.root?.getAttribute("data-closing") === "true") this.#removeNow(); // it was on its way out; a new problem needs a fresh screen
    if (!this.root && !this.timers.grace) {
      // Nothing is drawn yet. Waiting states get a short grace period so an awake server never flashes the screen; problems show at once.
      if (TERMINAL.has(snap.state) || this.cfg.showDelayMs <= 0) this.#mount(snap);
      else this.timers.grace = this.env.setTimeout(() => { this.timers.grace = null; this.#mount(this.connection.snapshot()); }, this.cfg.showDelayMs);
      return;
    }
    if (!this.root && TERMINAL.has(snap.state)) { this.#cancel("grace"); this.#mount(snap); return; }
    if (this.root) this.#render(snap);
  }

  onConnected(snap) {
    this.#cancel("grace");
    if (!this.root) return; // never drawn, or already gone: the fast path
    if (!this.visible) { this.#removeNow(); return; }
    this.#render(snap);
    this.timers.success = this.env.setTimeout(() => this.#fadeOut(), this.cfg.successHoldMs);
  }

  dispose() { this.unsubscribe(); Object.keys(this.timers).forEach((k) => this.#cancel(k)); this.#removeNow(); }

  #cancel(name) { if (this.timers[name]) { this.env.clearTimeout(this.timers[name]); this.timers[name] = null; } }

  #mount(snap) {
    if (this.root) return;
    const cfg = this.cfg;
    const layers = [el("img", { class: "sw__img", alt: "", decoding: "async" }), el("img", { class: "sw__img", alt: "", decoding: "async" })];
    const dots = cfg.images.map(() => el("i"));
    const stage = el("figure", { class: "sw__stage", "aria-hidden": "true" }, ...layers,
      el("figcaption", { class: "sw__brand" }, icon("leaf"), "ServeFlow"), el("div", { class: "sw__dots" }, ...dots));
    this.nodes = {
      eyebrow: el("p", { class: "sw__eyebrow" }), title: el("h1", { class: "sw__title", id: "sw-title" }), body: el("p", { class: "sw__body" }),
      bar: el("div", { class: "sw__bar", "aria-hidden": "true" }, el("i")), meta: el("p", { class: "sw__meta" }), live: el("p", { class: "sr-only", role: "status", "aria-live": "polite" }),
      retry: el("button", { class: "btn btn--primary sw__retry", type: "button", hidden: true, onclick: () => this.connection.retry() }, icon("refresh"), "Try again"),
    };
    const n = this.nodes;
    this.root = el("div", { class: "sw", role: "dialog", "aria-modal": "true", "aria-labelledby": "sw-title", tabindex: "-1", "data-visible": "false", "data-state": snap.state },
      el("div", { class: "sw__card" }, stage, el("div", { class: "sw__panel" }, n.eyebrow, n.title, n.body, n.bar, n.meta, el("div", { class: "sw__actions" }, n.retry), n.live)));
    document.body.append(this.root);
    this.slides = new Slideshow(stage, cfg, dots, this.env);
    globalThis.sfLoadGuard?.hold?.(); // the page's "didn't finish loading" notice must not fight this screen
    this.#render(snap);
    this.visible = true;
    this.root.setAttribute("data-visible", "true");
    document.documentElement?.classList?.add("sw-lock");
    this.inerted = Array.from(document.body.children).filter((node) => node !== this.root && !node.hasAttribute?.("inert"));
    this.inerted.forEach((node) => node.setAttribute("inert", ""));
    this.slides.start();
    if (!TERMINAL.has(snap.state)) this.root.focus?.();
    const tick = () => { this.timers.tick = this.env.setTimeout(() => { this.#render(this.connection.snapshot()); tick(); }, 1000); };
    tick();
  }

  #render(snap) {
    if (!this.root || snap.state === STATE.IDLE) return;
    const n = this.nodes;
    const copy = copyFor(snap);
    this.root.setAttribute("data-state", snap.state);
    n.eyebrow.textContent = copy.eyebrow;
    n.title.textContent = copy.title ?? messageFor(snap.elapsedMs, this.cfg.messages);
    n.body.textContent = copy.body;
    n.meta.textContent = WAITING.has(snap.state) ? `Waiting ${formatWait(snap.elapsedMs)}${snap.attempt > 1 ? ` · attempt ${snap.attempt}` : ""}` : "";
    n.bar.toggleAttribute("hidden", !WAITING.has(snap.state));
    n.retry.toggleAttribute("hidden", !copy.retry);
    if (snap.state !== this.lastState) {
      this.lastState = snap.state;
      n.live.textContent = copy.live; // announced once per change, never every second
      if (copy.retry) n.retry.focus?.();
    }
  }

  #fadeOut() {
    if (!this.root) return;
    this.root.setAttribute("data-closing", "true");
    this.timers.fade = this.env.setTimeout(() => this.#removeNow(), this.cfg.fadeOutMs);
  }

  #removeNow() {
    this.#cancel("tick"); this.#cancel("grace"); this.#cancel("success"); this.#cancel("fade");
    if (!this.root) return;
    this.slides?.stop();
    this.root.remove();
    this.root = null; this.visible = false; this.lastState = null;
    document.documentElement?.classList?.remove("sw-lock");
    this.inerted.forEach((node) => node.removeAttribute("inert"));
    this.inerted = [];
    globalThis.sfLoadGuard?.release?.();
  }
}

// ---------------------------------------------------------------------------------------------- public API
export function createSmartWait({ config = smartWaitConfig, env = browserEnv() } = {}) {
  const connection = new Connection(config, env);
  const screen = new Screen(connection, config, env);
  return {
    connection, screen,
    ensureBackend: (options) => connection.ensure(options),
    critical: (task) => connection.critical(task),
    dispose() { connection.destroy(); screen.dispose(); },
  };
}

let instance = null;
let override = null;
const current = () => {
  if (!instance || instance.connection.destroyed) instance = createSmartWait({ config: override ? { ...smartWaitConfig, ...override } : smartWaitConfig });
  return instance;
};

if (typeof addEventListener === "function") {
  addEventListener("pagehide", () => { instance?.dispose(); instance = null; }); // the page is being left: abort the request, stop the timers
  addEventListener("pageshow", (event) => { if (event.persisted) instance = null; }); // restored from the back-forward cache: start fresh
}

export const smartWait = {
  ensureBackend: (options) => current().ensureBackend(options),
  critical: (task) => current().critical(task),
  /** Change settings before the first use (for example { showDelayMs: 0 }). */
  configure(overrides) { override = { ...(override ?? {}), ...overrides }; instance?.dispose(); instance = null; },
};
