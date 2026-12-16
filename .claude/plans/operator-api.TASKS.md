# Operator API — task list (every item is a code change)

Companion to `operator-api.plan.md`. Ledger of record: `operator-api.PROGRESS.md`.
Loop prompt: `operator-api.LOOP.md`.

## Decisions — LOCKED, do not re-ask

| # | Decision | Chosen |
|---|---|---|
| 1 | Key model | **Scoped keys**, hashed in DB, parent/child delegation with strict-subset rule |
| 2 | Off-session card charging | **OFF by default.** Invoices + payment links only. Scope `charges:offsession` exists but is never granted by default |
| 3 | Audit log | **Mandatory** on every mutation |
| 4 | Price floors | **Enforce.** Add `products.floor_price_cents`, reject writes below it |
| 5 | Shared `ADMIN_USERNAME`/`ADMIN_PASSWORD` | **Leave in place.** API uses `api_keys`; do not touch storefront login mid-build (rotating it needs a rebuild and would lock Deborah out). Revisit after PR8 |
| 6 | Money ceilings | **$200 per charge, $500 per rolling 24h**, stored in `site_settings` so they change without a deploy |

---

## PR0 — `fix/subscription-intake` (prerequisite)

**T0.1 — `invoice.payment_succeeded` handler**
- `src/routes/api/webhook/stripe/+server.ts` — new `if (event.type === 'invoice.payment_succeeded')` block after the `customer.subscription.updated` block (~line 431).
- On `billing_reason === 'subscription_cycle'`: look up by `stripe_subscription_id`, write `current_period_end` from `invoice.lines.data[0].period.end`, and **advance `next_delivery_date`** only if it is null or in the past.
- Read the period from the **invoice line**, not `subscription.current_period_end` — the newer API moved it to the item, which is the `svelte-check` error at `+server.ts:94`.
- Idempotent: re-delivery of the same `event.id` must not double-advance. Add `processed_stripe_events(event_id TEXT PRIMARY KEY, ts)` and bail early on a known id.

**T0.2 — CT date arithmetic**
- New `src/lib/server/dates.ts`: `todayInChicago(): string`, `addDaysChicago(iso, n): string`, `isBeforeTodayChicago(iso): boolean`. Mirror the existing timezone handling in `src/lib/server/reservations.ts` — do not write a second tz parser.
- Replace UTC maths in `src/routes/api/admin/subscriptions/+server.ts:27-38` and in the new T0.1 handler.
- **Write the boundary tests first**: `src/lib/server/dates.test.ts` — a delivery recorded 7pm CT must land on that CT date, not the next UTC one.

**T0.3 — digest overdue catch-up**
- `src/routes/api/cron/daily-digest/+server.ts:40` — change `s.next_delivery_date = ?` to `s.next_delivery_date <= ?` using `todayInChicago()`.
- Owner digest must label overdue rows distinctly from due-today rows.
- Covers the real failure: Dec 2 slipped and reminders stopped for 13 days.

