/* ServeFlow Smart Wait: the connection logic. No screen code lives here, so it can be tested with a fake clock and a fake network.
 *
 * The life of a connection:
 *   ensure()   asks GET /api/v1/health/ until the server answers "ok". One request at a time. A request that gets no answer is
 *              abandoned after attemptTimeoutMs and tried again after 1s, 2s, 4s, 8s, 8s ... (exponential, capped).
 *   waiting    state is "connecting", then "waking" (no answer for a few seconds), or "slow" (a slow network), or "offline".
 *              Time spent offline is not counted against the waiting window.
 *   success    state "connected"; the page loads its real data only now.
 *   failure    after maxWaitMs with no answer, or maxServerErrors real server errors in a row: state "unavailable". The person
 *              presses Retry. Nothing waits forever.
 *   critical() runs a page's first data request after ensure(). If it fails because of the connection, readiness is forgotten and
 *              the health check runs again; if the server is up but the data still can't be loaded: state "data-failed" and Retry.
 *   destroy()  (page left) aborts the request in flight and stops every timer.
 * There is no percentage anywhere: the server tells us nothing about progress, so none is shown. */

export const STATE = Object.freeze({
  IDLE: "idle", CONNECTING: "connecting", WAKING: "waking", SLOW: "slow", OFFLINE: "offline",
  UNAVAILABLE: "unavailable", DATA_FAILED: "data-failed", CONNECTED: "connected",
});

/** Real browser pieces, replaced by fakes in tests. */
export function browserEnv() {
  const safeStorage = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
  return {
    fetchImpl: (...args) => globalThis.fetch(...args),
    now: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    isOnline: () => typeof navigator === "undefined" || navigator.onLine !== false,
    isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
    connectionType: () => (typeof navigator !== "undefined" && navigator.connection && navigator.connection.effectiveType) || "",
    listen(onWake) { // events that end a wait early: back online, tab visible again
      const online = () => onWake("online");
      const visible = () => { if (document.visibilityState !== "hidden") onWake("visible"); };
      globalThis.addEventListener?.("online", online);
      document.addEventListener?.("visibilitychange", visible);
      return () => { globalThis.removeEventListener?.("online", online); document.removeEventListener?.("visibilitychange", visible); };
    },
    storage: safeStorage,
  };
}

/** True for failures of the connection itself or of the server, false for answers that mean something (404, 402, 401 ...). */
export function isConnectionProblem(err) {
  if (!err) return false;
  if (err.code === "network_error" || err.code === "timeout") return true;
  if (typeof err.status === "number") return err.status >= 500;
  return err.name === "TypeError"; // a raw failed fetch
}

export class Connection {
  #cfg; #env; #listeners = new Set(); #state = STATE.IDLE; #info = {};
  #run = null; #inflight = null; #destroyed = false; #readyAt = 0; #slow = false; #wake = null; #unlisten = () => {};

  constructor(config, env = browserEnv()) {
    this.#cfg = config;
    this.#env = env;
    this.#unlisten = env.listen?.(() => this.#wake?.()) ?? (() => {});
  }

