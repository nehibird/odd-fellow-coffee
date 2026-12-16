# Plan: Iced Coffee & Iced Latte Reservation System

**Project**: Odd Fellow Coffee Roasters storefront (SvelteKit 5 + SQLite + Stripe, Docker on Hostinger VPS)
**Repo**: `nehibird/odd-fellow-coffee` — default branch `main`
**Author**: Nehemiah Reese (Bird Herd Media)
**Created**: 2026-11-17
**Complexity**: Medium — 9 PRs, no new infrastructure, one external blocker (Stripe live keys)

---

## 1. What we are building

A reservation flow that lets a customer, from their phone:

1. Pick drinks — Iced Coffee and Iced Latte, with quantity
2. Pick a pickup day and a pickup time window
3. Pay up front with a card
4. Get a confirmation email with the day, window and pickup location

And lets Deborah, from the admin:

5. See a run sheet for a given day — total drinks per slot, broken down by drink, printable
6. Mark each reservation picked up or no-show
7. Cap how many drinks she will make per day and per slot, and set the order cutoff

The target customer is the school pickup line in Tonkawa: a recurring, concentrated,
zero-marketing audience in a fixed afternoon window.

### Why this is the right thing to build now

The roaster, not demand, is the binding constraint. At $9.00/lb green:

| Use of one roasted pound | Revenue | Approx. net |
|---|---|---|
| Sold as 1 lb whole bean at $28.99 | $28.99 | ~$16.65 |
| Brewed into ~10 iced drinks at $5 | ~$50.00 | ~$30 |

Drinks return roughly **2× per pound roasted**. Until an Evo One arrives, every pound
should go into cups, not bags.

---

## 2. What already exists (and what is broken)

This is **not** greenfield. There is a `/reservations` page, a `reservations` table, a
`time_slots` table with 24 seeded rows, an `/api/slots` endpoint, and an admin
reservations list. Most of it does not work. Verified findings:

| # | Finding | Evidence |
|---|---|---|
| 1 | **The reservation flow silently fakes success.** The page posts `items: [{ productId: 0, quantity: 1 }]`. `/api/checkout` looks up product `0`, finds nothing, and throws `400 Product 0 not found`. The client reads the error body, sees no `clientSecret`, and falls into its `else if (!data.clientSecret)` branch — which sets `success = true` and renders **"Reservation Confirmed!"**. No row is written. No money is taken. | `(storefront)/reservations/+page.svelte:44-75`, `api/checkout/+server.ts:75-77` |
| 2 | **Reservations are written as `confirmed` before payment.** The insert happens at session-create time and `status` defaults to `'confirmed'`. | `api/checkout/+server.ts:113-117`, `db.ts` schema |
| 3 | **The Stripe webhook never touches `reservations`.** Zero occurrences of the word. Nothing confirms a reservation on payment; nothing releases a slot on an abandoned checkout. | `api/webhook/stripe/+server.ts` |
| 4 | **`sendReservationConfirmation()` is dead code** — fully written, branded, never called from anywhere. | `lib/server/email.ts:250`; grep finds only the definition |
| 5 | **Slot capacity counts reservations, not drinks.** `available = capacity - COUNT(*)`. One parent ordering 4 lattes consumes 1 of 5 "spots". | `api/slots/+server.ts:20-25` |
| 6 | **`/reservations` is an orphan page** — not linked from the desktop nav, mobile menu, or the mobile bottom bar. | `lib/components/Header.svelte` |
| 7 | **The seeded slots are the wrong time of day.** All 24 are 07:00–11:00, Mon–Sat. School pickup is mid-afternoon. | `db.ts` SEED |
| 8 | **There is no test framework.** No `test` script, no vitest/playwright config, no test files. | `package.json` |
| 9 | **The checkout fix from 2026-11-16 is deployed but uncommitted.** `stripe.ts`, `cart/+page.svelte`, `api/checkout/+server.ts` and `api/checkout/shipping/+server.ts` are modified in the working tree on `main`. | `git status` |

