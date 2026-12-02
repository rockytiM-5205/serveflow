/* ServeFlow Smart Wait: the connection engine and its screen, tested with a fake clock and a fake network (no waiting, no real server). */
import assert from "node:assert/strict";
import test from "node:test";

import { installDom } from "./dom-stub.mjs";
import { smartWaitConfig as realConfig, messageFor } from "../shared/js/smart-wait-config.js";
import { Connection, STATE, isConnectionProblem } from "../shared/js/smart-wait-core.js";
import { Rotation, createSmartWait, formatWait } from "../shared/js/smart-wait.js";

const config = { ...realConfig, healthUrl: "/api/v1/health/" };
const flush = async () => { for (let i = 0; i < 25; i += 1) await Promise.resolve(); };

const START = 1_000_000; // a real clock is never at zero
class FakeClock {
  t = START; timers = []; ids = 1;
  now = () => this.t;
  setTimeout = (fn, ms) => { const id = this.ids++; this.timers.push({ id, at: this.t + ms, fn }); return id; };
  clearTimeout = (id) => { this.timers = this.timers.filter((x) => x.id !== id); };
  async advance(ms) {
    const end = this.t + ms;
    for (;;) {
      await flush();
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.t = due.at;
      this.timers = this.timers.filter((x) => x !== due);
      due.fn();
    }
    this.t = end;
    await flush();
  }
}

const ok = () => ({ status: 200, ok: true, json: async () => ({ status: "ok", service: "ServeFlow" }) });
const http = (status) => ({ status, ok: status >= 200 && status < 300, json: async () => { throw new Error("not json"); } });
const hang = () => new Promise(() => {});
const refuse = () => Promise.reject(new TypeError("Failed to fetch"));

function world(handler, { online = true, hidden = false, type = "" } = {}) {
  const clock = new FakeClock();
  const calls = [];
  const state = { online, hidden, type, wakers: new Set() };
  const memory = new Map();
  const storage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
  const fetchImpl = (url, options) => {
    const index = calls.length;
    calls.push({ url, options, at: clock.t });
    return new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (options.signal.aborted) return abort();
      options.signal.addEventListener("abort", abort);
      Promise.resolve(handler(index, clock.t)).then(resolve, reject);
    });
  };
  const env = {
    fetchImpl, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    isOnline: () => state.online, isHidden: () => state.hidden, connectionType: () => state.type,
    listen: (wake) => { state.wakers.add(wake); return () => state.wakers.delete(wake); }, storage: () => storage,
  };
  const wake = (kind) => state.wakers.forEach((w) => w(kind));
  return { clock, calls, env, state, storage, wake, connection: () => new Connection(config, env) };
}

function watch(connection) {
  const seen = [];
  connection.subscribe((s) => { if (seen.at(-1) !== s.state) seen.push(s.state); });
  return seen;
}

// ---------------------------------------------------------------- the engine
test("backend already awake: one quick request, then connected", async () => {
  const w = world(() => ok());
  const c = w.connection();
  const seen = watch(c);
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(1);
  assert.ok(done);
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].url, "/api/v1/health/");
  assert.equal(w.calls[0].options.cache, "no-store");
  assert.equal(w.calls[0].options.credentials, "omit");
  assert.deepEqual(seen, [STATE.CONNECTING, STATE.CONNECTED]);
});

test("cold start: gateway errors are retried with a doubling wait, then it connects", async () => {
  const w = world((n) => (n < 3 ? http(504) : ok()));
  const c = w.connection();
  const seen = watch(c);
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(20000);
  assert.ok(done);
  assert.deepEqual(w.calls.map((x) => x.at - START), [0, 1000, 3000, 7000]); // 1 s, 2 s, 4 s between attempts
  assert.ok(seen.includes(STATE.WAKING));
  assert.equal(seen.at(-1), STATE.CONNECTED);
});