  get state() { return this.#state; }

  get destroyed() { return this.#destroyed; }

  subscribe(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }

  snapshot() {
    const run = this.#run;
    const now = this.#env.now();
    return {
      state: this.#state, attempt: run?.attempt ?? 0, elapsedMs: run ? now - run.startedAt : 0, slow: this.#slow,
      lastError: run?.lastError ?? null, nextRetryInMs: run?.nextRetryAt ? Math.max(0, run.nextRetryAt - now) : 0, ...this.#info,
    };
  }

  /** Resolves when the server has answered "ok" (or recently did). Calling it again while waiting joins the same wait. */
  ensure({ force = false } = {}) {
    if (this.#destroyed) return new Promise(() => {}); // the page was left: nobody is waiting any more
    if (!force && this.#readyFresh()) return Promise.resolve();
    if (this.#run) return this.#run.promise;
    const run = { startedAt: this.#env.now(), offlineMs: 0, offlineSince: null, attempt: 0, failures: 0, serverErrors: 0, lastError: null, nextRetryAt: 0, forceAttempt: false };
    run.promise = new Promise((resolve) => { run.resolve = resolve; });
    this.#run = run;
    this.#set(STATE.CONNECTING);
    this.#loop(run);
    return run.promise;
  }

  /** The Retry button. Starts a fresh waiting window and tries at once; ignored when nothing is waiting for it. */
  retry() {
    const run = this.#run;
    if (run) {
      run.startedAt = this.#env.now(); run.offlineMs = 0; run.offlineSince = null; run.attempt = 0;
      run.failures = 0; run.serverErrors = 0; run.nextRetryAt = 0; run.lastError = null; run.forceAttempt = true;
    }
    this.#wake?.();
  }

  /** Forget that the server answered, so the next ensure() asks again. */
  invalidate() {
    this.#readyAt = 0;
    try { this.#env.storage?.()?.removeItem(this.#cfg.readyKey); } catch { /* storage may be blocked */ }
  }

  /** Run a page's first data request once the server is ready. Connection failures are handled here; real answers (404 ...) pass through. */
  async critical(task) {
    let dataFailures = 0;
    for (;;) {
      await this.ensure();
      if (this.#destroyed) return undefined;
      try {
        return await task();
      } catch (err) {
        if (this.#destroyed || !isConnectionProblem(err)) throw err;
        this.invalidate();
        dataFailures += 1;
        if (dataFailures >= 2) { // the server says it is up, yet this data won't load: say so, and let the person try again
          this.#set(STATE.DATA_FAILED, { error: err });
          await this.#waitForWake();
          dataFailures = 0;
        }
      }
    }
  }

  /** The page was left: abort the request in flight and stop everything. */
  destroy() {
    this.#destroyed = true;
    this.#inflight?.abort();
    this.#wake?.();
    this.#unlisten();
    this.#listeners.clear();
  }

  // ------------------------------------------------------------------ internals
  #readyFresh() {
    const now = this.#env.now();
    if (this.#readyAt && now - this.#readyAt < this.#cfg.readyTtlMs) return true;
    try {
      const stored = Number(this.#env.storage?.()?.getItem(this.#cfg.readyKey) ?? 0);
      if (stored && now - stored >= 0 && now - stored < this.#cfg.readyTtlMs) return true;
    } catch { /* storage may be blocked */ }
    return false;
  }

  #set(state, info = {}) {
    this.#state = state;
    this.#info = info;
    const snap = this.snapshot();
    for (const listener of [...this.#listeners]) { try { listener(snap); } catch { /* a screen bug must not stop the connection */ } }
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      let timer;
      const done = () => { this.#env.clearTimeout(timer); this.#wake = null; resolve(); };
      timer = this.#env.setTimeout(done, ms);
      this.#wake = done;
    });
  }

  #waitForWake() {
    return new Promise((resolve) => { this.#wake = () => { this.#wake = null; resolve(); }; });
  }

  #onlineElapsed(run) {
    const now = this.#env.now();
    return now - run.startedAt - run.offlineMs - (run.offlineSince ? now - run.offlineSince : 0);
  }

  #waitingState(run) {
    const elapsed = this.#env.now() - run.startedAt;
    if (run.failures === 0 && elapsed < this.#cfg.wakingAfterMs) return STATE.CONNECTING;
    const slowNetwork = this.#slow || ["slow-2g", "2g"].includes(this.#env.connectionType());
    return slowNetwork ? STATE.SLOW : STATE.WAKING;
  }

  async #loop(run) {
    const cfg = this.#cfg;
    while (!this.#destroyed && this.#run === run) {
      if (!run.forceAttempt && !this.#env.isOnline()) {
        run.offlineSince ??= this.#env.now();
        this.#set(STATE.OFFLINE);
        await this.#waitForWake(); // the "online" event, Retry, or leaving the page
        if (this.#env.isOnline() && run.offlineSince) { run.offlineMs += this.#env.now() - run.offlineSince; run.offlineSince = null; }
        continue;
      }
      if (!run.forceAttempt && this.#env.isHidden()) { await this.#waitForWake(); continue; } // nobody is looking: don't poll
      if (run.offlineSince) { run.offlineMs += this.#env.now() - run.offlineSince; run.offlineSince = null; }
      run.forceAttempt = false;
      run.attempt += 1;
      this.#set(this.#waitingState(run));
      // A request can hang for a long time: when the first few seconds pass without an answer, say so (the state is otherwise only
      // reconsidered when a request finishes).
      const reconsider = this.#env.setTimeout(() => this.#reconsider(run), cfg.wakingAfterMs);
      const result = await this.#attempt();
      this.#env.clearTimeout(reconsider);
      if (this.#destroyed || this.#run !== run) return;
      if (result.ok) { this.#succeed(run); return; }
      run.lastError = { kind: result.kind, status: result.status ?? null };
      run.serverErrors = result.kind === "server" || result.kind === "badbody" ? run.serverErrors + 1 : 0;
      if (run.serverErrors >= cfg.maxServerErrors) { await this.#fail("server-error"); continue; }
      if (this.#onlineElapsed(run) >= cfg.maxWaitMs) { await this.#fail("no-answer"); continue; }
      const delay = Math.min(cfg.retryMaxMs, cfg.retryBaseMs * 2 ** run.failures);
      run.failures += 1;
      run.nextRetryAt = this.#env.now() + delay;
      this.#set(this.#waitingState(run));
      await this.#sleep(delay);
      run.nextRetryAt = 0;
    }
  }

  #reconsider(run) {
    if (this.#destroyed || this.#run !== run || this.#state !== STATE.CONNECTING) return;
    this.#set(this.#waitingState(run));
  }

  async #fail(reason) {
    this.#set(STATE.UNAVAILABLE, { reason });
    await this.#waitForWake(); // Retry (which reset the window) or leaving the page
  }

  #succeed(run) {
    this.#readyAt = this.#env.now();
    try { this.#env.storage?.()?.setItem(this.#cfg.readyKey, String(this.#readyAt)); } catch { /* storage may be blocked */ }
    this.#run = null;
    this.#set(STATE.CONNECTED);
    run.resolve();
  }

  /** One health request. Never throws; says what happened. */
  async #attempt() {
    const cfg = this.#cfg;
    const env = this.#env;
    const controller = new AbortController();
    this.#inflight = controller;
    let timedOut = false;
    const timer = env.setTimeout(() => { timedOut = true; controller.abort(); }, cfg.attemptTimeoutMs);
    const started = env.now();
    try {
      const response = await env.fetchImpl(cfg.healthUrl, { method: "GET", cache: "no-store", credentials: "omit", headers: { Accept: "application/json" }, signal: controller.signal });
      const status = response.status;
      if (status === 404 || status === 405) return { ok: true, compat: true }; // an older server without the endpoint: don't block people
      if (!response.ok) return { ok: false, kind: [408, 429, 502, 503, 504].includes(status) ? "gateway" : "server", status };
      let body = null;
      try { body = await response.json(); } catch { /* not JSON */ }
      if (body && body.status === "ok") {
        if (env.now() - started > cfg.slowResponseMs) this.#slow = true;
        return { ok: true };
      }
      return { ok: false, kind: "badbody", status };
    } catch {
      return { ok: false, kind: timedOut ? "timeout" : "network" };
    } finally {
      env.clearTimeout(timer);
      if (this.#inflight === controller) this.#inflight = null;
    }
  }
}