So PR 1 is housekeeping, and the "reservation system" is closer to a rebuild of a broken
skeleton than a new feature. The good news: the hard parts — Stripe embedded checkout,
email templates, admin auth, the atomic-inventory pattern — are all already here and working.

---

## 3. Patterns to mirror

| Category | Source | Pattern to follow |
|---|---|---|
| Atomic inventory | `api/checkout/+server.ts:24-48` | The drops branch wraps a conditional `UPDATE ... WHERE (available - sold) >= ?` in `db.transaction()` and throws if `result.changes === 0`. **Capacity holds must use exactly this shape** — not read-then-write. |
| Migrations | `lib/server/db.ts:38-57` | Append to the `alterStatements` array; each statement is wrapped in `try/catch` so re-running is safe. No migration tool. |
| Settings | `lib/server/db.ts` `getSetting`/`setSetting` + `SETTINGS_SEED` | Operational knobs live in `site_settings` with `INSERT OR IGNORE` seeds (see `bread_lead_days`, `bread_delivery_days`). Drink caps and cutoffs go here, not in code. |
| API shape | `api/admin/slots/+server.ts` | `isAuthenticated(cookies)` guard first, `throw error(401)`, then prepared statements, return `json()`. |
| Cron auth | `api/cron/daily-digest/+server.ts:17-26` | `?secret=<CRON_SECRET>` with admin-cookie fallback. |
| Email | `lib/server/email.ts` | `emailShell()` + `BRAND` tokens + `esc()` on every interpolation. Send in `try/catch` so a mail failure never fails the webhook. |
| Admin UI | `(admin)/admin/reservations/+page.svelte` | Svelte 5 runes (`$state`), Bootstrap 5 / Larkon classes, `onMount` fetch, status badge map. |
| Storefront UI | `(storefront)/cart/+page.svelte` | Tailwind, `text-medium-carmine` accent, embedded Stripe mounted into a `bind:this` div with a "Back" escape hatch and `destroy()` on unmount. |

No existing pattern for: scheduled-capacity-by-quantity, or tests. Those are new.

---

## 4. Decisions to make before PR 2

| # | Decision | Recommendation | Who |
|---|---|---|---|
| D1 | Drink menu and price | Iced Coffee **$5.00**, Iced Latte **$6.00**. Round numbers matter in a car line. | Caleb + Deborah |
| D2 | Tax treatment | **Price tax-inclusive** — $5 is $5 at the window, tax remitted out of it. Simpler than Stripe Tax for a pickup line, but it **requires the OKTAP sales tax permit** (already on the to-do list). Alternative: enable Stripe `automatic_tax` and show $5.46. | Nehemiah + Caleb |
| D3 | Order cutoff | **8:00 PM the night before.** Cold brew needs a 12–24h steep, so same-day ordering is not physically possible for iced coffee. Configurable via `site_settings`. | Deborah |
| D4 | Daily cap | **Start at 12 drinks/day.** At ~10 drinks/lb that is 1.2 lb/day — already 4× current weekly output of ~3 lb. Raise it only after a week of real demand. | Deborah |
| D5 | Pickup location and window | One slot to start: **2:45–3:15 PM, Mon–Fri**, at a named spot. Multiple windows is a later setting change, not a code change. | Deborah |
| D6 | Cancellation policy | No self-serve cancellation in v1. "Reply to this email" — matches the existing reservation email copy. | Nehemiah |

---

## 5. Non-code gates (do not skip)