test("a server that takes over 30 s and over 60 s is still waited for, with the right words", async () => {
  const w = world((n, t) => (t - START >= 65000 ? ok() : hang()));
  const c = w.connection();
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(31000);
  assert.equal(c.state, STATE.WAKING);
  assert.equal(c.snapshot().elapsedMs, 31000);
  assert.equal(messageFor(31000), "A little patience. Something good is coming.");
  await w.clock.advance(30000); // 61 s
  assert.equal(c.state, STATE.WAKING);
  assert.ok(!done);
  assert.equal(messageFor(61000), "Still here. Still working on it.");
  assert.equal(messageFor(75000), "We're taking a little longer than expected.");
  await w.clock.advance(10000); // 71 s: the 4th request (at 67 s) is answered
  assert.ok(done);
  assert.equal(w.calls.length, 4);
});

test("a server that never answers: Retry appears after the waiting window and nothing waits forever", async () => {
  let up = false;
  const w = world(() => (up ? ok() : hang()));
  const c = w.connection();
  const seen = watch(c);
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(config.maxWaitMs + 30000);
  assert.equal(c.state, STATE.UNAVAILABLE);
  assert.equal(c.snapshot().reason, "no-answer");
  const callsWhenStopped = w.calls.length;
  await w.clock.advance(60000);
  assert.equal(w.calls.length, callsWhenStopped, "no requests while the Retry screen is showing");
  up = true;
  c.retry(); // the person presses Try again
  await w.clock.advance(1);
  assert.ok(done);
  assert.equal(seen.at(-1), STATE.CONNECTED);
});

test("internet disconnected: no requests while offline, and it continues the moment the connection returns", async () => {
  const w = world(() => ok(), { online: false });
  const c = w.connection();
  const seen = watch(c);
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(config.maxWaitMs * 3); // far longer than the waiting window
  assert.equal(c.state, STATE.OFFLINE);
  assert.equal(w.calls.length, 0);
  w.state.online = true;
  w.wake("online");
  await w.clock.advance(1);
  assert.ok(done, "time spent offline is not counted against the window");
  assert.ok(seen.includes(STATE.OFFLINE) && !seen.includes(STATE.UNAVAILABLE));
});

test("a health endpoint that answers 500 is a server error: it gives up after a few answers, then Retry works", async () => {
  let healthy = false;
  const w = world(() => (healthy ? ok() : http(500)));
  const c = w.connection();
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(30000);
  assert.equal(c.state, STATE.UNAVAILABLE);
  assert.equal(c.snapshot().reason, "server-error");
  assert.equal(w.calls.length, config.maxServerErrors);
  healthy = true;
  c.retry();
  await w.clock.advance(1);
  assert.ok(done);
});

test("an older server without the health endpoint (404) does not block anyone", async () => {
  const w = world(() => http(404));
  const c = w.connection();
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(1);
  assert.ok(done);
});

test("an answer that is not the expected JSON counts as a server error", async () => {
  const w = world(() => ({ status: 200, ok: true, json: async () => { throw new Error("<html>"); } }));
  const c = w.connection();
  c.ensure();
  await w.clock.advance(30000);
  assert.equal(c.state, STATE.UNAVAILABLE);
  assert.equal(c.snapshot().reason, "server-error");
});

test("network failures are retried like a sleeping server", async () => {
  const w = world((n) => (n < 2 ? refuse() : ok()));
  const c = w.connection();
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(5000);
  assert.ok(done);
  assert.equal(w.calls.length, 3);
});

test("never two requests at once: calling ensure() again joins the wait", async () => {
  const w = world(() => hang());
  const c = w.connection();
  const a = c.ensure();
  const b = c.ensure();
  assert.strictEqual(a, b);
  c.retry(); // Retry while a request is in flight must not start a second one
  await w.clock.advance(100);
  assert.equal(w.calls.length, 1);
});