**T0.4 — Stripe webhook event subscription** ⚠️ **NEEDS NEHEMIAH'S EXPLICIT YES — NOT AUTONOMOUS**
- Add to the live endpoint: `invoice.payment_succeeded`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`.
- This is a change to the Stripe **account**, so the loop must stop and ask if no yes is on record.
- Code half (T0.1-T0.3) proceeds regardless.

**Validate**: `npm run test` · a replayed webhook event advances nothing twice · digest returns the overdue sub.

---

## PR0.5 — `fix/webhook-handler-idempotency` (raised by /code-review on PR0, NOT fixed in PR0)

**T0.5.1 — make each webhook handler branch individually idempotent.**
PR0 added claim/complete/release around the whole handler, which fixes *lost* and *concurrent*
events. It does NOT make a RETRY correct, because the individual branches bail out early on their
own partial state:

- Reservation branch: `confirmReservation()` flips the reservation to `confirmed`, then the
  unguarded `UPDATE orders SET status='confirmed'` can throw. On retry `confirmReservation` returns
  `already_confirmed` and the handler returns early — the order row stays `pending` forever and the
  confirmation email is never sent.
- One-time-order branch: `UPDATE orders` and the stock decrement land before a later unguarded
  read. A throw after them replays the **stock decrement** on retry, double-decrementing inventory
  for a single order.

Fix shape: make each branch's writes a single `db.transaction()`, or guard each write with a
conditional `UPDATE ... WHERE status = <expected>` so a replay is a no-op. Needs a test per branch
that throws after the first write and asserts the retry converges.

**Why not in PR0**: PR0 is the intake fix that unblocks the Stripe events; this is a correctness
refactor of three pre-existing handler branches with no new tests for them, and bundling it would
have put an unreviewed inventory refactor on the critical path. Scheduled explicitly rather than
left implicit. Not a blocker for PR1-PR8.

## PR1 — `feat/api-keys-core`

**T1.1 — schema** (additive only, append to `alterStatements` / `CREATE TABLE IF NOT EXISTS` in `src/lib/server/db.ts:71`)
```sql
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  owner_user_id INTEGER,
  parent_key_id INTEGER,
  scopes TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_used_at TEXT, expires_at TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT, created_by_key_id INTEGER
);
CREATE TABLE IF NOT EXISTS api_key_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id INTEGER, ts DATETIME DEFAULT CURRENT_TIMESTAMP,
  method TEXT, path TEXT, scope_used TEXT,
  target_table TEXT, target_id TEXT, request_id TEXT,
  status_code INTEGER, before_json TEXT, after_json TEXT
);
CREATE TABLE IF NOT EXISTS processed_stripe_events (event_id TEXT PRIMARY KEY, ts DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY, api_key_id INTEGER, endpoint TEXT,
  request_hash TEXT, response_json TEXT, status_code INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```
- Indexes: `api_keys(prefix)`, `api_key_audit(key_id, ts)`, `idempotency_keys(created_at)`.

**T1.2 — `src/lib/server/apikeys.ts`** (all logic here; route files stay thin so vitest can reach it)
- `SCOPES` frozen array; `mintKey({name, scopes, parentKeyId, expiresAt})` → `{plaintext, prefix, id}`, bcrypt-hashed (bcrypt is already a dep in `admin/`), plaintext returned **once**.
- `verifyKey(db, presented)` → lookup by prefix, one bcrypt compare, reject non-active/expired, touch `last_used_at`.
- `hasScope(key, scope)`; `assertSubset(parentScopes, childScopes)` — throws if the child asks for anything the parent lacks.
- `revokeKey(db, id)` — cascades to descendants via recursive CTE on `parent_key_id`.
- Format `ofc_live_<8-char prefix>_<32-byte base64url secret>`; `randomBytes`, never `Math.random`.

**T1.3 — tests** `src/lib/server/apikeys.test.ts`, temp DB per test, mirroring `reservations.test.ts`
- Valid key verifies; wrong secret fails; revoked fails; expired fails; unknown prefix fails.
- Child cannot exceed parent; revoking a parent kills grandchildren.
- Plaintext never persisted — assert no row contains it.
- Extend `vitest.config.ts` coverage `include` to add `src/lib/server/apikeys.ts` at the same thresholds.

**Validate**: `PATH="/opt/homebrew/opt/node@20/bin:$PATH" npm run test` · coverage gate holds.

---

## PR2 — `feat/api-v1-guard`

**T2.1 — `src/lib/server/apiauth.ts`**: `requireScope(event, scope)` → reads `Authorization: Bearer`, calls `verifyKey`, 401 unknown/revoked, **403 valid-but-unscoped** (distinct codes), returns the key row.
**T2.2 — audit wrapper**: `withAudit(event, key, fn)` writes one `api_key_audit` row per mutation incl. `before_json`/`after_json`, and a `request_id` echoed in an `X-Request-Id` response header.
**T2.3 — per-key rate limit** in `src/lib/server/ratelimit.ts`, extracted from the IP limiter at `auth.ts:25` rather than duplicated. Default 120 req/min per key; money endpoints 10/min.
**T2.4 — `src/routes/api/v1/whoami/+server.ts`**: returns key name, scopes, parent, expiry. The canary for every later PR.
**T2.5 — error envelope**: `{ ok, data, error }` per `patterns.md`; never leak SQL or stack traces.

**Validate**: live curl — no header 401, bad key 401, good key 200, unscoped 403, 121st request 429, audit row exists.

---

### Carried into PR3 from the PR2 review — NOT optional

**Nothing structurally requires an `/api/v1` route to call `authorize`.** `vitest.config.ts`
collects only `src/lib/server/**`, so route files are uncovered by tests, and `hooks.server.ts` has
no `/api/v1` guard. A PR3 route that simply forgets the guard is **unauthenticated**, and no test,
type or gate notices. Before adding read endpoints, add one of:
- a `handle` hook that refuses any `/api/v1/*` response lacking the `x-request-id` header the
  envelope always sets (cheap canary, catches a forgotten guard), or
- a thin route-level test harness so each endpoint's auth wiring is asserted.

Also carried: `api_key_audit` has **no retention or pruning**. `idempotency_keys` at least has
`idx_idempotency_created`. Add an index on `api_key_audit(ts)` and decide a retention window before
the table is relied on.

## PR3 — `feat/api-v1-reads`
`src/routes/api/v1/{products,orders,subscriptions,reservations,slots,drops,settings}/+server.ts` — `GET` list + `GET /[id]`, each gated on its `*:read` scope, cursor pagination (`?limit` ≤100, `?after`), shared query helpers extracted to `src/lib/server/queries.ts`.
**Also fixes**: the `/api/subscriptions` IDOR — v1 must require a scope, never bare email. Do not reproduce it.

---

### Carried into PR4 from the PR3 review — NOT optional

**The structural `/api/v1` guard withholds the RESPONSE, not the EFFECT.** It runs after
`resolve()`, so for PR4's mutation routes the write has already landed by the time an unguarded
response is refused. It is also satisfied by the ENVELOPE, not by authorization — a route that calls
`apiSuccess`/`apiError` without ever calling `authorize` passes it — and statuses 404/405 skip it
entirely. The code says "backstop, not the primary control", which is accurate; the gap is that
there is still no primary control, and PR4 is where that stops being theoretical.

Fix in PR4, before any write endpoint: make the guard a PRE-resolve check, or require every write
route to go through a shared `withScope(scope, handler)` wrapper that cannot be bypassed, so the
authorization happens before the mutation rather than being audited after it.

**Also deferred from PR3**: `rootKeyId`/`delegationDepth` each keep an unreachable
post-loop return (required by the type system) that the mint-time depth cap now makes
unreachable — 4 uncovered statements in `apikeys.ts`. Aggregate coverage still passes; not worth
contriving a test for.

## PR4 — `feat/api-v1-catalog-writes`
- `POST/PATCH /api/v1/products` — reuse the `validateProduct()` shape from `api/admin/products/+server.ts:14`, **extracted to `src/lib/server/validators.ts`** so the Express admin can call the same one.
- **Floor guard**: add `products.floor_price_cents`; reject `price_cents < floor_price_cents` with 422. Backfill floors from `OWNER-BUSINESS-CONTEXT-2026-02-04.md` ($10.00 / $15.00 / $13.00 / $25.00) — additive UPDATE, no deletes.
- Settings, slots, drops writes. `PATCH` is partial-update; never blank a column that was omitted.

---

## PR5 — `feat/api-v1-deliveries`
- `POST /api/v1/subscriptions/[id]/fulfil` — same semantics as the admin button, CT dates, writes `last_fulfilled_at` + advances `next_delivery_date`. Accepts an explicit `delivered_on` so a missed day can be backfilled (exactly what I did by hand on Dec 7 and Dec 15).
- `POST .../skip` — **skip-a-week**: Stripe `pause_collection` for one cycle + local `next_delivery_date` advance. This is the 48 g/day fix.
- `POST .../reschedule`, `POST .../cancel` (reason required).
- Atomic: conditional `UPDATE` inside `db.transaction()`, mirroring `api/checkout/+server.ts:24-48`.

---

## PR6 — `feat/api-v1-charges` ⚠️ money path
- `POST /api/v1/charges/invoice` — Stripe invoice or payment link to an existing customer. **No raw card data, ever.**
- `POST /api/v1/charges/refund` — scope `charges:refund`.
- `Idempotency-Key` header **required**; store in `idempotency_keys`, replay the stored response on repeat, and pass through to Stripe.
- Ceilings from `site_settings`: `max_charge_cents` 20000, `max_24h_cents` 50000 → 422 above.
- Off-session `PaymentIntent` behind `charges:offsession`, **not granted by default**.
- Mandatory: `/code-review` with explicit file paths, then `/security-scan`. Clear every CRITICAL before merge.
- **Never run a real-card transaction to test.** Use Stripe test mode or assert on the request built.

---

## PR7 — `feat/api-v1-keys`
`POST /api/v1/keys` (scope `keys:create`, enforces `assertSubset`), `GET /api/v1/keys`, `DELETE /api/v1/keys/[id]` (cascade). Plaintext shown once and never logged — assert it is absent from `api_key_audit`.

## PR8 — `docs/api`
`API.md`: auth, scopes table, every endpoint, curl examples, idempotency, rate limits, delegation. Caleb's first key minted **out of band** — the value goes to Nehemiah, never into chat, a commit, or the ledger.

## PR9 — later, do not start
Website content writes. Blocked until PR4 ships.

---

## Standing engineering notes (learned the hard way)

- Tests need Node 20: `PATH="/opt/homebrew/opt/node@20/bin:$PATH" npm run test`.
- `/code-review` must be given **explicit file paths** or it reviews the wrong repo. `/security-review` cannot run (needs cwd = repo); use `/security-scan`.
- `git stash` is unreliable on the `/Volumes/Media` NAS mount — use file copies to the scratchpad to compare against a pristine tree.
- Run `prettier --check` against the BASE first; only format files that were already clean, or a one-word change becomes a whole-file reformat.
- `npm run check` has **7 pre-existing errors / 2 warnings** on main. T0.1 should remove one of them (`+server.ts:94`). Never let the count rise.
- Never `cp` the SQLite DB — WAL mode. `sqlite3 data/odd-fellow.db ".backup out.db"`, verify row counts.
- Deploy: back up DB → `rsync -az ./src/` + explicit files, **never** `rsync --delete ./` → `docker compose up -d --build web`. A schema change touches a DB **shared with the `admin` Express service** — restart both.
- `$env/static/private` inlines at build time: env changes need a **rebuild**, not a restart.
- Push with an inline PAT and **no `-u`** so the token never lands in `.git/config`.
- `/opt/deploy/deploy.sh` returns `rc=3` for this project by design until multi-service support exists.

---

## PR4 review — disposition of all 8 findings

| # | Sev | Finding | Disposition |
|---|-----|---------|-------------|
| 1 | HIGH | `active: body.active !== false ? 1 : 0` reactivates inactive products on any PATCH | **FIXED** — `=== undefined ? 1 : x ? 1 : 0`, matching validateSlot. Real bug, and it predates PR4: the admin PUT had it too, so the editor was reactivating products as well. Three tests. |
| 2 | HIGH | `PRICE_FLOORS_BY_NAME` matches no product, so no floor is ever set | **NOT A DEFECT IN PRODUCTION — verified both ways.** All four names exist in the live database (`sqlite3 … SELECT name FROM products WHERE name IN (…)` returned all four). The reviewer read the **untracked February dev copy** at `data/odd-fellow.db` and the `SEED` block, which carry the older names (`House Blend`, `Sourdough Loaf`, …). Residue accepted below. |
| 3 | MED | `createProduct` can mint a `drinks` product; admin POST refuses it | **FIXED** — 422 on create, so the API is not the back door around the reservation setup. |
| 4 | MED | `opens_at`/`closes_at` are arbitrary strings, compared lexicographically to `toISOString()` | **FIXED** — `isLocalTimestamp` enforces `YYYY-MM-DDTHH:MM[:SS[.mmm]][Z]`. A space-separated timestamp would have published a drop to the storefront immediately (`' '` < `'T'`), free text would have hidden it forever behind a 201. |
| 5 | MED | `String(true)` → `"true"`, which no reader understands | **FIXED** — booleans store as `'1'`/`'0'`, the form `drinksEnabled()` tests. |
| 6 | LOW | the anonymous-write 401 returned before the security-header block | **FIXED** — the response is replaced, not returned, so it picks up the headers like every other path. |
| 7 | LOW | `image` had no type or length check | **FIXED** — string-or-null, capped at 255. An object used to throw inside the transaction and surface as an opaque 500. |
| 8 | LOW | a `SQLITE_BUSY` from `authorize` was reported as "this endpoint is misconfigured" | **FIXED** — `assertKnownScope` runs first (programmer error still throws), then `authorize` is wrapped; a transient answers **503 + Retry-After**, with the driver's text logged, never returned. |

### Residue from finding 2 — carried forward, NOT closed

- **A FRESH database gets no floors.** The `SEED` block creates `House Blend` / `Sourdough Loaf` etc.,
  which the floor map does not name, so a brand-new install has every floor NULL until the names
  match production. Harmless today (production is the only install that holds money) and deliberately
  not "fixed" by renaming seed rows, which would alter the storefront.
- **One floor column cannot express per-variant floors.** In production the coffees are separate rows
  (8oz id 1, 16oz id 2) so the $13/$25 split works. On a seeded database coffee is one row with
  `{"sizes":["8oz","16oz"]}` variants and a single floor cannot hold both. Per-variant floors are a
  schema question, not a PR4 one.
- ⚠️ **ONE FLOOR IS AN INFERENCE AND NEEDS DEBORAH.** `OWNER-BUSINESS-CONTEXT-2026-02-04.md` lists a
  **$15.00 floor for a "Triple Chocolate Brownie"**. Production sells no brownie; it sells
  **"Triple Chocolate Sourdough Loaf" at $17.49**. I mapped the $15.00 floor onto the sourdough loaf.
  It blocks nothing being charged today, but it is my inference about her money, not her instruction.
  **Ask her to confirm $15.00 is the floor for the Triple Chocolate Sourdough Loaf.**

---

## PR5 review — disposition of all 8 findings

| # | Sev | Finding | Disposition |
|---|-----|---------|-------------|
| 1 | HIGH | `skip` voids a WEEK of billing for a `twice_weekly` subscriber but advances the delivery date only to the next Mon/Fri — a 3-day advance against a 7-day voided invoice, so a delivery still falls inside the unpaid cycle | **FIXED** — new `nextBillingCycleDate` in `dates.ts`: `skip` now advances by the BILLING interval, `fulfil` still uses the delivery cadence. Stripe bills twice_weekly weekly at double quantity (`stripe.ts` FREQUENCY_MAP), so the two genuinely differ for exactly that one frequency. 7 tests. |
| 2 | MED | A backdated `delivered_on` sets `next_delivery_date` in the PAST — the state `reschedule` refuses to create — and the daily digest renders it as a permanent red "OVERDUE" | **FIXED** — `rollForwardToFuture` advances ON THE CADENCE until the date is not before today, so a twice-weekly subscriber keeps Mon/Fri instead of moving to whatever day the operator caught up on. Bounded at 400 rolls so a years-old backfill cannot spin in a request handler. The reviewer was right that the documented use case was the one that produced the bug. |
| 3 | MED | A guarded-write 409 AFTER Stripe already succeeded says "nothing happened" when billing has in fact changed, and strands `cancel_reason` / `canceled_at` / the cleared `next_delivery_date` | **FIXED** — split into two helpers. `applyGuarded` (optimistic concurrency) is now used only by `fulfil` and `reschedule`, which have no external side effect. `applyAfterBilling` keys on the id alone and converges, because once Stripe has changed billing the local write MUST land. The race is real and named: cancelNow → `customer.subscription.deleted` → our own webhook sets `status='canceled'` → a guard on status matches zero rows. Two tests, one per path. |
| 4 | LOW | `content-length === '0'` contradicts its own comment — a bodyless POST over chunked encoding or HTTP/2 sends no such header and would 400 an ordinary `fulfil` | **FIXED** — the decision is made on the body text, not the header. Present-but-not-an-object is still a 400. |
| 5 | LOW | `skip` never checks `current_period_end` is in the FUTURE, so a stale value puts `resumes_at` in the past — Stripe refuses or resumes immediately while we record a skip that never happened and the duplicate guard then makes the cycle unskippable | **FIXED** — 422 when the period has already ended. The webhook is the only writer of that column and it has lagged before. |
| 7 | LOW | `skip` and `cancel` touch Stripe but use the ordinary 120/min bucket, not the money 10/min one | **FIXED** — `money` is now a property of each registry entry and the route passes it to `withScope`. One compromised key could otherwise have issued 120 pause/cancel calls a minute. |
| 8 | LOW | A retried `fulfil` re-sends "Your coffee is on its way!" and writes a second audit row (the dates were already idempotent) | **FIXED** — recording the same day twice is a double-click, not two deliveries: 409 when `last_fulfilled_at` already equals the delivered date. Same shape as the skip guard. |
| 6 | LOW | Two writers put two different formats in `last_fulfilled_at` — v1 writes the calendar date `2026-12-16`, the admin writes `2026-12-16T12:00:00.000Z` | **DEFERRED — see below.** |

### Deferral: finding 6, bundled with a WORSE bug it uncovered

⚠️ **THE EXPRESS ADMIN'S FULFIL BUTTON STILL HAS THE BUG `dates.ts` EXISTS TO FIX, and that admin
is the editor actually deployed.** `admin/routes/subscriptions.js:28-40` computes the next delivery
with `nextDelivery.toISOString().split('T')[0]` — UTC arithmetic on a UTC VPS — and its frequency
ladder is `weekly / biweekly / else monthly`, so **`twice_weekly` falls through to the MONTHLY
branch**. A twice-weekly subscriber fulfilled from the Express admin is scheduled roughly 30 days
out instead of 3, which is about eight paid-for deliveries never scheduled. This is the same defect
`nextDeliveryDate` was written to fix in the SvelteKit path and it was never ported.

It is **not fixed in PR5** for one concrete reason: the Express admin is plain ESM JavaScript run by
`node server.js` with no TypeScript loader (`admin/package.json`), so it cannot import
`src/lib/server/dates.ts`. The honest fix is one of:
- add a build step for the `admin` service so it can consume the shared module (preferred — it also
  unblocks sharing the validators), or
- have the admin's fulfil button call `POST /api/v1/subscriptions/<id>/fulfil` with a scoped key,
  which deletes the duplicate logic instead of porting it.

Porting a second copy of the date maths into `admin/lib/` would fix today's symptom and guarantee
drift, which is exactly what this plan has been avoiding.

**Finding 6 rides along with it**, because its real fix is the same one: the format split exists only
because the admin has its own date handling. Fixing the format alone — in a function whose
arithmetic is still wrong — would be churn in a file that has to be rewritten anyway. Note the
display side too: `admin/lib/helpers.js:14` calls `new Date(dateStr).toLocaleString()`, which renders
a bare `YYYY-MM-DD` as a fabricated midnight, so whichever direction the column is unified it needs
a matching helper fix.

**Recommended as PR5.1, before PR6** — it is a live scheduling bug affecting real paid deliveries,
not a code-quality point.

### One guard that is defence-in-depth, and is tested as such

`applyGuarded`'s zero-rows-changed arm cannot be reached by interleaving inside one process — a
better-sqlite3 transaction is synchronous, and in WAL a deferred transaction that read a snapshot
and then writes against a newer one gets `SQLITE_BUSY_SNAPSHOT` (an exception) rather than a silent
zero. It is tested by stubbing the UPDATE to report zero changes, so the arm is a check that CAN
fail rather than one that merely looks like protection.

---

## PR6 review — disposition of all 10 findings

| # | Sev | Finding | Disposition |
|---|-----|---------|-------------|
| 1 | **CRITICAL** | The 24h ceiling is bypassable by concurrency: the total is read, then Stripe is awaited, then the row is inserted — so every in-flight request sees a denominator excluding all the others. Probed: five concurrent $200 charges all passed a $500 cap and recorded $1,000. At the money bucket's 10/min one key could move ~$2,000/minute past a $500/day ceiling. | **FIXED** — the amount is now RESERVED atomically with the ceiling read, in one `db.transaction`, as a `pending` `api_charges` row inserted BEFORE Stripe is called. SQLite serialises the transactions, so the second caller sees the first's reservation. Four tests, written RED first, including one that asserts the money is already counted while the provider call is still outstanding. |
| 2 | HIGH | A successful Stripe charge can leave zero local trace: the charge row and its audit shared one transaction, so a failed audit rolled the charge away — the ceiling's denominator went back to zero and the only trace was a `console.error`. The doc comment claimed the opposite. | **FIXED** — the reservation lands before Stripe and carries no audit row, so it survives an audit failure and keeps counting. `settleCharge` attaches the provider result, writes the audit and stores the idempotent response in one transaction, and on failure logs `CHARGE SETTLED AT PROVIDER BUT NOT RECORDED` with the request id, reservation id, Stripe id and amount, unconditionally and outside the transaction, before rethrowing. The test that asserted the old rollback as desired behaviour was replaced, not kept. |
| 3 | MED | `assertNoCardData` checked key NAMES only. `{"description":"4242424242424242"}` passed, reached Stripe, and was persisted in plaintext in `api_charges.description`. | **FIXED** — string VALUES are now scanned with a 13–19-digit Luhn check that tolerates the spaces and dashes people type. Luhn as well as length, so a 16-digit order number that fails the checksum is left alone. |
| 4 | MED | The depth cutoff `return`ed instead of throwing, so card data below level 8 was never examined. | **FIXED** — exceeding the depth is now a 422. A guard that silently gives up reads as protection and is not. |
| 5 | MED | `callProvider` asserted "Nothing was charged" for every provider exception, and mapped a card DECLINE to 502 `billing_unavailable` — telling the caller a transient outage occurred and inviting retries that can never succeed. | **FIXED** — a decline (`StripeCardError`, `card_declined`, or any `decline_code`) is now **402 `card_declined`** and says retrying will not help. Everything else is 502 and no longer claims nothing was charged: it says the request did not complete and to check Stripe, because asserting the money is safe when it may not be is the more dangerous error. |
| 6 | MED | `completeIdempotencyKey` ran outside the charge transaction, so a crash between them stranded the claim with a NULL response — every retry then answered 409 "still in progress" until the 7-day prune, and the caller could never learn the outcome or reuse the key. | **FIXED** — the route passes a `completeKey` callback that runs INSIDE the settle transaction, so the charge record and the replayable response commit together or not at all. |
| 10 | LOW | `completeIdempotencyKey` was a blind UPDATE that never checked `changes`, so a pruned or unclaimed row silently stored nothing and the next retry would re-run the charge. | **FIXED** — asserts `changes === 1` and throws otherwise. Three tests. |
| 9 | LOW | `datetime(created_at) >= datetime(?)` wrapped the indexed column, making `idx_api_charges_created` unusable and full-scanning on every charge. | **FIXED** — plain `created_at >= ?`, which is correct because SQLite stores `CURRENT_TIMESTAMP` lexicographically. Also `stripe_status IS NOT 'failed'` rather than `!=`, which is NULL-safe. |
| 7 | MED | Refunds had no bound of any kind: a leaked `charges:refund` key could refund any payment intent in the account at 10/min (~14,400/day). | **FIXED, with one documented limit.** New `max_24h_refund_cents`, default **$1,000** — twice the charge ceiling, so a full day's charges can always be refunded in full and then some. ⚠️ A **full** refund (no `amount_cents`) reserves at zero because the amount is unknown until Stripe answers, so a burst of simultaneous full refunds can overshoot the refund ceiling by the sum of those in flight. Passing `amount_cents` makes the reservation exact; API.md must recommend it. |
| 8 | MED | An unpaid invoice consumes the ceiling permanently — recorded at creation as `open`, counted at full amount, never reconciled. A caller can exhaust $500/24h with invoices nobody pays. | **ACCEPTED, not fixed — deliberately.** Excluding unsettled invoices from the denominator reopens finding 1 from a different angle: a key could create unlimited invoices, each one a real payment demand sent to a real customer, without ever touching the ceiling. Counting them fails CLOSED, which is the right direction for a limit that exists to bound a key somebody else holds. The cost is that the ceiling can be exhausted by invoices nobody pays, blocking legitimate charges for up to 24 hours. **Proper fix: reconcile `stripe_status` from the `invoice.paid` webhook**, which belongs with PR0.5 (the webhook handler work) rather than here — the webhook currently has no invoice handler at all. Recorded as a known limitation to state in API.md. |

### Found by the security pass, not by the review — and it was my own review fix

`max_24h_refund_cents`, added while fixing finding 7, was in **neither** `READABLE_SETTING_KEYS` nor
`OWNER_ONLY_SETTING_KEYS`. `isWritableSettingKey` is `READABLE && !OWNER_ONLY`, so an unlisted key is
fail-CLOSED — a `settings:write` key could not raise its own refund ceiling — but it was also
unreadable, so an operator could not see their own refund ceiling through the API. Now listed in
both, the same as the other two ceilings: readable, never writable. A test now asserts that property
for all three at once, so the next ceiling added cannot miss it.

The review ran before that fix existed, which is exactly why the security pass is a separate step
and not a formality.

### AgentShield (the deterministic half of `/security-scan`)

Grade **B**, numeric 77. Breakdown: permissions 100, hooks 100, agents 100, mcp 85, secrets 0.

**The secrets score is driven entirely by false positives.** 423 of its 426 "critical" findings are
`package-lock.json` lines flagged as "Hardcoded Azure storage account key"; they are npm subresource
integrity hashes (`"integrity": "sha512-…=="`), whose base64 matches the Azure key pattern. Verified
by reading line 2994, which is literally an `integrity` field.

The remaining three are in `.mcp.json` (an OpenAI key and two mem0 keys). **`.mcp.json` is gitignored
at `.gitignore:11` and untracked**, so nothing is committed or pushed; they are local developer
config, not a repository exposure, and not this PR's to change.

**AgentShield found nothing in the money path**, which is expected: its surface is agent, hook, MCP,
permission and secret CONFIG, not application logic. The money-path security work was the code review
plus the targeted pass above, and that is where every real finding came from.

---

## PR7 review — disposition of all 10 findings

| # | Sev | Finding | Disposition |
|---|-----|---------|-------------|
| 2 | MED | ⚠️ **THE CYCLE TEST PROVED NOTHING.** It built `a → b → a` then asserted `isInCallerSubtree(db, 999999, a)` — key 999999 does not exist, so the first lookup returned undefined and the function answered in one step without ever visiting a or b. The guard this file's own commentary treats as its headline lesson had **no covering test**, and the test would have passed with every guard deleted. | **FIXED, and this is the fifth time a test-that-cannot-fail has appeared on this project — in the test written specifically to prove that trap had been handled.** The arguments now put a cycled key on the side being walked. Verified by mutation: projecting `depth` in the CTE (the exact `rootKeyId` mistake) makes the suite **hang**, where the old test passed in 1 ms. A second test proves the listing survives a cycle too. **Also learned: `--testTimeout` cannot interrupt a synchronous better-sqlite3 query**, so the mutated run had to be killed from outside. |
| 1 | MED | `GET` called `authorize` bare, outside any try/catch. A `SQLITE_BUSY` past the busy_timeout escaped as a framework 500 with no request id, which the structural guard then relabelled "this endpoint is misconfigured" — a retryable lock conflict reported as a permanent fault, exactly what `withScope`'s comment says it exists to prevent. | **FIXED** — the read goes through `withScope` too. It needs no protection from running early (there is nothing to undo) but it does need the 503 + Retry-After. ⚠️ **The pre-existing `[resource]` GET routes share this shape and are NOT fixed here** — see the carry-forward below. |
| 5 | LOW | The two subtree views disagreed on depth: `isInCallerSubtree` stopped after 64 hops, `listKeysForCaller`'s CTE had no bound. Past 64 links `GET /api/v1/keys` listed a descendant that `DELETE` answered 404 "No such key" for — about a key the same API had just returned. | **FIXED by deleting one of them.** There is now ONE `DESCENDANTS_OF` fragment, the same `UNION`-over-`id` shape `revokeKey` already used, shared by membership and listing. Membership, listing and the revoke cascade cannot drift apart because they are the same rule. A 70-link chain is now listed, matched and revoked consistently, which is asserted in one test. |
| 3 | MED | No pagination on `GET /api/v1/keys` — no `LIMIT`, no cursor, none of the `limit`/`max_limit`/`next_cursor` fields every other list endpoint emits. Nothing caps delegation BREADTH either, so a delegate can mint 120 keys a minute indefinitely. | **FIXED** — keyset pagination through the shared `parseLimit`/`MAX_PAGE_LIMIT`, same envelope as every other list. Three tests including no-overlap between pages and a nonsense cursor. ⚠️ A breadth cap on minting is **NOT** added — see the carry-forward. |
| 4 | MED | `body.scopes` had no length cap, and every invalid entry was JSON-stringified into the error message, which `rejectWrite` writes verbatim into `api_key_audit.after_json`. ~512KB of attacker-chosen text per request, 120/min, into the database the storefront writes checkout rows to. | **FIXED** — the array is capped at the number of scopes that exist (20), only the first 5 offenders are named, each truncated to 40 characters. Two tests, one asserting the refusal message itself stays under 600 characters. |
| 10 | LOW | `expires_at` was validated as parseable and clamped down to the parent, but never required to be in the FUTURE — a past date returned 201 with a plaintext `verifyKey` rejects as expired on first use. A credential born dead, with nothing in the response to say so. | **FIXED** — 422, at the same place the parse check lives. |
| 6 | LOW | `audit()` hardcoded `statusCode: 200` while the create path responds 201, so the record of record for "who minted this key" described a response that was never sent. | **FIXED** — the status is a parameter; create audits 201, revoke audits 200. |
| 7 | LOW | Every `mintKey` failure was re-thrown as `field: 'scopes'`, including "parent key is not active" and "chain would exceed the maximum depth" — the field an automated client branches on, pointing at the wrong thing. | **FIXED** — `fieldForMintFailure` maps the message to the real field. ⚠️ **And writing it found a bug in the fix:** `assertSubset` throws "scopes **exceed parent key**: …", which contains "parent key", so a plain substring ladder mislabelled the single most common refusal of all. The scope check is now first, with a test. |
| 8 | LOW | The body parse was a hand-rolled copy of `parseJsonBody`, which every other write route uses. Two copies drift, and a size or depth limit added to the shared helper would silently miss this route. | **FIXED** — uses `parseJsonBody`. |
| 9 | LOW | `POST /api/v1/keys` accepted no `Idempotency-Key` while the charge endpoints require one. If the response is lost in flight a retry mints a SECOND live key whose plaintext went with the lost response — the owner holds a working credential they cannot recognise as orphaned, and the revoke cascade does not help because it is a sibling, not a descendant. | **FIXED** — required, as on the charge endpoints. One deliberate difference: the stored replay body contains `api_key: null` and says so. Storing the plaintext for replay would put the secret in the database in cleartext for seven days, which is what the rest of this module exists to prevent; a replay is worth less than that. |

### Carried forward, NOT closed

- ⚠️ **The pre-existing `/api/v1/[resource]` GET routes still call `authorize` bare** (finding 1's
  wider half). Under SQLITE_BUSY they answer "this endpoint is misconfigured" instead of 503 with
  Retry-After. Shipped since PR3 and reachable on every read endpoint. Not fixed here because it
  means editing three route files outside this PR's subject on the day the money path went live;
  it is a one-line change per route (`authorize` → `withScope`) and should be its own small PR.
- ⚠️ **Nothing caps delegation BREADTH.** `keys:create` sits on the ordinary 120/min bucket, so a
  delegate can mint keys faster than an owner can read them. Pagination means the list no longer
  grows an unbounded response, but the ROWS still grow unbounded. A `MAX_CHILDREN_PER_KEY` cap is
  the obvious fix and was deliberately not added mid-review-round: it changes what a legitimate
  caller may do, which is an owner decision about how Caleb's muse is allowed to operate, not a
  defect. **Ask Nehemiah for a number** (100 is a sane default) and add it with the API docs.
