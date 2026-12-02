# ServeFlow Smart Wait

The screen customers see while the app connects to ServeFlow (for example when the free Render server is waking up), instead of a blank
page, a browser error or a spinner. It is a UX layer: it does not make the server faster.

## Where it is used
Customer pages only: restaurant home, menu and checkout (all through `bootCustomer()` in `customer/js/restaurant.js`, plus the menu
request), marketplace, order tracking, my orders, account. The restaurant dashboard and owner centre are not wired in yet; the module
is reusable (`smartWait.ensureBackend()` or `smartWait.critical(task)`). Small actions (cart, saving) keep their small indicators.

## Files
New
- `frontend/shared/js/smart-wait-config.js`  all timings, words and pictures
- `frontend/shared/js/smart-wait-core.js`    the connection engine (no screen code, fully tested)
- `frontend/shared/js/smart-wait.js`         the screen, the picture rotation, and the two calls pages use
- `frontend/shared/css/smart-wait.css`       the look (deep green, warm off-white, mobile first, reduced-motion aware)
- `frontend/shared/assets/smart-wait/*.webp` five pictures, local WebP, 640 and 1200 px where the source allows (about 0.5 MB in all)
- `frontend/customer/smart-wait-preview.html` + `js/smart-wait-preview.js`  see every screen with a pretend server (delete before launch if you like)
- `frontend/tests/smart-wait.test.mjs`       28 tests
Changed
- `backend/config/urls.py`: `GET /api/v1/health/` and `GET /api/health/` -> `{"status":"ok","service":"ServeFlow"}`; no database, `no-store`, GET/HEAD only
- `backend/tests/test_settings.py`: tests for it
- `frontend/vercel.json`: rewrite for `/api/health/`, one-week cache for the pictures
- `frontend/shared/js/load-guard.js`: the "This page couldn't start" timer pauses while Smart Wait is showing (it fired after 15 s otherwise)
- `frontend/customer/js/{restaurant,menu,checkout,marketplace,order,my-orders,account}.js` and the seven customer `.html` files (a stylesheet link)

## The connection, step by step
1. A page calls `critical(...)` or `ensureBackend()`. If the server answered within the last 2 minutes (a refresh, a second page) nothing waits.
2. Otherwise one request to `/api/v1/health/` (never two at once). No answer within 20 s: abandoned, tried again after 1 s, 2 s, 4 s, 8 s, 8 s ...
3. The screen is built at once but only becomes visible after 400 ms (`showDelayMs`), so a server that is already awake never flashes it.
4. States: connecting -> waking up (no reply for 4 s) -> slow connection (2G, or an answer over 6 s) / offline (no requests; resumes the moment
   the browser is back online; offline time is not counted) -> unavailable (no answer for 2 minutes of online time, or 4 real server errors in a
   row) with a Try again button. There is no percentage anywhere.
5. Good answer: "You're connected" for 0.7 s, fade out, and only then does the page load its real data.
6. The page's first data request runs inside `critical()`. A connection failure there re-checks the server; if the server is fine but the data
   still fails twice: "We couldn't load this page's details" with Try again. Real answers (404 not found, ordering paused ...) go straight to the page as before.
7. Leaving the page aborts the request and stops every timer. A hidden tab does not poll.
An older server without the health endpoint (404) is treated as ready, so the frontend can be deployed before the backend.

## Words
Chosen by time waited (0, 3, 8, 20, 40, 70 s) from `smart-wait-config.js`. Under them a plain line says what is actually true ("ServeFlow
hasn't replied yet. After a quiet period it can take up to a minute to start.") and a counter shows the real time waited.

## Pictures
Food spread, kitchen, serving, dining room, plated dish. They come from this site, never the backend; a broken one is skipped; if none load
the screen shows the ServeFlow logo on a calm surface. Two of your photos carry iStock watermarks and were not used. Check you have the right to use the rest.

## Tested (automated, fake clock and network)
Already awake; cold start with doubling waits; over 30 s and over 60 s; never answers (Retry, no endless wait); internet disconnected and
back; health 500; not-JSON answer; 404 compatibility; network errors; no double requests; refreshes within and after 2 minutes;
leaving the page mid-request (aborted, no timers left); hidden tab; slow network; data failure and recovery; real errors passing through;
a broken picture and picture rotation; Retry; the screen appearing, explaining, succeeding and leaving. All existing page tests still pass.

## Not verified / limits
- I could not look at it in a real browser. Open `/customer/smart-wait-preview.html` on your phone and desktop and check the look.
- The Render health check and the screen both depend on Render and Vercel behaving as documented; try it for real by stopping the service for 15 minutes.
- The free instance still takes about a minute to wake. This makes the wait pleasant and honest; paid hosting or a pinger removes it.
- Dashboard and owner centre pages are not wired in.