test("refreshing the page soon after a good answer skips the wait; later it asks again", async () => {
  const w = world(() => ok());
  const first = w.connection();
  first.ensure();
  await w.clock.advance(1);
  assert.equal(w.calls.length, 1);
  const second = w.connection(); // a page refresh: a new Connection, same session storage
  let done = false;
  second.ensure().then(() => { done = true; });
  await flush();
  assert.ok(done);
  assert.equal(w.calls.length, 1, "no new request within two minutes");
  await w.clock.advance(config.readyTtlMs + 1000);
  const third = w.connection();
  third.ensure();
  await w.clock.advance(1);
  assert.equal(w.calls.length, 2);
});

test("leaving the page aborts the request in flight and stops every timer", async () => {
  const w = world(() => hang());
  const c = w.connection();
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(100);
  assert.equal(w.calls.length, 1);
  c.destroy();
  assert.equal(w.calls[0].options.signal.aborted, true);
  await w.clock.advance(config.maxWaitMs * 2);
  assert.equal(w.calls.length, 1, "no further requests after the page is left");
  assert.ok(!done);
  assert.equal(w.clock.timers.length, 0, "no timers left running");
});

test("a hidden tab does not poll; it tries again when the tab is visible", async () => {
  const w = world(() => ok(), { hidden: true });
  const c = w.connection();
  let done = false;
  c.ensure().then(() => { done = true; });
  await w.clock.advance(60000);
  assert.equal(w.calls.length, 0);
  w.state.hidden = false;
  w.wake("visible");
  await w.clock.advance(1);
  assert.ok(done);
});

test("a slow network (2g) is named as such while waiting", async () => {
  const w = world(() => hang(), { type: "2g" });
  const c = w.connection();
  c.ensure();
  await w.clock.advance(8000);
  assert.equal(c.state, STATE.SLOW);
});

test("a health answer that took too long marks the connection as slow", async () => {
  const w = world((n, t) => new Promise((resolve) => w.clock.setTimeout(() => resolve(ok()), 7000)));
  const c = w.connection();
  c.ensure();
  await w.clock.advance(7100);
  assert.equal(c.snapshot().slow, true);
});

// ---------------------------------------------------------------- the first data request
const connectionError = () => Object.assign(new Error("offline"), { code: "network_error" });

test("restaurant data: a connection failure while loading is recovered, silently when the server is fine", async () => {
  const w = world(() => ok());
  const c = w.connection();
  let attempts = 0;
  let result;
  c.critical(async () => { attempts += 1; if (attempts === 1) throw connectionError(); return { name: "Golden Bowl" }; }).then((r) => { result = r; });
  await w.clock.advance(5000);
  assert.deepEqual(result, { name: "Golden Bowl" });
  assert.equal(attempts, 2);
});

test("restaurant data: when the server is up but the data keeps failing, the person sees it and can Retry", async () => {
  const w = world(() => ok());
  const c = w.connection();
  const seen = watch(c);
  let attempts = 0;
  let result;
  c.critical(async () => { attempts += 1; if (attempts <= 2) throw connectionError(); return "menu"; }).then((r) => { result = r; });
  await w.clock.advance(5000);
  assert.equal(c.state, STATE.DATA_FAILED);
  assert.equal(result, undefined);
  c.retry();
  await w.clock.advance(5000);
  assert.equal(result, "menu");
  assert.ok(seen.includes(STATE.DATA_FAILED));
});

test("real answers (not found, ordering paused) pass straight through to the page", async () => {
  const w = world(() => ok());
  const c = w.connection();
  const notFound = Object.assign(new Error("nope"), { status: 404, code: "not_found" });
  await w.clock.advance(0);
  const run = c.critical(async () => { throw notFound; });
  await w.clock.advance(5);
  await assert.rejects(run, (err) => err === notFound);
  assert.notEqual(c.state, STATE.DATA_FAILED);
  assert.equal(isConnectionProblem(notFound), false);
  assert.equal(isConnectionProblem(Object.assign(new Error(), { status: 503 })), true);
  assert.equal(isConnectionProblem(Object.assign(new Error(), { code: "timeout" })), true);
});