| Gate | Status | Notes |
|---|---|---|
| **ODAFF — are milk drinks in scope?** | **UNVERIFIED — blocking for lattes** | An iced latte is a TCS food (milk, pH > 4.6, aw > 0.85). Deborah holds a TCS certification, which is why this is likely fine, but the scope of what the Local Food Freedom Act permits for TCS drinks prepared at home has **not been confirmed with ODAFF**. Call **(405) 522-6119** before selling a single latte. Iced black coffee is the lower-risk starting point if the answer is unclear. |
| **ODAFF producer registration** | Printed, not mailed | $15 form + check. Still open from the earlier session. Resolve one-vs-two producers on the same call. |
| **Sales tax permit (OKTAP, ~$20)** | Not started | Prepared drinks are taxable in Oklahoma. Required before D2 either way. |
| **Stripe live keys** | **Blocking for real money** | Needs Caleb to complete onboarding with EIN `42-4744593` + the business bank account. The live webhook signing secret differs from test — the endpoint must be re-registered. Everything in PRs 1–7 can be built and verified in test mode. |
| **Labeling** | In progress | Mostly a packaged-goods concern; a cup handed over in person is a different case, but confirm on the ODAFF call. |

---

## 6. The PRs

Nine PRs. Every one of them is independently mergeable and leaves the site working.
Branch from `main`, one PR per branch, `gh pr create`.

---

### PR 1 — `chore/commit-deployed-checkout-fix`

**Why first:** four files are modified in the working tree and already running in
production. Until they are committed, every later branch diff is contaminated.

- Commit the deployed 2026-11-16 ZIP-up-front shipping fix: `lib/server/stripe.ts`,
  `routes/(storefront)/cart/+page.svelte`, `routes/api/checkout/+server.ts`,
  `routes/api/checkout/shipping/+server.ts`
- Decide the fate of `api/checkout/shipping/+server.ts` — it was the
  `update_shipping_details` callback target and is now unreachable. Delete it or leave a
  comment saying why it stays.
- Delete the stale `feature/dynamic-shipping` branch (local + origin) if it is superseded.
- Keep the `LEGAL/` folder and the `SESSION-*.md` files out of this PR.
- Leave `.mcp.json` and `admin/package-lock.json` for a separate chore commit.

**Validate:** `npm run build` succeeds; `git status` clean for `src/`.
**Risk:** none. **Size:** XS.

> **Side finding, unrelated to this feature:** the `origin` remote URL has a GitHub PAT
> embedded in it in plaintext in `.git/config`. Rotate that token and switch the remote to
> SSH or a credential helper. Not part of this plan; worth doing this week.

---

### PR 2 — `feat/drink-reservations-schema`

Data model only. No behaviour change, nothing user-visible. Deployable on its own.

- **Products:** add a `drinks` category. Seed Iced Coffee and Iced Latte (per D1) with
  `active = 0` so they cannot be bought until the flow exists.
- **`time_slots`:** add via `alterStatements`
  - `slot_type TEXT DEFAULT 'pickup'` — `'drinks'` for the afternoon windows
  - `capacity_drinks INTEGER DEFAULT NULL` — max drinks (not reservations) per slot
- **`reservations`:** add via `alterStatements`
  - `stripe_session_id TEXT` — ties a reservation to its payment
  - `drink_count INTEGER DEFAULT 0` — denormalised sum, the unit capacity is measured in
  - `total_cents INTEGER DEFAULT 0`
  - `pickup_location TEXT`
  - `picked_up_at DATETIME`, `no_show INTEGER DEFAULT 0`
  - Change the effective default status to `'pending'` in code paths (the column default
    stays `'confirmed'` for existing rows; new inserts pass `'pending'` explicitly)
- **Indexes:** `CREATE INDEX IF NOT EXISTS idx_res_date_slot ON reservations(reservation_date, time_slot)` and `idx_res_session ON reservations(stripe_session_id)`
- **Settings seed** (`INSERT OR IGNORE`):
  - `drinks_enabled` = `0`
  - `drinks_daily_cap` = `12`
  - `drinks_cutoff_hour` = `20` (8 PM night before)
  - `drinks_pickup_location` = TBD from D5
  - `drinks_order_days` = `monday,tuesday,wednesday,thursday,friday`
