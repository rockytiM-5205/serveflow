/* A preview of every Smart Wait screen, driven by a pretend server. For design checks on a phone; nothing here reaches the backend. */
import { smartWaitConfig } from "../../shared/js/smart-wait-config.js";
import { browserEnv } from "../../shared/js/smart-wait-core.js";
import { createSmartWait } from "../../shared/js/smart-wait.js";

const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const OK = () => reply(200, { status: "ok", service: "ServeFlow" });
const never = () => new Promise(() => {});

const SCENES = [
  { name: "Server already awake", note: "Nothing is shown at all: the page just opens.", reply: () => OK() },
  { name: "Cold start (wakes after about 25 s)", note: "Waking up, with the words changing as time passes. Then \"You're connected\".", reply: (since) => (Date.now() - since > 25000 ? OK() : never()) },
  { name: "Slow connection", note: "Shown when the network reports 2G, or an answer takes very long.", type: "2g", reply: (since) => (Date.now() - since > 15000 ? OK() : never()) },
  { name: "Internet disconnected", note: "Press Reconnect (below) to simulate coming back online.", offline: true, reply: () => OK() },
  { name: "Server error (500)", note: "After a few errors in a row: \"isn't responding\" with Try again.", reply: () => reply(500, {}) },
  { name: "No answer (gives up after 15 s here)", note: "Normally it waits about two minutes. Shortened for the demo.", reply: () => never(), config: { maxWaitMs: 15000, attemptTimeoutMs: 5000 } },
  { name: "Restaurant details fail to load", note: "The server answers, but the page's data does not.", reply: () => OK(), dataFails: true },
];

let current = null;
let online = true;
const buttons = document.getElementById("buttons");
const note = document.getElementById("note");

function play(scene) {
  current?.dispose();
  online = !scene.offline;
  const since = Date.now();
  const env = {
    ...browserEnv(),
    storage: () => null,
    isOnline: () => online,
    connectionType: () => scene.type ?? "",
    fetchImpl: (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      Promise.resolve(scene.reply(since)).then(resolve, reject);
    }),
  };
  current = createSmartWait({ config: { ...smartWaitConfig, showDelayMs: 0, ...(scene.config ?? {}) }, env });
  note.textContent = scene.note;
  if (scene.dataFails) current.critical(async () => { throw Object.assign(new Error("offline"), { code: "network_error" }); });
  else current.ensureBackend();
}

for (const scene of SCENES) {
  const b = document.createElement("button");
  b.className = "btn btn--secondary";
  b.type = "button";
  b.textContent = scene.name;
  b.addEventListener("click", () => play(scene));
  buttons.append(b);
}
const reconnect = document.createElement("button");
reconnect.className = "btn btn--ghost";
reconnect.type = "button";
reconnect.textContent = "Reconnect (for the disconnected demo)";
reconnect.addEventListener("click", () => { online = true; globalThis.dispatchEvent(new Event("online")); });
buttons.append(reconnect);