// ---------------------------------------------------------------- pictures and words
test("pictures cycle through the ones that load and skip the ones that fail", () => {
  const r = new Rotation(5);
  assert.deepEqual([r.next(), r.next(), r.next()], [0, 1, 2]);
  r.fail(3);
  assert.deepEqual([r.next(), r.next(), r.next()], [4, 0, 1]); // 3 is skipped
  [0, 1, 2, 4].forEach((i) => r.fail(i));
  assert.equal(r.next(), null);
  assert.equal(r.alive(), 0);
});

test("the wait message follows the time waited, and the clock text is readable", () => {
  assert.equal(messageFor(0), "Something delicious is just around the corner.");
  assert.equal(messageFor(3000), "Good food deserves a great experience.");
  assert.equal(messageFor(8000), "We're getting everything in place.");
  assert.equal(formatWait(5400), "5 s");
  assert.equal(formatWait(65000), "1 min 05 s");
  assert.equal(realConfig.imageIntervalMs, 5500);
  assert.equal(realConfig.images.length, 5);
  assert.ok(realConfig.images.every((i) => i.fallback.endsWith(".webp")) && realConfig.imageBase.startsWith("/shared/"), "pictures are local WebP, not from the backend");
});

// ---------------------------------------------------------------- the screen
function screenWorld(handler, overrides = {}) {
  const dom = installDom();
  const w = world(handler);
  const guard = { held: 0, hold() { this.held += 1; }, release() { this.held -= 1; } };
  globalThis.sfLoadGuard = guard;
  const wait = createSmartWait({ config: { ...config, ...overrides }, env: w.env });
  return { ...w, dom, guard, wait, screen: () => globalThis.document.body.querySelector(".sw") };
}

test("screen: a server that is already awake never shows it", async () => {
  const s = screenWorld(() => ok());
  s.wait.ensureBackend();
  await s.clock.advance(50);
  assert.equal(s.screen(), null);
  assert.equal(s.guard.held, 0);
  s.wait.dispose();
});