- Back up the production DB (`data/odd-fellow.db.bak-<ts>`) **before** the deploy that
  carries this, as with the bakery disable.

**Validate:** deploy, `sqlite3 data/odd-fellow.db "PRAGMA table_info(reservations);"` shows the
new columns; `/api/products` output unchanged; site renders.
**Risk:** low — additive only. **Size:** S.

---

### PR 3 — `feat/reservation-capacity-engine`

The brain. Pure server logic plus the first tests in this repo.

- **New** `src/lib/server/reservations.ts`:
  - `getDrinkSlots(date)` — active `slot_type='drinks'` slots for that weekday
  - `getSlotAvailability(date)` — for each slot, `capacity_drinks − SUM(drink_count)` over
    non-cancelled reservations; plus the day-level `drinks_daily_cap` ceiling applied
    across all slots
  - `isDateOrderable(date, now)` — enforces `drinks_order_days` and the
    `drinks_cutoff_hour` rule (an order for day D must land before cutoff on D−1), in
    **America/Chicago**, not server-local time
  - `holdCapacity(tx, date, slot, drinkCount)` — **mirrors the drops pattern exactly**: a
    conditional `UPDATE`-shaped guard inside `db.transaction()`, throwing on
    `changes === 0`. Two parents must not both get the last cup.
  - `releaseCapacity(sessionId)` — used by the expiry path
  - Named constants, no magic numbers; errors thrown with messages fit for a customer
- **Rework** `/api/slots` to return drink-aware availability: `{ id, start_time, end_time,
  available_drinks, sold_out }`. Keep the legacy response shape behind the existing
  no-`date` branch so nothing else breaks.
