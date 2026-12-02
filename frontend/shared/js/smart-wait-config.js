/* ServeFlow Smart Wait: everything you may want to tune lives here. Nothing else needs editing to change timings, words or pictures. */
import { config as appConfig } from "./config.js";

export const smartWaitConfig = Object.freeze({
  /* Where to ask "is the server up?". Same origin as every other API call, so it goes through the same Vercel rewrite. */
  healthUrl: `${appConfig.apiBaseUrl}/health/`,

  /* Timing, in milliseconds. */
  showDelayMs: 400,          // the screen is built at once but only becomes visible if the answer takes longer than this, so a server that is
                             // already awake never flashes it. Set to 0 to always show it immediately.
  attemptTimeoutMs: 20000,   // one health request is given this long before it is abandoned and tried again
  retryBaseMs: 1000,         // wait before the 2nd attempt; doubles each time (1s, 2s, 4s, 8s) ...
  retryMaxMs: 8000,          // ... but never more than this
  maxWaitMs: 120000,         // how long a sleeping server gets to wake up before we say so and offer Retry (time offline is not counted)
  maxServerErrors: 4,        // this many answers in a row that are real server errors (not timeouts) and we stop waiting
  wakingAfterMs: 4000,       // after this long with no answer the screen says the server is waking up
  slowResponseMs: 6000,      // a health answer that took longer than this marks the connection as slow
  successHoldMs: 700,        // how long "You're connected" shows before the page appears
  fadeOutMs: 350,
  readyTtlMs: 120000,        // after a good answer, pages loaded within this time skip the wait (a refresh should not wait again)
  readyKey: "sf:backend-ready",

  /* Words, chosen by how long the person has been waiting. `from` is the elapsed time at which a message starts to be used. */
  messages: Object.freeze([
    { from: 0, text: "Something delicious is just around the corner." },
    { from: 3000, text: "Good food deserves a great experience." },
    { from: 8000, text: "We're getting everything in place." },
    { from: 20000, text: "A little patience. Something good is coming." },
    { from: 40000, text: "Still here. Still working on it." },
    { from: 70000, text: "We're taking a little longer than expected." },
  ]),

  /* Pictures (served from this site, never from the backend). The browser picks the size that fits the screen. `position` is the
     part of the picture that must stay visible when it is cropped. */
  imageIntervalMs: 5500,
  imageBase: "/shared/assets/smart-wait/",
  images: Object.freeze([
    { key: "food", srcset: "food-640.webp 640w, food-1200.webp 1200w", fallback: "food-640.webp", position: "46% 55%" },
    { key: "chef", srcset: "chef-640.webp 640w", fallback: "chef-640.webp", position: "55% 40%" },
    { key: "waiter", srcset: "waiter-612.webp 612w", fallback: "waiter-612.webp", position: "42% 58%" },
    { key: "interior", srcset: "interior-640.webp 640w, interior-1200.webp 1200w", fallback: "interior-640.webp", position: "50% 35%" },
    { key: "plating", srcset: "plating-640.webp 640w, plating-1200.webp 1200w", fallback: "plating-640.webp", position: "45% 60%" },
  ]),
});

/** The message for a given waiting time: the last one whose `from` has been reached. */
export function messageFor(elapsedMs, messages = smartWaitConfig.messages) {
  let chosen = messages[0];
  for (const m of messages) if (elapsedMs >= m.from) chosen = m;
  return chosen.text;
}