test("screen: a slow server shows it after the grace period, explains itself, and says connected before leaving", async () => {
  let up = false;
  const s = screenWorld(() => (up ? ok() : hang()), { showDelayMs: 300 });
  s.wait.ensureBackend();
  await s.clock.advance(200);
  assert.equal(s.screen(), null, "not yet: the grace period");
  await s.clock.advance(200);
  const screen = s.screen();
  assert.ok(screen, "shown after 300 ms");
  assert.equal(screen.getAttribute("data-visible"), "true");
  assert.match(screen.textContent, /Something delicious is just around the corner/);
  assert.equal(s.guard.held, 1, "the page's load notice is paused while it shows");
  await s.clock.advance(6000);
  assert.equal(s.screen().getAttribute("data-state"), "waking");
  assert.match(s.screen().textContent, /hasn't replied yet/);
  up = true;
  await s.clock.advance(15000); // 21.4 s: the first request timed out at 20 s, the second (at 21 s) was answered
  assert.equal(s.screen().getAttribute("data-state"), "connected");
  assert.match(s.screen().textContent, /You're connected/);
  await s.clock.advance(config.successHoldMs + config.fadeOutMs + 50);
  assert.equal(s.screen(), null, "gone after the success moment");
  assert.equal(s.guard.held, 0);
  s.wait.dispose();
});

test("screen: offline is shown at once with a clear message and a Try again button", async () => {
  const s = screenWorld(() => ok(), {});
  s.state.online = false;
  s.wait.ensureBackend();
  await s.clock.advance(5);
  const screen = s.screen();
  assert.equal(screen.getAttribute("data-state"), "offline");
  assert.match(screen.textContent, /No internet connection/);
  assert.equal(screen.querySelector(".sw__retry").hasAttribute("hidden"), false);
  s.wait.dispose();
});

test("screen: after the waiting window it says so and the Try again button works", async () => {
  let up = false;
  const s = screenWorld(() => (up ? ok() : hang()), { showDelayMs: 0 });
  let done = false;
  s.wait.ensureBackend().then(() => { done = true; });
  await s.clock.advance(config.maxWaitMs + 30000);
  const screen = s.screen();
  assert.equal(screen.getAttribute("data-state"), "unavailable");
  assert.match(screen.textContent, /isn't responding right now/);
  const retry = screen.querySelector(".sw__retry");
  assert.equal(retry.hasAttribute("hidden"), false);
  up = true;
  retry.click();
  await s.clock.advance(config.successHoldMs + config.fadeOutMs + 100);
  assert.ok(done);
  assert.equal(s.screen(), null);
  s.wait.dispose();
});

test("screen: restaurant data that cannot be loaded gets its own message", async () => {
  const s = screenWorld(() => ok(), {});
  let result;
  let attempts = 0;
  s.wait.critical(async () => { attempts += 1; if (attempts <= 2) throw connectionError(); return "ok"; }).then((r) => { result = r; });
  await s.clock.advance(config.successHoldMs + config.fadeOutMs + 100);
  const screen = s.screen();
  assert.equal(screen.getAttribute("data-state"), "data-failed");
  assert.match(screen.textContent, /couldn't load this page's details/);
  screen.querySelector(".sw__retry").click();
  await s.clock.advance(config.successHoldMs + config.fadeOutMs + 200);
  assert.equal(result, "ok");
  assert.equal(s.screen(), null);
  s.wait.dispose();
});

test("screen: leaving the page removes it, releases the page and aborts the request", async () => {
  const s = screenWorld(() => hang(), { showDelayMs: 0 });
  s.wait.ensureBackend();
  await s.clock.advance(100);
  assert.ok(s.screen());
  s.wait.dispose();
  assert.equal(s.screen(), null);
  assert.equal(s.guard.held, 0);
  assert.equal(s.calls[0].options.signal.aborted, true);
});

test("screen: with no picture able to load it falls back to a plain calm surface", async () => {
  const s = screenWorld(() => hang(), { showDelayMs: 0 }); // the test DOM has no Image, like a browser that cannot load pictures
  s.wait.ensureBackend();
  await s.clock.advance(100);
  assert.ok(s.screen().querySelector(".sw__stage").getAttribute("class").includes("sw__stage--plain"));
  s.wait.dispose();
});

test("screen: a picture that fails to load is skipped and the next one is used; the pictures then rotate", async () => {
  const requested = [];
  globalThis.Image = class {
    set src(value) {
      requested.push(value);
      queueMicrotask(() => (value.includes("food") ? this.onerror?.() : this.onload?.())); // the first picture is broken
    }
  };
  try {
    const s = screenWorld(() => hang(), { showDelayMs: 0 });
    s.wait.ensureBackend();
    await s.clock.advance(50);
    const layers = s.screen().querySelectorAll(".sw__img");
    const shown = () => layers.filter((l) => (l.getAttribute("class") ?? "").includes("is-on")).map((l) => l.getAttribute("src"));
    assert.deepEqual(shown(), ["/shared/assets/smart-wait/chef-640.webp"], "food was skipped, chef is shown");
    assert.ok(!(s.screen().querySelector(".sw__stage").getAttribute("class") ?? "").includes("plain"));
    await s.clock.advance(config.imageIntervalMs + 50);
    assert.deepEqual(shown(), ["/shared/assets/smart-wait/waiter-612.webp"], "about 5.5 s later the next picture fades in");
    await s.clock.advance(config.imageIntervalMs);
    assert.deepEqual(shown(), ["/shared/assets/smart-wait/interior-640.webp"]);
    s.wait.dispose();
  } finally {
    delete globalThis.Image;
  }
});
