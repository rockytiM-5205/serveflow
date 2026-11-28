# The Free plan

A built-in plan with **no end date** and a **limit on orders per day**. It replaces the 2-day trial when you turn it on.

**Turn it on:** Owner Control Centre > Plans & Pricing > edit the built-in Free plan > set "Orders a day" (for example 10). Leave it empty to go back to the time-limited trial.

**What happens**
- New restaurants start on the Free plan (status FREE). It never expires and is never locked.
- A day is midnight to midnight in the restaurant's own timezone.
- An order counts toward the day if it was placed today, is not cancelled or rejected, and is paid (or claimed as paid), or was placed in the last 30 minutes. An order nobody pays for stops holding a place after 30 minutes, so a stranger cannot use up the day with fake orders. Rejecting a fake order frees its place at once.
- At the limit, new customers see "This restaurant has reached its order limit for today. Please try again tomorrow."
- The restaurant owner sees "N of limit orders used today" at 80% and a warning at the limit, with a button to open Billing.
- Choosing and paying for a paid plan moves the restaurant onto it as usual; the daily limit then no longer applies.

**Existing restaurants:** Customers > open the restaurant > "Move to Free plan" (for a trial or locked restaurant). A paying restaurant is refused (change its plan instead).

**Database:** `python manage.py makemigrations platform_admin` (new `Plan.daily_order_limit`, new `FREE` status), review, then `migrate`.