- **Introduce vitest** — `npm i -D vitest`, add `"test": "vitest run"`, and
  `src/lib/server/reservations.test.ts` using an in-memory SQLite DB:
  - capacity decrements by drink count, not row count (regression for finding #5)
  - a slot at capacity returns `sold_out`
  - concurrent holds for the last cup — exactly one wins
  - cutoff boundary: 7:59 PM vs 8:01 PM on the day before, Central time
  - a non-ordering weekday is rejected
  - a cancelled reservation frees its capacity

This repo has no coverage baseline; the global 80% rule cannot be met repo-wide in this PR
and that is not the goal here. The target is **100% of `reservations.ts` branch coverage** —
the money-and-scarcity logic — and that is the gate for this PR.

**Validate:** `npm run test` green; `npm run check` clean.
**Risk:** medium — timezone handling is the classic bug here. The VPS runs UTC; a naive
`new Date()` cutoff will be 6 hours off and silently close orders at 2 PM.
**Size:** M. **Review:** `/code-review`.

---

### PR 4 — `feat/reservation-checkout`

The money path.

- **`/api/checkout`** — rewrite the `reservationData` branch so it is a real branch, not a
  fall-through into the regular product path:
  - Accept real drink line items (`productId`, `quantity`) and validate each against
    `products WHERE category='drinks' AND active=1`
  - Validate `date` + `timeSlot` against `isDateOrderable` and `getSlotAvailability`
  - In one transaction: hold capacity → insert the order → insert the reservation with
    `status='pending'`, `drink_count`, `total_cents`, `pickup_location`
  - Return `409` with a customer-readable message when the slot filled between page load
    and submit
  - Keep `collectShipping = !reservationData` — pickup needs no address. Already correct.
- **Webhook `checkout.session.completed`** — add a reservation arm:
  - Look up `reservations WHERE stripe_session_id = ?`; flip `pending` → `confirmed`
  - Call the dead `sendReservationConfirmation()` — extend its signature to carry drinks,
    total and pickup location
  - Add `sendOwnerReservationNotification()` alongside the existing owner-order email so
    Deborah knows the moment a drink is sold
  - Every send in `try/catch` — a mail failure must not 500 the webhook
- **Webhook `checkout.session.expired`** — `releaseCapacity(session.id)` and set the
  reservation to `expired`, mirroring the drop-inventory release already in that handler.
- Fix finding #2 as a side effect: nothing reaches `confirmed` without a paid session.

**Validate:**
- Test-mode end-to-end with card `4242…`: reservation goes `pending` → `confirmed`, both
  emails arrive, `drink_count` is right
- Abandon a session, trigger expiry, confirm capacity returns
- `stripe trigger checkout.session.completed` against the deployed webhook
- Over-order a full slot → `409`, no row written

**Risk:** HIGH — this is the payment path and the scarcity path. **Size:** M.
**Review:** `/code-review` **and** `/security-scan` (touches payments). Required by the
project's own security-review trigger list.

---

### PR 5 — `feat/reservation-storefront`

The customer-facing flow. Rewrite `(storefront)/reservations/+page.svelte`; keep the Stripe
mounting pattern, throw away the rest.

- Flow: **pick drinks (qty steppers) → pick day → pick slot → name + email → pay**
  - Running total, and "ready 2:45–3:15 PM Thursday" restated before the pay button
  - Slots show real remaining counts; sold-out slots disabled, not hidden
  - Days outside `drinks_order_days` or past cutoff are disabled with the reason shown
    ("Ordering for Thursday closes tonight at 8 PM")
  - Pickup location shown before payment, not only in the email
- **Delete the false-success branch** (finding #1). An absent `clientSecret` is an error
  and must read as one. This is the single most important line in the PR.
- Handle `409` specifically: refresh availability and tell them the slot just filled.
- **Wire up navigation** (finding #6): desktop nav, mobile menu, and the mobile bottom bar
  in `Header.svelte` — plus a home-page CTA. An unlinked page earns nothing.
- Gate the whole page on the `drinks_enabled` setting so this can merge and deploy dark.
- Mobile-first: this is used one-handed, in a car line, in sunlight. Large tap targets.

**Validate:** full purchase on a real phone in test mode; Lighthouse mobile pass; verify the
page is reachable from every nav surface; verify it 404s/hides cleanly when `drinks_enabled=0`.
**Risk:** low-medium. **Size:** M. **Review:** `/code-review`.

---

### PR 6 — `feat/admin-drink-run-sheet`

Without this the feature does not work in real life. Deborah needs to know what to make.

- **New** `(admin)/admin/drinks/+page.svelte` + `api/admin/drinks/+server.ts`:
  - Date picker, default today
  - Per slot: total drinks, broken out by drink, then the customer list (name, drinks, status)
  - A day total at the top — the number she actually brews to
  - `@media print` stylesheet: the run sheet prints on one page, no sidebar
- **Status transitions:** "Picked up" and "No-show" buttons → `PUT /api/admin/reservations`
  (that endpoint is currently GET-only). Guarded by `isAuthenticated`.
- **Extend `(admin)/admin/slots`** to manage `slot_type` and `capacity_drinks`, so afternoon
  drink windows are created in the UI rather than by hand in SQL.
- **Extend `(admin)/admin/settings`** with the five `drinks_*` settings from PR 2 — including
  the `drinks_enabled` master switch and the daily cap, so Deborah can throttle herself
  without a deploy.

**Validate:** create an afternoon drinks slot in the UI; place a test reservation; it appears
on the run sheet; print preview is clean; mark picked up and see it persist.
**Risk:** low. **Size:** M.

---

### PR 7 — `feat/reservation-reminders`

- Extend `api/cron/daily-digest` (or add `api/cron/drink-reminders`) following the existing
  `?secret=<CRON_SECRET>` pattern:
  - **Morning, to Deborah:** today's run sheet as an email — totals per slot per drink
  - **Pickup-day, to each customer:** "Your 2 iced lattes are ready 2:45–3:15 PM at
    <location>"
- Schedule from the existing n8n instance (`https://n8n.birdherd.media`). Per the project's
  critical rules, **deploy the workflow via the n8n API** (`PUT /api/v1/workflows/{id}`),
  never by editing local JSON only.
- Guard against double-sends with a `reminder_sent_at` column.

**Validate:** fire the endpoint with the secret against a seeded day; both emails arrive;
fire it twice and confirm no duplicates.
**Risk:** low. **Size:** S.

---

### PR 8 — `chore/drinks-go-live`

Configuration and the live switch. Code-light, consequence-heavy.

1. Back up the production DB.
2. Seed the real afternoon slots (D5) with `capacity_drinks` from D4; deactivate the 24
   stale 07:00–11:00 slots so they stop appearing (finding #7).
3. Set `drinks_pickup_location`, `drinks_cutoff_hour`, `drinks_daily_cap`.
4. Activate the Iced Coffee and Iced Latte products at the D1 prices.
5. **Swap Stripe to live keys** — `STRIPE_SECRET_KEY`, `PUBLIC_STRIPE_PUBLISHABLE_KEY` — and
   **re-register the webhook endpoint in live mode**, then put the *live* signing secret in
   `STRIPE_WEBHOOK_SECRET`. The test secret will not validate live events and every webhook
   will 400 silently. This is the step most likely to be fumbled.
6. Flip `drinks_enabled` to `1`.
7. Smoke test with a **real card, one real $5 drink**, then refund it from the Stripe
   dashboard. Verify: reservation `confirmed`, both emails, run sheet, capacity decremented.
8. Confirm the Stripe payout bank account is the LLC's account, not a personal one.

**Validate:** the real-card smoke test above, plus `0` Stripe errors in `docker compose logs web`
after an hour.
**Risk:** HIGH — operational, not technical. **Size:** S.
**Blocked by:** Caleb's Stripe onboarding, and the ODAFF answer on milk drinks.

---

### PR 9 — `feat/drink-subscriptions` *(post-launch, optional)*

Only after a week of real reservations.

- "Every school day" / "Mon-Wed-Fri" recurring drinks, or a prepaid 10-drink punch card
- `createSubscriptionCheckout()` already exists and already handles recurring intervals;
  drinks need `shippingCents = 0` and a pickup slot instead of an address
- A punch card is simpler and better for cash flow: one $45 payment for 10 drinks, with a
  `credits_remaining` column. Recommend the punch card over a Stripe subscription.

**Risk:** medium (recurring billing + no-show policy). **Size:** M.

---

## 7. Dependency order

```
PR 1 (commit deployed fix)
  └─> PR 2 (schema)
        └─> PR 3 (capacity engine + tests)
              └─> PR 4 (checkout + webhook)   ──┐
                    └─> PR 5 (storefront UI)    ├─> PR 8 (go live)
              └─> PR 6 (admin run sheet)      ──┤
                    └─> PR 7 (reminders)      ──┘
                                                 └─> PR 9 (subscriptions, later)
```

PR 6 depends only on PR 3's schema and engine, so it can be built in parallel with PRs 4–5.
PR 8 cannot merge until Caleb's Stripe onboarding and the ODAFF answer land.

---

## 8. Risk register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| ODAFF says home-prepared milk drinks are not permitted | Medium | **Kills the latte half** | Call (405) 522-6119 **before PR 2**. Iced black coffee is the fallback and still carries the 2× per-pound economics. |
| Live webhook secret not swapped with the keys | Medium | Payments succeed, reservations never confirm, nobody notices | Explicit step 5 in PR 8 + verify a live event in the Stripe dashboard's webhook log |
| Cutoff computed in UTC on a UTC VPS | **High** | Orders close at 2 PM instead of 8 PM | Explicit America/Chicago handling in `reservations.ts`, with a boundary test. The project has been bitten by exactly this before — the datasync cron TZ bug. |
| Two customers take the last cup | Medium | Oversell, angry parent | Atomic conditional UPDATE in a transaction, mirroring the drops pattern; concurrency test in PR 3 |
| Demand exceeds roaster capacity | **High** | Deborah cannot fulfil, reputation damage on day one | Start at 12 drinks/day (D4), admin-adjustable with no deploy. Selling out is a good problem; failing to deliver is not. |
| No sales tax permit when drinks go live | High | Tax liability accrues from the first sale | OKTAP permit before PR 8 — it is ~$20 and already on the to-do list |
| Reservation taken, customer never shows | Medium | Wasted pound, but paid for | Paid up front, so the loss is the milk and the time. Track `no_show` from PR 6 and revisit if it exceeds ~10%. |
| Scope creep into merch/Christian imagery/subscriptions | Medium | Launch slips | Those are separate PRs on the main to-do list, not this plan |

---

## 9. Validation commands

```bash
cd "/Volumes/Media/Documents/Work/Birdherd Media/OddFellowCoffee"

npm run check        # svelte-check / tsc
npm run lint         # prettier + eslint
npm run test         # vitest — exists from PR 3 onward
npm run build        # must succeed before any deploy

# Deploy (established path)
rsync -az --delete ./ <vps>:/opt/odd-fellow-coffee/
ssh <vps> 'cd /opt/odd-fellow-coffee && docker compose up -d --build web'

# Post-deploy checks
curl -s https://oddfellowcoffee.com/api/products | jq
curl -s 'https://oddfellowcoffee.com/api/slots?date=2026-11-20' | jq
ssh <vps> 'docker compose -f /opt/odd-fellow-coffee/docker-compose.yml logs web --since 1h | grep -ci stripeinvalidrequest'

# Always back up before a schema or data change
ssh <vps> 'cp /opt/odd-fellow-coffee/data/odd-fellow.db /opt/odd-fellow-coffee/data/odd-fellow.db.bak-$(date +%s)'
```

---

## 10. Acceptance criteria

- [ ] A customer can reserve 2 iced lattes for tomorrow's 2:45 PM window from a phone and pay by card
- [ ] They receive a confirmation email naming the drinks, the window and the pickup location
- [ ] Deborah receives an alert at the moment of sale
- [ ] The slot's remaining count drops by **2**, not by 1
- [ ] A full slot cannot be oversold under concurrent requests
- [ ] Ordering for tomorrow is refused after 8:00 PM **Central**
- [ ] An abandoned checkout returns its capacity within the Stripe expiry window
- [ ] Deborah can print a one-page run sheet for any day and mark each order picked up
- [ ] Deborah can change the daily cap and the cutoff without a deploy
- [ ] `/reservations` is reachable from the desktop nav, mobile menu and mobile bottom bar
- [ ] The false-success path is gone — a failed reservation never says "Confirmed"
- [ ] `reservations.ts` has full branch coverage; `npm run check`, `lint`, `test`, `build` all pass
- [ ] One real card transaction completed and refunded in live mode
- [ ] ODAFF has confirmed, on the record, that the drinks being sold are in scope

---

## 11. Rough effort

| PR | Work |
|---|---|
| 1 — commit deployed fix | 20 min |
| 2 — schema | 1 h |
| 3 — capacity engine + tests | 3–4 h |
| 4 — checkout + webhook | 3–4 h |
| 5 — storefront UI | 4–5 h |
| 6 — admin run sheet | 3–4 h |
| 7 — reminders | 2 h |
| 8 — go live | 1–2 h + waiting on Caleb |
| **Total to live** | **~18–23 h** across 8 PRs |
| 9 — subscriptions/punch card | +4–6 h, later |

The critical path is not engineering. It is **Caleb's Stripe onboarding** and **the ODAFF
phone call**. Both can be started today, in parallel with PR 1.
