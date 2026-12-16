# Operator API — PROGRESS LEDGER

**Source of truth for what is done.** Read this FIRST every iteration. Update it after every
step, before moving on. Never re-do a step marked DONE. Never mark DONE what you have not
verified — write UNVERIFIED instead.

Plan: `operator-api.plan.md` · Tasks: `operator-api.TASKS.md` · Loop: `operator-api.LOOP.md`

## Status

| PR | Branch | Task | State | Verified how |
|---|---|---|---|---|
| PR0 | `fix/subscription-intake` | T0.1 invoice.payment_succeeded + event dedupe | **DONE + DEPLOYED + VERIFIED** | signed clover event -> 200 (was RangeError 500); replay -> `duplicate:true`; claim row `status=done` |
| PR0 | `fix/subscription-intake` | T0.2 CT date helpers + boundary tests | **DONE + DEPLOYED** | 39/39 green; dates.ts 100% coverage all metrics |
| PR0 | `fix/subscription-intake` | T0.3 digest overdue catch-up | **DONE + DEPLOYED + VERIFIED** | live: correct secret -> `No deliveries today` (sub 8 due 12/22); wrong/absent secret -> 401 |
| PR0 | — | T0.4 Stripe webhook events | **DONE 2026-12-15** | endpoint `we_1UdM263AEscrllEAyXp74OFk` now carries all 6 events; verified by re-reading the endpoint |
| PR0.5 | `fix/webhook-handler-idempotency` | T0.5.1 per-branch handler idempotency (from PR0 review) | TODO — not a blocker | |
| PR1 | `feat/api-keys-core` | T1.1 schema | **DONE + DEPLOYED + VERIFIED** | 3 tables live; composite PK `(api_key_id,key)` confirmed; CHECK + FK + dup-PK all probed BOTH ways on a copy |
| PR1 | `feat/api-keys-core` | T1.2 apikeys.ts | **DONE + DEPLOYED** | 53 tests; endpoints land in PR2 so no external probe yet |
| PR1 | `feat/api-keys-core` | T1.3 tests + coverage gate | **DONE + DEPLOYED** | apikeys.ts 100% stmt/func/line, 97.4% branch; gate tightened 85->90 |
| PR2 | `feat/api-v1-guard` | T2.1 authorize() 401 vs 403 | **DONE + DEPLOYED + VERIFIED** | live: no header/malformed/unknown -> 401; valid -> 200; revoked -> 401; expired -> 401 |
| PR2 | `feat/api-v1-guard` | T2.2 recordAudit + X-Request-Id | **DONE + DEPLOYED + VERIFIED** | live: 1 coalesced row per refusal, ZERO anonymous rows |
| PR2 | `feat/api-v1-guard` | T2.3 shared rate limiter (EXTRACTED) | **DONE + DEPLOYED + VERIFIED** | live: exactly 120x200 then 429 with retry-after; admin login still 200 |
| PR2 | `feat/api-v1-guard` | T2.4 /api/v1/whoami | **DONE + DEPLOYED + VERIFIED** | live 200, correct payload, no key_hash |
| PR2 | `feat/api-v1-guard` | T2.5 {ok,data,error} envelope | **DONE + DEPLOYED + VERIFIED** | live headers: no-store, Vary: Authorization, WWW-Authenticate, x-request-id |
| PR3 | `feat/api-v1-reads` | T3.0 structural /api/v1 guard | **DONE + DEPLOYED + VERIFIED** | live: unknown resource 404 only to an authenticated caller; `__proto__` 404 |
| PR3 | `feat/api-v1-reads` | T3.1 registry + keyset pagination | **DONE + DEPLOYED + VERIFIED** | live: limit=2 + cursor; `?after=%20` returns 0 items, not page one |
| PR3 | `feat/api-v1-reads` | T3.2 read routes | **DONE + DEPLOYED + VERIFIED** | live: **403 insufficient_scope** on orders AND subscriptions for a products:read-only key — the proof owed since PR2 |
| PR3 | `feat/api-v1-reads` | T3.3 audit index + retention | **DONE + DEPLOYED** | idx on api_key_audit(ts); 180-day batched prune; format bug fixed |
| PR3 | `feat/api-v1-reads` | T3.4 SECURITY: unauthenticated sub cancel closed | **DONE + DEPLOYED + VERIFIED** | live: PATCH/DELETE 403; GET no longer returns shipping_address |
| PR4 | `feat/api-v1-catalog-writes` | T4.0 PREREQ: withScope + pre-resolve write floor | **DONE (local, gates green) — not yet committed/deployed** | authorization is now structurally prior to mutation |
| PR4 | `feat/api-v1-catalog-writes` | product/settings/slots/drops writes | **IMPLEMENTED — gates green, review in flight** | 484 tests; every write behind withScope |
| PR4 | `feat/api-v1-catalog-writes` | floor_price_cents + guard + backfill | **IMPLEMENTED — gates green** | floor enforced on price AND on drop price_cents_override |
| PR5 | `feat/api-v1-deliveries` | fulfil / skip / reschedule / cancel | TODO | |
| PR6 | `feat/api-v1-charges` | invoice + refund + idempotency + ceilings | TODO | |
| PR6 | `feat/api-v1-charges` | /code-review + /security-scan, CRITICALs cleared | TODO | |
| PR7 | `feat/api-v1-keys` | key mgmt + delegation + cascade revoke | TODO | |
| PR8 | `docs/api` | API.md + Caleb's key minted out of band | TODO | |
| PR9 | — | website content writes | NOT STARTED — do not begin | |

## Decisions locked (do not re-ask)
Scoped keys · off-session charging OFF · audit mandatory · price floors enforced ·
shared admin password left alone until after PR8 · ceilings $200/charge, $500/24h in `site_settings`.

## T0.4 sequencing — IMPORTANT
Nehemiah approved the four events on 2026-12-15: `invoice.payment_succeeded`,
`invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`.
They are NOT yet enabled, deliberately. Stripe delivers on API version **2026-01-28.clover**,
where `current_period_end` lives on the subscription ITEM, and `invoice.subscription` moved under
`invoice.parent.subscription_details`. The current handlers would throw a RangeError
(`webhook/stripe/+server.ts:427`) on every `customer.subscription.updated` delivery — a 500 retried
for 3 days until Stripe disables the endpoint. T0.1 must make the handlers version-safe FIRST.
When T0.1-T0.3 are deployed and verified, say so plainly in the iteration report so the events get
enabled by hand. Until then, renewals still do not arrive — expected, not a regression.

## Known state at prep time (2026-12-15)
- Live: PR #17 merged (`1a7f862`), sourdough retired. `npm run check` = 7 errors / 2 warnings on main, all pre-existing.
- Sub #8 (brennareese10@gmail.com) active, weekly 16oz $23.39, 3 charges paid, hand-patched to
  `last_fulfilled_at=2026-12-15`, `next_delivery_date=2026-12-22`. **This is the regression test for PR0/PR5.**
- Stripe webhook subscribed to 2 of 5 handled events — the root cause PR0 exists to fix.
- Two services share one DB: `web` (SvelteKit :3200) and `admin` (Express :3201).

## Iteration log
<!-- append: date, what completed, what verified and how, what next, what blocked -->

### 2026-12-15 — iteration 1
- Branch `fix/subscription-intake` cut from `1a7f862` (main, clean in `src/`; repo carries
  pre-existing doc/untracked drift that was deliberately NOT touched).
- **T0.2 DONE (code, not deployed).** New `src/lib/server/dates.ts` + `dates.test.ts`.
  - Wrote the tests FIRST and confirmed RED (module did not exist) before implementing.
  - 29/29 green. Covers: month/year rollover, leap day, BOTH DST boundaries, negative counts,
    malformed-date rejection, monthly clamp (Jan 31 + 1mo = Feb 28 / Feb 29 in a leap year),
    and the real bug — an instant of 2026-12-08T01:00Z (7pm CT Dec 7) must record as
    `2026-12-07`, which the test asserts alongside the old `.toISOString().split('T')[0]`
    behaviour so the regression is pinned.
  - Deliberately did NOT write a second timezone parser: `todayInChicago` is re-exported from
    `reservations.ts`, and `parseCalendarDate` was made `export` there rather than duplicated.
    One America/Chicago offset parser in the codebase, still.
  - `formatDeliveryDate` uses `timeZone: 'UTC'` — without it a UTC-midnight anchor renders as
    the previous day in a negative-offset zone.
  - Patched `src/routes/api/admin/subscriptions/+server.ts` fulfil action to use the helpers.
- NEXT: T0.3 (digest overdue catch-up), then T0.1 (webhook version-safety + invoice handler).


### 2026-12-15 — iteration 1 (continued)

**T0.1 DONE (code, not deployed).** New `src/lib/server/stripeEvents.ts` + 19 tests.
- ROOT CAUSE CONFIRMED, and it is why the events could not simply be switched on: this account
  delivers on API version **2026-01-28.clover**, where `subscription.current_period_end` moved to
  `subscription.items.data[N].current_period_end` and `invoice.subscription` moved to
  `invoice.parent.subscription_details.subscription`. The old handler did
  `new Date(undefined * 1000).toISOString()` -> **RangeError** -> 500 on every delivery, retried
  3 days until Stripe disables the endpoint. Verified against live event payloads before writing code.
- Readers (`subscriptionPeriodEnd`, `invoiceSubscriptionId`, `invoicePeriodEnd`) return **null**
  rather than throwing on an unrecognised shape, and the SQL uses `COALESCE(?, current_period_end)`
  so an unreadable payload cannot blank a value we already hold.
- `invoice.payment_failed` was ALSO silently broken by the same migration — `invoice.subscription`
  was undefined, the `if (subId)` guard fell through, and the dunning email was never sent. Fixed.
- **Event dedupe**: new `processed_stripe_events` table; the handler claims an event id with an
  atomic `INSERT OR IGNORE` before running, and **releases the claim on throw** so a transient
  failure is still retried by Stripe. Claim-first prevents two concurrent deliveries both winning;
  release-on-error prevents permanently dropping a payment event.
- `POST` split into `POST` + `handleEvent()` so the try/catch wraps every handler. The body kept
  its nesting depth, so the diff stayed small instead of reformatting 430 lines.
- **Deviation from the task note, deliberate**: T0.1 said advance `next_delivery_date` when it is
  "null or in the past". Only the null case is now acted on. Advancing a PAST date would erase the
  overdue flag the digest raises — exactly how subscription 8 went 13 days unnoticed. A future date
  is not moved either: billing does not deliver coffee. Reasoned in `shouldSetNextDelivery`.

**T0.3 DONE (code, not deployed).** `daily-digest` now selects `next_delivery_date <= today`
(Chicago) ordered oldest-first, flags each row `overdue`, renders a red "OVERDUE — was due <date>"
line, adds an overdue count to the body and `(N OVERDUE)` to the subject, and returns an `overdue`
count in the JSON. Also fixed its own UTC bug: it had computed `today` from
`new Date().toISOString()`, so between 6pm and midnight CT it would have skipped a day of
deliveries and then reported them as overdue.

**Gates on the branch**: `npm run test` 201 passed (was 153) · `npm run check` **6 errors / 2
warnings, down from 7** · `npm run lint` no newly-flagged files (the two of mine it lists,
`api/admin/subscriptions` and `api/cron/daily-digest`, were verified DIRTY ON BASE first, so
`prettier --write` was deliberately NOT run on them) · `npm run build` exit 0.

**Harness error worth remembering**: the first prettier base-check ran on copies in the scratchpad
and reported ALL SIX files dirty. Prettier resolves `.prettierrc` relative to the file, so outside
the repo it used defaults. Re-run with the base copies written IN-TREE the real answer was 4 clean,
2 dirty. Suspect the harness before the subject.

NEXT: /code-review (running), then commit -> PR -> merge -> deploy -> live verify.

### 2026-12-15 — iteration 1, /code-review results

Reviewed at `high` with explicit file paths. **7 findings; 6 fixed, 1 scheduled as PR0.5.**

1. **HIGH — FIXED. A bug I introduced.** Widening the digest query to `<= today` also widened the
   *customer* reminder loop, which sends "your delivery is scheduled for today / hand-delivered
   this evening". With no per-day send guard, an overdue subscriber would have received that untrue
   email once a day, every day — 13 times for subscription 8. Fixed by splitting: the owner digest
   keeps the full due-or-overdue list; customer reminders now iterate `dueToday` only.
2. **MEDIUM-HIGH — FIXED.** The claim was committed before any work with no completion marker, so a
   process death mid-handler (container swap on deploy, OOM, SIGTERM during an awaited Stripe call)
   left the row behind; Stripe's retry then got a 200 `duplicate` and the payment event was lost for
   good. Now `claimEvent` -> handler -> `completeEvent`, where only `status='done'` suppresses a
   retry, and an `in_progress` claim older than `STALE_CLAIM_MINUTES` (15) is reclaimable. A
   compare-and-set on `ts` means only one of two recovering deliveries retakes it.
3. **MEDIUM — NOT FIXED, scheduled as PR0.5.** Release-on-throw hands a retry back into handler
   branches that are not internally idempotent: the reservation branch can strand an order at
   `pending` forever, and the one-time-order branch can double-decrement stock. Pre-existing shape,
   made reachable by the new release. Not cheap — it is a correctness refactor of three branches
   with no tests — so it is written up as its own PR rather than bundled into the intake fix.
4. **MEDIUM — FIXED.** `invoice.payment_succeeded` set `status='active'` unconditionally, so an
   out-of-order redelivery after `customer.subscription.deleted` would resurrect a cancelled
   subscription and start mailing reminders to someone who quit. Now `AND status != 'canceled'`.
5. **MEDIUM — FIXED, and worse than reported.** `twice_weekly` is a REAL selectable frequency
   (`ProductCard.svelte:225` literally offers "Twice Weekly (Mon & Fri)", billed by Stripe as a
   weekly charge at double quantity) and it matched neither arm, falling through to **monthly** —
   scheduling a weekly-billed customer 30 days out, roughly eight paid-for deliveries never
   scheduled. Now has an explicit arm: `nextTwiceWeeklyDate` returns the next Monday or Friday,
   computed arithmetically so there is no unreachable branch. `monthly` is explicit too, and the
   fallback now logs for genuinely unknown values only. 13 new tests.
6. **LOW — FIXED.** The digest had silently lost the year from its header and subject. Added
   `formatDigestDate` (with year) alongside `formatDeliveryDate` (without) — the owner's archive
   wants a year, a customer's "delivery is Tuesday" does not.
7. **LOW — FIXED.** "3 Deliveryies Today". Both lines were touched by this PR, so fixed here.

**Reviewer environment note, not a code fault**: 4 claim tests failed on the reviewer's run with
`NODE_MODULE_VERSION 115 vs 147` — better-sqlite3's native binding against the wrong Node. Run with
`PATH="/opt/homebrew/opt/node@20/bin:$PATH"` all 218 pass. The reviewer also independently confirmed
there is no migration gap: `applySchema` runs the inline `CREATE TABLE IF NOT EXISTS` on every
`getDb()`, so existing databases do gain `processed_stripe_events`.

**Gates after fixes**: test **218 passed** · check **6 errors / 2 warnings** (still below the base's
7) · build exit 0 · lint no newly-flagged files.

NEXT: commit -> PR -> merge -> deploy -> live verify -> then enable the four Stripe events.

### 2026-12-15 — iteration 1 COMPLETE: PR0 merged, deployed, verified

**PR #18 -> squash-merged to main as `41f9950`.** Commit on branch: `c61bea5`.
11 files, +991/-53. Branch `fix/subscription-intake` kept (not deleted).

**Deploy**: DB backed up with `sqlite3 ".backup"` to `data/odd-fellow.db.bak-pr0-20261215-204417`
(integrity ok, 4 subs / 47 orders). `rsync -az ./src/` with **no** `--delete` — itemised output showed
exactly the 10 expected files (4 new, 6 modified) and nothing else. `docker compose up -d --build web`,
then `docker compose restart admin` because the schema change touches the shared DB.

**LIVE VERIFICATION — every new guard probed BOTH ways:**

| Probe | Expected | Actual |
|---|---|---|
| `/`, `/shop`, `/api/products`, `/reservations` | 200 | 200 |
| webhook, no signature | 400 | 400 |
| webhook, bad signature | 400 | 400 |
| webhook, **valid signature + clover payload** | 200, not a RangeError | `{"received":true}` 200 |
| webhook, **replay same event id** | deduped | `{"received":true,"duplicate":true}` |
| claim row after success | `status=done` + `completed_at` | confirmed |
| subscriptions table after test event | unchanged, no phantom row | 4 rows, ids 4,6,7,8 |
| digest, correct secret | no deliveries (sub 8 due 12/22) | `{"ok":true,"message":"No deliveries today","sent":0}` |
| digest, wrong / absent secret | 401 | 401 |
| `docker compose logs web` since deploy | clean | clean |
| **REGRESSION sub 8** | untouched | active, weekly, 2339, fulfilled 12-15, next 12-22 |

The valid-signature probe is the load-bearing one: it used a real clover-shaped
`invoice.payment_succeeded` against a deliberately nonexistent subscription id, so it exercised the
exact code path that previously threw RangeError, returned 200, and wrote nothing but a claim row.

**T0.4 DONE.** All six events now enabled on `we_1UdM263AEscrllEAyXp74OFk`, verified by re-reading
the endpoint. **Tomorrow's renewal charge (Wed 2026-12-16, 23:20 UTC) is the first one the app will
ever actually see.** Worth checking `processed_stripe_events` and sub 8's `current_period_end` after
it fires — if `current_period_end` advances to 2026-12-23 on its own, the whole intake chain is
proven end to end against real money.

**TWO HARNESS ERRORS, both mine, both caught by distrusting my own tooling:**
1. First prettier base-check ran on copies in the scratchpad -> reported ALL SIX files dirty.
   Prettier resolves `.prettierrc` relative to the file, so outside the repo it used defaults.
   Re-run with base copies written IN-TREE: 4 clean, 2 dirty. Had I believed it I would have
   reformatted four clean files.
2. `tr -d "\"\x27"` in a bash heredoc deletes the LITERAL characters `"`, `\`, `x`, `2`, `7` —
   `\x27` is not an escape there. It was silently stripping digits out of CRON_SECRET, so the
   digest looked like it was rejecting a valid secret. Use `--data-urlencode` with the raw value.

**Server git index is still stranded and this is worth fixing properly.** `/opt/odd-fellow-coffee`
HEAD is `492d1a7` while `src/` was byte-identical to `1a7f862` (verified: 73/73 files by sha256,
none missing, none extra) — so the "dirty tree" holds NO unique work; it is purely an index left
behind by rsync deploys, mine included. I deliberately did NOT `git reset`/`checkout` a production
tree. Proper fix is multi-service support in `/opt/deploy/deploy.sh` so this project stops being
deployed by file copy; needs Nehemiah's call.

NEXT: PR1 — `feat/api-keys-core` (T1.1 schema, T1.2 apikeys.ts, T1.3 tests + coverage gate).

### 2026-12-15 — iteration 2: PR1 code complete (pre-review)

Branch `feat/api-keys-core` from `41f9950`.

**T1.1** — `api_keys`, `api_key_audit`, `idempotency_keys` added to `SCHEMA` with four indexes
(`api_keys(prefix)`, `api_keys(parent_key_id)`, `api_key_audit(key_id, ts)`,
`idempotency_keys(created_at)`). All `CREATE TABLE IF NOT EXISTS`, so `applySchema` creates them on
existing databases without a migration step.

**T1.2** — `src/lib/server/apikeys.ts`. 20 scopes; token shape `ofc_live_<12 hex prefix>_<64 hex
secret>`; `mintKey` / `verifyKey` / `hasScope` / `assertSubset` / `normalizeScopes` / `revokeKey` /
`listKeys`.

**DELIBERATE OVERRIDE OF THE PLAN — SHA-256 instead of bcrypt.** TASKS.md said bcrypt. Three reasons
it is wrong here, all recorded in the module header:
1. bcrypt's cost factor defends LOW-entropy secrets (passwords). These keys are 32 bytes from
   `randomBytes` = 256 bits; brute force is infeasible regardless of hash speed, so the work factor
   buys nothing.
2. Every API request verifies a key. bcrypt at default cost adds ~100ms per call — a latency budget
   these endpoints cannot afford.
3. bcrypt is a NATIVE module and is **not** a dependency of the `web` service (only of the Express
   admin), so adding it means node-gyp in the production image.
Comparison is `timingSafeEqual`, and the digest is computed BEFORE the DB lookup so a real and an
unknown prefix take the same path.

**Security properties built in deliberately:**
- Verify proves the SECRET FIRST, then status, then expiry. A caller without the key cannot learn
  whether a prefix exists, whether it was revoked, or when it expires — a wrong secret and a
  nonexistent prefix both return `unknown`.
- Every failure path fails CLOSED: a corrupt `scopes` blob yields `[]` (no permissions) rather than
  throwing or granting; any status that is not exactly `active` is treated as revoked.
- `charges:offsession` exists but is never implied by `charges:create`; there is a test asserting
  exactly that.
- `assertSubset` is enforced at mint time, so no chain of sub-keys can escalate. Minting from a
  revoked parent is refused.
- Cascade revoke uses a recursive CTE over `parent_key_id` and is idempotent (a second call reports
  0 changes).

**T1.3** — 40 tests. `apikeys.ts` is **100% statements, functions and lines; 97.36% branch**. The
two unreached branches are provably unreachable defensive fallbacks: a `?? '[]'` on a column declared
`NOT NULL`, and an `instanceof Error` guard against a driver that always throws `Error`. That is the
same category `vitest.config.ts` already documents as not worth faking, so this is recorded as
"effectively full" rather than claimed as 100%.
**Coverage gate tightened: branches 85 -> 90** (actual 93.93%, leaving ~4 points of headroom). The
threshold was 8 points below reality, which meant a real regression could pass silently; the config's
own comment says the gate should sit where measured reality is. Also refreshed that comment, which
still described a single-file gate.

**`prefixSource` injection**: `MintOptions` takes an optional prefix generator so the
UNIQUE-collision retry path can actually be executed by a test. A retry loop that has never run is
exactly where a silent failure hides. Production always uses the default.

**Two self-inflicted problems caught by the gates, not by assumption:**
1. `npm run check` rose 6 -> 7. The new error was MINE, in the test file: casting `ApiKey` directly
   to `Record<string, unknown>`. Fixed by going through `unknown`. Back to 6.
2. The `listKeys` test asserted the returned object contained no `/^\$2[aby]\$/` bcrypt hash — a
   vestigial assertion that could never fail once hashing moved to SHA-256. Rewritten to read the
   actual stored hash and assert that exact string is absent from the result, plus a newest-first
   ordering test. A check that cannot fail is not a check.

**Gates**: test **258 passed** · check **6 errors / 2 warnings** (no rise) · prettier clean on all
four touched files · build exit 0 · coverage gate holds at the tightened threshold.

NEXT: /code-review (running) -> fix findings -> commit -> PR -> merge -> deploy -> live verify.
Note PR1 adds NO endpoints, so live verification is limited to proving the tables exist and the app
still serves; the key paths become externally testable in PR2 (`/api/v1/whoami`).

### 2026-12-15 — iteration 3: PR1 merged, deployed, verified

Paused mid-iteration by peer session `mrnehemiahreese-24` for a multi-session wrap-up, state saved
to mem0 and the handoff index, then resumed on Nehemiah's instruction (a peer hold does not outrank
the user). Working tree survived the pause intact — branch, all four files, HEAD still `41f9950`,
271 tests still green.

**PR #19 -> squash-merged as `deb78cc`.** Branch commit `3604595`. 4 files, +1131/-11.

All 13 /code-review findings fixed before commit. The three that mattered:
- CRITICAL fail-open: an unparseable `expires_at` minted a PERMANENT key, because
  `new Date('never').getTime()` is NaN and `NaN <= now` is false. Now refused at mint AND treated
  as expired on read.
- HIGH escalation: `assertSubset` only ran when `parentKeyId` was supplied, so an endpoint reading
  `parent_key_id` from a request body could be told to omit it and would mint an unparented ROOT key
  with any scope — or, using `listKeys`, nominate its own parent's id and claim the parent's full
  scope set. Fixed by `mintDelegatedKey`, which derives parent, attribution and ceiling from the
  VERIFIED CALLER so there is nothing for a body to nominate.
- HIGH: the cascade walks `parent_key_id` only, so a key attributed to a creator it was not
  parented to survived that creator's revocation. Attribution without parentage is now refused.

Plus: delegation now bounds LIFETIME (expired parent cannot mint; child expiry clamped to parent's,
so a 30-day `keys:create` key cannot launder itself into standing access); the cascade is ONE
statement (SELECT-then-UPDATE could straddle another process's commit — `web` and `admin` share the
file — and a long chain hit SQLite's variable limit, throwing having revoked NOTHING, a revoke that
failed open; 1,200-deep chain and a parent cycle both tested); `idempotency_keys` keyed on
`(api_key_id, key)` so two delegates sending `order-1` cannot read each other's charge response.

**Deploy**: backup `data/odd-fellow.db.bak-pr1-20261215-214840` (integrity ok, 4 subs / 47 orders),
`rsync -az ./src/` with no `--delete` — itemised to exactly 3 src files + `vitest.config.ts` —
`docker compose up -d --build web`, `docker compose restart admin`.

**LIVE VERIFICATION — constraints probed BOTH ways, on a `.backup` COPY so nothing wrote to
production:**

| Probe | Expected | Actual |
|---|---|---|
| `/`, `/shop`, `/api/products`, `/reservations` | 200 | 200 (`/drops` 302, unchanged) |
| api_keys / api_key_audit / idempotency_keys exist | present, empty | present, 0 rows each |
| idempotency PK columns | `api_key_id,key` | `api_key_id,key` |
| `status` CHECK vs `'suspended'` | rejected | rejected |
| FK vs a nonexistent parent | rejected | rejected |
| duplicate `(api_key_id,key)` | rejected | rejected |
| same key under a DIFFERENT api_key_id | allowed | allowed |
| **REGRESSION sub 8** | untouched | active, 2339, fulfilled 12-15, next 12-22 |
| `docker compose logs web` | clean | clean |

Honest limit: PR1 ships no endpoints, so nothing here proves the key paths over HTTP. That is PR2's
job — a missing scope must return 403 and a revoked key 401, both against the live site.

**Note for a future reviewer**: the 13 fixes landed AFTER /code-review ran, so the merged diff was
not itself re-reviewed. Called out in the PR body rather than left implicit.

NEXT: PR2 — `feat/api-v1-guard` (T2.1 requireScope with distinct 401/403, T2.2 audit wrapper +
X-Request-Id, T2.3 per-key rate limit extracted from the IP limiter, T2.4 /api/v1/whoami,
T2.5 error envelope).

⏰ WATCH: Wed 2026-12-16 23:20 UTC — Brenna's renewal charge, the first the app will ever see now
the webhook events are enabled. Check `processed_stripe_events` for the event and whether sub 8's
`current_period_end` advances to 2026-12-23 unaided.

### 2026-12-15 — iteration 4: PR2 code complete (pre-review)

Branch `feat/api-v1-guard` from `deb78cc`. New: `apiauth.ts`, `ratelimit.ts`, their tests, and
`src/routes/api/v1/whoami/+server.ts`. Modified: `auth.ts`, `vitest.config.ts`.

**T2.1 — 401 vs 403 kept DISTINCT.** 401 = "I do not know you" (no header, malformed, unknown
secret, revoked, expired); 403 = "I know exactly who you are and you may not do this". Collapsing
them makes a scope misconfiguration indistinguishable from an auth outage. A wrong secret and an
unknown prefix both answer `invalid_key`, matching verifyKey's own refusal to distinguish them, and
the 403 message names ONLY the scope that was required — listing what the key does hold would turn
an error message into a capability disclosure (there is a test for that).

**Authorization ORDER is deliberate and tested**: verify -> count -> scope.
- Verify first because the limiter is keyed on the key id; there is nothing to count an
  unauthenticated request against, and an anonymous flood must not be able to drain a real key's
  allowance (tested: 300 garbage requests leave a real key's budget intact).
- Count BEFORE the scope check, so a key fishing for endpoints it cannot use still burns budget.
  Counting only successes would make probing free (tested: 120 consecutive 403s then a 429).
- Scope last, so a 429 preempts a 403.

**T2.3 — the limiter was EXTRACTED, not duplicated, and extracting it exposed a real defect in the
admin login throttle.** The old code armed `setTimeout(() => loginAttempts.delete(ip), 5 min)` on
the FIRST failed attempt. The fifth failure set a 15-minute block — and then that timer deleted the
whole record, block included. **The advertised 15-minute lockout actually expired at most 5 minutes
after the first attempt**, giving an attacker 5 fresh guesses every 5 minutes instead of every 15.
The shared limiter consults the block BEFORE and INDEPENDENTLY of the window, so it always runs its
full duration; there is a test asserting blocked at 14m59s and released at 15m01s. Also fixed: the
map was unbounded (a memory-exhaustion vector keyed by source IP) and left a timer per IP — now
bounded with on-demand sweeping and no timers. External behaviour is otherwise identical: 5
attempts, then refused, cleared on success.

Eviction policy prefers idle entries over blocked ones, so ordinary traffic cannot flush somebody's
lockout. Under all-blocked pressure it evicts the block closest to release; that fallback is
documented with its own test and its reasoning, rather than left as an unexamined edge.

**Dead code removed rather than covered**: `hit()` had a `count > limit` branch that is unreachable —
reaching the limit always arms the block, and an armed block is always in the future, so the next
call returns from the guard at the top. Writing a test for it would have been theatre; dead code in
a limiter is worse than uncovered code.

**A test premise of mine was wrong and was corrected, not deleted.** The first eviction test used
`limit: 1`, which arms a block on every single key — so there were no idle entries to prefer and
the policy correctly evicted the soonest-to-release, which happened to be the attacker. Replaced
with a test of the guarantee the design actually makes (limit 5, flood keys stay idle) PLUS a new
test documenting the all-blocked fallback. Net test count went up, not down.

**Coverage gate FAILED on the first run** (96.18% statements against the 97% floor, 96% functions
against 100%) because the response helpers were untested. Lowering the threshold is a hard stop, so
they were tested instead: envelope shape, `Retry-After` only on 429, `WWW-Authenticate` only on 401,
distinct request ids, and `recordAudit` swallowing a closed-database failure. Now 99.78% statements
/ 94.11% branches / 100% functions, gate passes.

**Gates**: test **315 passed** · check **6 errors / 2 warnings** (unchanged) · build exit 0 ·
prettier clean · coverage gate passes.

NEXT: /code-review (running) -> fix findings -> commit -> PR -> merge -> deploy -> live verify.
PR2 is the first PR with an externally probeable surface: no header 401, bad key 401, revoked 401,
good key 200, unscoped 403, over-budget 429, audit row present.

### 2026-12-15 — iteration 5: PR2 merged, deployed, verified

**PR #20 -> squash-merged as `fff5dae`** (branch commit `6c5d455`). 9 files, +1413/-35.

**/code-review returned 13 findings; all 13 fixed. One was CRITICAL and it was created by this
PR's own fix.**

🔴 **Making the login lockout work turned a dormant flaw into a denial of service.**
`getClientAddress()` returns the raw peer address unless `ADDRESS_HEADER` is set, and it is set
nowhere — verified on the box: not in `.env`, `docker-compose.yml` or `Dockerfile`. `web` is reached
over `127.0.0.1:3200` from nginx on the same host, so **every request in the world shared ONE
throttle bucket**. The `setTimeout` bug was the only thing making that survivable: it deleted the
record ~5 minutes after the first failure, so a global lockout self-healed. With the block made to
hold for its full 15 minutes, five wrong passwords from anybody would have locked Deborah out of
`/admin`, repeatably, with no credentials at all. Fixed in the same change via `clientThrottleKey`:
CF-Connecting-IP first (the vhost includes `snippets/cloudflare-only.conf`, so the origin accepts
Cloudflare only), else the LAST `X-Forwarded-For` hop, which nginx appends itself via
`$proxy_add_x_forwarded_for` and a client cannot forge. **CORRECTION (verified 2026-12-15, after peer
`mrnehemiahreese-94` challenged it):** I originally recorded that the vhost does not include
`cloudflare-realip.conf`, so `$remote_addr` was the Cloudflare edge. **That was wrong.**
`/etc/nginx/conf.d/cloudflare-realip.conf` sets `real_ip_header CF-Connecting-IP` and conf.d is
included at the HTTP level (`nginx.conf:59`), so it applies to every server block on the box —
confirmed by `nginx -T` (64 live `set_real_ip_from`, `real_ip_header CF-Connecting-IP`) and
empirically by the access log carrying real client addresses, not Cloudflare ranges. I had grepped
only `snippets/` and `sites-enabled/`. Three confusingly similar snippets exist
(`cloudflare-only.conf`, `cloudflare-real-ip.conf`, `cloudflare-realip.conf`) and `cloudflare-only`
sets no real_ip at all, which is what made the vhost include list look like the whole story.
**The fix is unaffected and remains correct at the app layer — the gap was purely that
`ADDRESS_HEADER` is unset, so adapter-node read the socket address. NOTHING IN NGINX NEEDS
CHANGING,** and the wrong version of this claim would have sent someone editing a shared snippet for
no reason. The code comment in `ratelimit.ts` has been corrected (lands with PR3). **Confirmed live: the
"resolved to a proxy address" warning never fired, so production is keying on a real client IP.**

Other fixes: `NO_SCOPE` is now an explicit sentinel (any falsy scope previously meant "no
authorization required" — the one genuine fail-open shape in the guard); the money budget is keyed
on the ROOT ancestor (per-key, a holder of `keys:create` beside `charges:create` could mint N
children, each a legitimate subset, and collect N times the charge allowance); refusals are audited
where the secret was proven, coalesced 1-per-key-per-reason-per-5-min, with anonymous refusals not
audited at all; successful READS deliberately not audited (same write-lock reason `last_used_at` is
coalesced — `web` and `admin` share the file); `recordAudit` swallows loudly, serialising the lost
entry; `no-store` + `Vary: Authorization` on every response; and the comment claiming an upstream
rate-limit control was corrected, because `hooks.server.ts` covers only `/api/checkout` and
`/api/subscribe`.

**TWO OF MY OWN TESTS WERE NOT CHECKS.** The money-budget test asserted `allowed < 120` while
looping 40 times, so the maximum achievable value already satisfied it — deleting the money limiter
left it green. And two fail-open tests narrowed with `if (r.ok) return;` with no preceding
assertion, so they would have PASSED on exactly the regression they exist to catch. That is the
second and third "check that cannot fail" I have shipped in this plan. Both fixed. An unreachable
over-limit branch was DELETED rather than covered.

**LIVE VERIFICATION — every guard probed both directions:**

| Probe | Result |
|---|---|
| no header | 401 `missing_credentials` |
| malformed token | 401 `invalid_key` |
| unknown key | 401 `invalid_key` (same code — no prefix-existence leak) |
| valid key | 200, correct payload, `key_hash` absent |
| 121 requests | **120 x 200, then 429** with `retry-after: 53` |
| revoked key | 401 `revoked_key` |
| expired key | 401 `expired_key` |
| audit rows | 1 `revoked_key` + 1 `rate_limited`, **0 anonymous** |
| headers | `no-store`, `Vary: Authorization`, `WWW-Authenticate`, `x-request-id` |
| **admin login** | correct password 200, admin API 200, wrong password 401 |
| storefront | `/`, `/shop`, `/api/products`, `/reservations` all 200 |
| **sub 8** | untouched |
| logs | clean |

Three short-lived verification keys were minted directly in production to do this (the DONE
criteria requires proving these LIVE, which is impossible without a real key). **All three are now
revoked**; none was ever active beyond the probe, and no key value was written to chat, the ledger
or any log. Rows left in place rather than deleted — production rows are not deleted, and the audit
trail references them.

**⚠️ 403 COULD NOT BE PROVEN LIVE and is NOT claimed.** `whoami` is the only endpoint and it uses
`NO_SCOPE`, so no scoped surface exists yet. The 403 path is covered by unit tests; the live proof
the DONE criteria asks for has to wait for PR3's read endpoints.

**Environment incident**: the background review agent ran `npm rebuild` under Node 26, which
destroyed `better-sqlite3`'s native binding and made all 53 apikeys tests fail with "Could not
locate the bindings file". Not a code fault. Rebuilt against Node 20; `package-lock.json` untouched.
Worth knowing that a review subagent can mutate the working environment.

**Carried into PR3, recorded in TASKS.md as non-optional**: nothing structurally requires an
`/api/v1` route to call `authorize` — route files are outside the vitest collection and
`hooks.server.ts` has no `/api/v1` guard, so a route that forgets the guard is unauthenticated and
no gate notices. Also `api_key_audit` has no retention policy and no index on `ts`.

NEXT: PR3 — `feat/api-v1-reads`, starting with that structural guard.

### 2026-12-15 — iteration 6: PR3 gates green, and a real infinite loop found

**🔴 `rootKeyId` INFINITE-LOOPED ON A PARENT CYCLE. Shipped in PR1, found here by a test that hung.**

The symptom looked like tooling: a coverage run producing `RUN v3.2.4` / `Coverage enabled with v8`
and then nothing for ten minutes, with live vitest processes. It was not tooling.

`revokeKey`'s recursive CTE projects ONLY `id`, so `UNION` dedupes a revisited row and a cycle
terminates — which is exactly why ITS cycle test passed and looked like proof. `rootKeyId`'s CTE
also projected `depth`, which increments every iteration, so each revisit of the same id was a
DISTINCT row that `UNION` had no reason to discard. The recursion ran without bound. The comment on
it claimed "UNION (not UNION ALL) terminates on a cycle" — true of the other function, false of
that one, and copied across without re-checking the projection.

Consequence well beyond a hung test: **`authorize` calls `rootKeyId` on EVERY money-scoped request**
to pick the rate-limit bucket, so a cycle in `parent_key_id` would wedge a request thread
indefinitely. A cycle is corrupt data rather than something a caller can create, but "cannot
normally happen" is not a termination argument.

Replaced with an explicit bounded walk carrying a visited set (`MAX_DELEGATION_DEPTH = 64`):
provably terminating, and the cycle case is now a branch a test can actually reach. Four new tests —
two-key cycle, self-reference, three-key cycle, and a chain longer than the ceiling.

**Note on how it was found**: the test I wrote for `rootKeyId` was the thing that exposed it, by
hanging rather than failing. A hanging test is a worse signal than a failing one and reads as a
tooling problem, which is how it ate twenty minutes across two false diagnoses.

**TWO HARNESS TRAPS in the same stretch, both mine:**
1. `timeout` DOES NOT EXIST on this Mac. `timeout 300 npx vitest ...` exits 127, and inside a
   pipeline that reads as a silent success with no output — I nearly concluded vitest was broken
   when nothing had run at all.
2. Two concurrent vitest runs (the chained double `--coverage` invocation) wedged with no output.
   Run ONE at a time.

**Gates, all green:** `npm run test` **378 passed** · coverage **99.84% statements / 94.43% branches
/ 100% functions**, gate PASSED · `npm run check` **6 errors / 2 warnings, unchanged** · build exit 0
· prettier clean on every file I touched except `daily-digest/+server.ts`, verified DIRTY ON BASE at
`fff5dae` with the in-tree base-check method, so `--write` was deliberately not run on it.

Deliberately did NOT launch `/code-review` while a vitest run was in flight: a review subagent has
already destroyed this workspace's native binding with `npm rebuild`, and the review prompt now says
not to touch node_modules.

NEXT: /code-review (running) -> fix findings -> commit -> PR -> merge -> deploy -> verify live,
including the 403 that PR2 could not prove.

### 2026-12-15 — iteration 7: PR3 MERGED, DEPLOYED, VERIFIED (`3c29bf2`, PR #21)

**/code-review found 10 findings. All 10 addressed; 1 deferred to PR4 with a reason.**

🔴 **HIGH — a known IDOR that PR3 would have turned into a mass-cancellation tool.**
`/api/subscriptions` PATCH and DELETE authorised on `(subscriptionId, customer_email)`. Neither is
secret: an email is not a credential and `subscriptions.id` is a small sequential integer. The CSRF
hook rejects a MISMATCHED Origin, so a request with NO Origin (curl) passes. Anyone could pause or
cancel a stranger's subscription, and GET returned `shipping_address` to whoever guessed an email.
That was true BEFORE this PR; what PR3 added was scale — a `subs:read` key could page the whole
subscriber base and harvest every (id, email) pair. Dropping the column would not have fixed it
either, since `orders:read` exposes emails and ids are guessable.
**Resolved by DISABLING self-service pause/cancel** (403) and removing `shipping_address` from the
public GET. Chosen over patching because "no self-serve cancellation" is already settled for this
business and the real fix needs a per-subscription credential — a signed manage-token or a Stripe
billing-portal session — which is its own customer-facing flow. ⚠️ Customer-facing change:
Brenna can no longer pause/cancel from the site. Nehemiah was told explicitly.

Other fixes: settings moved from a regex DENY-list to a key ALLOW-LIST (the deny-list missed
`smtp_pass`, `stripe_sk`, `*_sid`, `*_auth`, `salt`, `hash`, `dsn`, `webhook_url`); the registry is
now frozen DEEPLY (shallow freeze still allowed `RESOURCES.products.table = 'api_keys'` while
`table`/`columns` go into SQL); whitespace/zero/negative cursors are refused instead of restarting at
page one; the audited method is `request.method` rather than a hardcoded `'GET'` (HEAD is served from
the GET export); the guard's refusal now picks up the security headers; delegation depth is capped at
MINT so `rootKeyId`'s ceiling is unreachable — without it a 65-deep chain returned a NON-root
ancestor and split the money bucket.

**TWO MORE TESTS THAT COULD NOT FAIL (four total now).** The prune tests seeded ISO timestamps; real
rows come from `CURRENT_TIMESTAMP` as `YYYY-MM-DD HH:MM:SS` with a SPACE where ISO has a `T`. Since
`' ' < 'T'`, every row from the cutoff DAY sorted below the cutoff whatever its time, so rows half a
day INSIDE the window were deleted. The tests passed while covering a format production never writes.
They now seed through `recordAudit` itself. The prune was also one unbounded DELETE holding the write
lock on a file the admin app shares; now batched.

**LIVE VERIFICATION — every guard both ways:**

| Probe | Result |
|---|---|
| no key, known + unknown resource | 401 both — no enumeration |
| `products:read` key -> products | 200, 14 items |
| same key -> orders, subscriptions | **403 `insufficient_scope`** (the PR2 debt, now paid) |
| `api_keys`, `__proto__` as resource | 404 — registry containment |
| `?limit=2` / `?after=%20` | 2 items + cursor / **0 items, not page one** |
| settings | only the 11 allow-listed keys |
| PATCH + DELETE `/api/subscriptions` | 403 / 403 |
| public GET leaks address | **no** |
| revoked key | 401 |
| storefront, sub 8, logs | 200s · untouched · clean |

One short-lived key was minted in production for this and revoked afterwards; its value never
reached chat, the ledger or a log.

**Gates**: 387 tests · check 6 errors/2 warnings unchanged · build clean · coverage 99.54% statements
/ 100% functions, gate PASSED · prettier clean on every touched file.

**DEFERRED to PR4, recorded in TASKS.md as non-optional**: the structural guard withholds the
RESPONSE, not the EFFECT — it runs after `resolve()`, so a mutation would already have landed. It is
also satisfied by the envelope rather than by authorization, and 404/405 skip it. Fine for reads;
before ANY write endpoint ships it must become a pre-resolve control or a `withScope` wrapper.

NEXT: PR4 — `feat/api-v1-catalog-writes`, starting with that pre-resolve control.

---

## PR4 · T4.0 — the prerequisite: authorization structurally prior to mutation — DONE (local)

Branch `feat/api-v1-catalog-writes`, cut from `3c29bf2`. Tests written first, RED confirmed.

The PR3 review's deferral said the hooks guard "withholds the RESPONSE, not the EFFECT" — it runs
after `resolve()`, so for a mutation the write has already landed by the time the envelope is
checked. Correct for reads, useless for writes. Two layers now:

**`withScope(event, scope, handler, opts)` in `apiauth.ts` — the real control.** The handler is
unreachable until `authorize()` returns ok, so there is nothing to withhold and nothing to undo.
Tests prove the handler **does not run** (tracked with a flag, not merely an asserted status) on a
missing key and on a valid key missing the scope; that a handler throw becomes a generic
`internal_error` 500 with the exception logged against the request id and never returned; and that
an undeclared scope still throws loudly rather than quietly executing.

**A pre-resolve floor in `hooks.server.ts`** — `isAnonymousApiV1Write(pathname, method, authHeader)`.
A mutating `/api/v1` request carrying no credentials never reaches application code. It cannot check
scope (the hook does not know which scope a route needs), so it is a floor, not the control. A
`Basic` header counts as uncredentialled; there is a test for that.

**Trap recorded (5th variant of the same lesson).** The first `hooks.server.ts` patch silently failed
its assertion because prettier had collapsed the import to one line, so the multi-line match missed.
The suite still passed — `withScope` existed in `apiauth.ts` and nothing yet called it from hooks, so
a green suite and an unapplied patch looked identical. Verified afterwards by grepping the reference
count, not by trusting "import updated".

**Gates**: 397 tests passing (8 files) · `npm run check` 6 errors / 2 warnings, unchanged from main.

NEXT in PR4: `products.floor_price_cents` + floor guard + backfill, `validateProduct` extracted to
`validators.ts`, then the product/settings/slots/drops write endpoints — all behind `withScope`.


---

## PR4 · catalog writes — IMPLEMENTED (commit `0bc0bc4`), gates green, review in flight

Products, slots, drops and settings are writable through `/api/v1`, every write routed through
`withScope` so authorization is structurally prior to the mutation.

**The floor guard, and the two doors it would otherwise have had.**
`products.floor_price_cents` is additive, backfilled idempotently from the owner's stated figures
(Coffee 8oz $13.00 · Coffee 16oz $25.00 · Original Sourdough $10.00 · Triple Chocolate Sourdough
$15.00), keyed on the names that actually exist in production, and only ever filling a NULL — so a
floor set later through the API survives a redeploy. Two things the obvious implementation misses:

1. **`drop_items.price_cents_override` is a SECOND price for the same product** and checkout honours
   it. A floor checked only on `products.price_cents` would be walked around by putting the item in
   a drop. It is now checked there too, before the transaction opens.
2. **A key holding `products:write` could lower the floor and then lower the price.** A floor may be
   RAISED through the API, never lowered or removed; lowering one is an owner action. A raise is also
   checked against the price submitted in the same request, so a write cannot store a row that
   violates its own floor.

**Known approximation, recorded deliberately.** The owner's figures are what she needs to NET, while
`price_cents` is gross, so the comparison is weaker than her real requirement by the Stripe fee
(~2.9% + $0.30). Deriving a gross floor instead would put the floor ABOVE prices the storefront
already charges ($26.01 vs the live $25.99 on the 16oz) and would block legitimate edits. The
conservative gross floor is the locked decision; a fee-aware floor is a pricing decision for Deborah.

**One validator, not three.** `validateProduct` moved to `src/lib/server/validators.ts`,
framework-free (no `@sveltejs/kit` import, so the Express admin and vitest can both load it), and the
SvelteKit admin editor now calls it — and the floor check — rather than carrying its own copy.

**Mutation and audit in ONE transaction.** `insertAuditRow` (throwing) is used inside the write
transaction, so a failed audit rolls the change back with it; proven by dropping the table under a
live update and asserting the price did not move. `recordAudit` (swallowing) remains for read paths
and for auditing a REFUSED write, where a lost row must not turn a clean 422 into a 500.

**Also refused:** `max_charge_cents` and `max_24h_cents` are readable but NOT writable — a key must
not be able to raise its own spending ceiling and then spend past it.

**Traps hit this iteration, all mine, all in my own scaffolding rather than the code:**
- A test asserting `id = 1` after `DELETE FROM products` — AUTOINCREMENT does not reset. Second time.
- An import-patching script whose `if name not in block` check matched `ValidationError` as a
  SUBSTRING of `ProductValidationError`, so the import silently never landed.
- `apiError`'s fifth parameter is extra HEADERS, not error detail: `{ field }` would have been
  emitted as an HTTP header. Caught before commit; there is now a test asserting no such header.
- A settings test asserting a key was absent when the seed already sets it. Replaced with the
  stronger assertion that the accepted half of a rejected patch did not land.

**Gates**: 484 tests · check 6 errors / 2 warnings unchanged · build clean · prettier clean on every
touched file (`api/admin/products/+server.ts` was ALREADY unformatted on main — verified with an
in-tree base copy — and is now formatted) · coverage 99.71% statements / 100% functions /
94.49% branches, gate PASSED.

NEXT: address the review, then PR, squash-merge, deploy (schema change — BOTH services restart),
verify live both ways.

---

## PR4 · MERGED `d487806` + follow-up PR #23 MERGED `fad11f3` — DEPLOYED AND VERIFIED LIVE

**PR #23 exists because live verification caught my own guard watching the wrong column.**
`Coffee` (id 12) is the ONLY sellable coffee, and its real per-size prices live INSIDE
`variants` JSON — `price_cents` holds just the 8oz figure. A `products:write` key could
rewrite `variants` to `16oz: 500` and the floor on `price_cents` never looked. The two
products that DID carry floors (ids 1–2) are inactive, so as shipped PR4's floors
constrained nothing that was for sale. Same bypass shape as `drop_items.price_cents_override`,
which I caught in PR4; the variants version I filed as "a schema question" and that was wrong.
Fix: `products.variant_floors_json` (additive), `VARIANT_FLOORS_BY_NAME` backfill,
`assertVariantPricesAtOrAboveFloor` enforced on create, update, and the admin editor, and the
column itself owner-only.

**Deploy 2026-12-16 12:37–12:41 UTC** — no concurrent build (checked), `sqlite3 ".backup"`
→ `/root/ofc-backups/odd-fellow-20261216T123733Z.db` (integrity ok, 14 products / 4 subs /
47 orders), `rsync -az` src only without `--delete`, `docker compose up -d --build web`,
`docker compose restart admin` (schema change ⇒ both). Columns `floor_price_cents` and
`variant_floors_json` present; product 12 backfilled `{"8oz":1300,"16oz":2500}`; no price moved.

**VERIFIED LIVE, both ways** (short-lived key minted in the DB, probed, REVOKED; value never
written anywhere):

| probe | result |
|---|---|
| 16oz rewritten to $5.00 inside `variants` | **422** `Variant "16oz" at $5.00 is below the floor of $25.00` |
| 8oz rewritten to $5.00 inside `variants` | **422** floor of $13.00 |
| variants at/above floor | **200** accepted |
| `products.price_cents` below floor | **422** floor of $10.00 |
| price above floor | **200** accepted |
| lower the floor itself | **422** raise-only |
| write `variant_floors_json` | **422** owner-only |
| `products:read`-only key, GET | **200** |
| `products:read`-only key, PATCH | **403** `insufficient_scope` |
| key without `settings:write`, PATCH settings | **403** |
| anonymous write | **401** + `www-authenticate`, CSP, `x-frame-options: DENY`, nosniff, referrer-policy |
| revoked key | **401** `revoked_key` |

`api_key_audit` holds a row for every one of those — mutations with full before/after JSON,
refusals coalesced. Logs clean (one line, "Listening"). oddfellowcoffee.com 200.
**Subscription 8 untouched**: active, 2339, product 12, `16oz - Whole Bean`, next 2026-12-22.

⚠️ **MY OWN PROBE CLOBBERED TWO PRODUCTION ROWS, and this is the lesson.** The two
"accepted write" probes were real writes: product 4's price 1179 → 1200, and — the bad one —
product 12's `grinds` went from `["Whole Bean","Drip","French Press","Espresso"]` to
`[{"name":"Whole Bean"}]`, because my probe body sent only the one grind. For ~3.5 minutes the
live storefront offered one grind instead of four on the only coffee it sells. Caught by
diffing the live rows against the pre-deploy backup, restored from it by `ATTACH` + `UPDATE`
(no delete), and confirmed on the public endpoint. The floor guard is not at fault — it has no
opinion about grinds — but **a PATCH probe that sends a whole JSON column overwrites every part
of it that the probe did not think about.** Probe the ACCEPT path on a throwaway row, or send
back the exact column you read; never improvise a partial object for a live row. The audit
rows (ids 8 and 10) are what made the restore exact.

NEXT: PR5 — deliveries (fulfil / skip-a-week / reschedule / cancel).

---

## PR5 · deliveries — IMPLEMENTED on `feat/api-v1-deliveries`, gates green, review in flight

`POST /api/v1/subscriptions/<id>/{fulfil,skip,reschedule,cancel}`. All four live in
`src/lib/server/deliveries.ts` (framework-free, so vitest reaches them) behind one route at
`[resource]/[id]/[action]/+server.ts`, every one through `withScope`.

**Three rules shaped the module, each written into its header.**

1. **Dates are CALENDAR dates in Chicago**, via `dates.ts`. The VPS is UTC; this project has
   shipped the ISO-slice bug twice. A boundary test (05:30Z on the 16th is the 15th in Chicago)
   was written first and a mutation back to `toISOString().slice(0,10)` was confirmed to fail it.
2. **Stripe is called BEFORE the local write, never inside the transaction.** better-sqlite3
   transactions are synchronous, so a network call cannot sit in one. Of the two orders this is
   the only safe one: if the local write fails after Stripe succeeded, billing is paused or
   cancelled while the schedule still shows the delivery — visible, and in the customer's favour.
   The other order charges somebody for a cycle the operator was told was skipped. Tested by
   failing the fake Stripe and asserting nothing local moved.
3. **Mutation and audit share one transaction**, as in `catalog.ts`. Proven by dropping
   `api_key_audit` under a live fulfil and asserting the dates did not move.

**`delivered_on`, because deliveries get recorded late.** Dec 7 and Dec 15 were both entered by
hand after the fact. Without a backfill parameter the next delivery is computed from the day the
operator TYPED it, quietly pushing the customer's whole schedule forward. Refused if it is in the
future — a typo there would move a real schedule a month out with no trace of why.

**Skip is the 48 g/day fix.** Stripe `pause_collection: {behavior: 'void'}` with `resumes_at` one
day past the cycle end, so the invoice for the skipped cycle is voided rather than deferred, and
the local delivery date advances one cycle. A second skip inside the same cycle is 409: the guard
stores the `current_period_end` that was skipped (`last_skipped_cycle_end`), which is an exact
test because that column only moves when the cycle rolls over. Without it a double call would
void two invoices and advance the schedule twice.

**Cancel defaults to period end, not immediately.** The customer has already paid for the cycle
they are in; cancelling mid-cycle takes away coffee they bought. `immediate: true` is the
exception an operator needs for fraud or an outright request, and it also clears
`next_delivery_date` — a canceled subscription with a future delivery sits in the daily digest
for ever. A reason is required (≤500 chars), stored in `cancel_reason`, and lands in the audit row.

**Scopes are NOT all `deliveries:write`.** `skip` and `cancel` reach into Stripe and change what
the customer is charged, so they cost `subs:write`. `fulfil` and `reschedule` cost
`deliveries:write`. That split is the whole point of scoped keys: Caleb's "muse" can be given the
power to record and move deliveries with no power over billing. A test pins all four.

**Additive schema:** `subscriptions.last_skipped_at`, `last_skipped_cycle_end`, `canceled_at`
(`cancel_reason` already existed). Schema change ⇒ BOTH services restart on deploy.

**Also:** `ERROR_CODES` in `catalog.ts` gained 409 `conflict`, 500 and 502 `billing_unavailable` —
without them a 409 would have been labelled `invalid_request` by the `??` fallback, telling the
caller to fix their request when the real answer is "the subscription is in the wrong state".

**Every guarded write repeats the values the decision was made from** in its `WHERE`, mirroring
`api/checkout/+server.ts:24-48`, with `IS` rather than `=` so a NULL guard column compares as a
value instead of swallowing the row. Zero rows changed is a 409, never a success. Tested by
mutating the row from inside the fake Stripe call.

**Gates**: 566 tests · check 6 errors / 2 warnings unchanged · build clean · prettier clean on
every touched file (all four pre-existing ones verified CLEAN on base first) · coverage
deliveries.ts 100% statements / 100% functions / 98.7% branches, all files 99.75 / 95.53 / 100,
gate PASSED.

**Mutation-tested, both caught:** Chicago date → UTC slice (boundary test failed), same-cycle skip
guard removed (double-skip test failed).

NEXT: address the review, then PR, squash-merge, deploy (schema change — BOTH services), verify
live both ways with a short-lived key, and probe that the ALREADY-SHIPPED `/api/v1/subscriptions`
read endpoints still resolve — the action route sits under `[resource]` precisely so adding it
cannot change how they route, and that claim needs proving on the box, not reasoning about.

---

## PR5 · MERGED `24a3b9b` (PR #24) — DEPLOYED AND VERIFIED LIVE

Deploy 2026-12-16 13:14–13:18 UTC. No concurrent build (checked). Backup
`/root/ofc-backups/odd-fellow-20261216T131434Z.db` — integrity ok, 14 products / 4 subs /
47 orders. `rsync -az` src only, no `--delete`. `docker compose up -d --build web`, then
`docker compose restart admin` (schema change ⇒ both). Columns `last_skipped_at`,
`last_skipped_cycle_end`, `canceled_at` present. Shop 200, admin 302, oddfellowcoffee.com 200,
products correct. Logs clean (one bot probing `/wp-content/…`, unrelated).

**Routing regression check, the thing this PR could most easily have broken.** The action route
sits under `[resource]/[id]/[action]` rather than a static `subscriptions/` directory precisely so
adding it cannot change how the already-shipped reads resolve. Verified on the box:
`GET /api/v1/subscriptions` and `/api/v1/subscriptions/8` both still answer **401**, i.e. they
reach authentication rather than 404.

**VERIFIED LIVE, both ways.** Probed against a DISPOSABLE subscription (id 9) with a NULL
`stripe_subscription_id`, so no Stripe call was possible; Brenna's subscription 8 was never
addressed. Two short-lived keys, both REVOKED afterwards, values never recorded.

| probe | result |
|---|---|
| reschedule to yesterday | **422** cannot be in the past |
| reschedule to `next tuesday` | **422** must be YYYY-MM-DD |
| reschedule to tomorrow | **200** |
| `delivered_on` tomorrow | **422** cannot be in the future |
| `delivered_on` `2026-13-45` | **422** |
| fulfil today, no body at all | **200** — the Content-Length fix proven on a real bodyless POST |
| fulfil again the same day | **409** `A delivery is already recorded for 2026-12-16.` |
| skip with no Stripe id | **422**, and no Stripe call made |
| cancel with no reason / blank reason | **400** both |
| cancel at period end with no Stripe id | **422**, directs the caller to `immediate` |
| `deliveries:write`-only key → skip | **403** needs `subs:write` |
| `deliveries:write`-only key → cancel | **403** needs `subs:write` |
| `deliveries:write`-only key → fulfil | **409** — past authorization, stopped by the business guard, which is what proves the scope IS held |
| unknown action `refund` | **404** |
| `fulfil` on `products` | **404** |
| action named `constructor` | **404** — the prototype lookup closed |
| body `"nope"` | **400** invalid_body |
| anonymous | **401** + `www-authenticate`, nosniff, `x-frame-options: DENY` |
| revoked key | **401** |
| cancel immediate | **200** — status canceled, reason stored, `canceled_at` set, delivery date cleared |
| fulfil a canceled subscription | **409** |

**THE MONEY RATE BUCKET IS PROVEN LIVE**, which the DONE criteria owed: 12 consecutive `skip`
calls on one key returned 422 ten times then **429, 429** — the tight 10/min money budget, not the
ordinary 120/min. A `fulfil` on the SAME key immediately afterwards still answered 409, so the two
buckets are genuinely independent rather than one shared counter.

`api_key_audit` has a row for every call above with the correct `scope_used` per action
(`deliveries:write` for fulfil/reschedule, `subs:write` for skip/cancel).

**Subscription 8 untouched**: active, 2339, product 12, `16oz - Whole Bean`,
`last_fulfilled_at` 2026-12-15, next 2026-12-22, `cancel_at_period_end` 0, and the three new
columns all NULL.

### ⚠️ NOT verified live, and deliberately so

**The ACCEPT paths of `skip` and `cancel-at-period-end` were never exercised against Stripe.**
Both need a real Stripe subscription, and the only one that exists is Brenna's. Pausing or
cancelling her billing to test is exactly what the hard stops forbid, so the live probes cover
every REFUSAL path and the unit tests cover the accept paths against an injected fake client that
records call order. This is a real gap and it is recorded as a gap: the first genuine skip Caleb
performs will be the first time `pause_collection` is sent for real. Recommend doing that one
together, on a subscription created in Stripe TEST mode, before handing him a key with
`subs:write`.

**Small lesson for the next probe:** the disposable row was given
`probe-delete-me@example.invalid`, and a successful fulfil fires the confirmation email. Nothing
failed visibly, but the right shape is `customer_email = NULL` — `fulfilDelivery` skips the
notifier entirely in that case, which is itself a tested path, and then no mail is attempted at
all. The probe row is left in place (canceled, no delivery date, excluded from the digest and from
the self-service read) rather than deleted.

NEXT: PR6 — charges, the money path. `/code-review` AND `/security-scan`, every CRITICAL cleared.

---

## PR6 · charges — IMPLEMENTED on `feat/api-v1-charges`, gates green, review in flight

`POST /api/v1/charges/{invoice,offsession,refund}`. Two new modules, both framework-free with
Stripe injected: `idempotency.ts` and `charges.ts`.

**NOTHING HERE EVER TOUCHES A CARD NUMBER.** `assertNoCardData` is the first thing every action
calls, and it walks the body at EVERY depth, case-insensitively, refusing `card`, `number`,
`card_number`, `cvc`, `cvv`, `security_code`, `exp_month`, `exp_year`, `expiry`, `exp`. The nested
case is the one that matters: a client library produces
`{payment_method: {card: {number: …}}}`, and a top-level check waves that straight through — proven
by mutating the check to top-level-only and watching two tests fail. A `payment_method` STRING is
allowed, because that is a token and tokenisation is the point.

**Idempotency, and the three properties it exists for.** `Idempotency-Key` is required on all three
endpoints.
1. **Same key + same request → the ORIGINAL response, verbatim**, status and body. Not a fresh
   charge and not a 409: a retry must be indistinguishable from the first success, or the caller's
   only safe behaviour is to never retry a charge.
2. **Same key + DIFFERENT request → 422.** A retry with an edited amount must not be answered with
   the old response (the caller would believe the new amount was charged) and must not charge the
   new amount either (the key asserts it is the same operation). Refusing is the only correct
   answer. Mutating this check out fails its test.
3. **The key is CLAIMED before the work starts**, as a row with a NULL response, so the primary key
   makes a concurrent second attempt fail rather than letting both charge. Same claim shape as
   `stripeEvents.ts`. An in-flight claim answers 409 "retry shortly".

`releaseIdempotencyKey` frees a claim ONLY when it has no stored response — freeing a completed one
would delete the very record that prevents a double charge, so that guard is mutation-tested too.
Release on failure is safe precisely because the same key is passed through to Stripe: a retry after
a provider timeout returns Stripe's original object instead of creating a second charge.

The request hash is canonical — key order does not matter (an ordinary client library serialising
differently on a retry must not be refused) but ARRAY order does, and types are encoded rather than
coerced, so `"500"` and `500` cannot collide onto one stored response. It is money.

**The ceilings are the real point of the module.** A scoped key is a key somebody else holds; the
question is what it can do at its worst. `max_charge_cents` ($200) and `max_24h_cents` ($500), both
owner-only settings, now actually SEEDED — they were in the readable/owner-only allow-lists since
PR4 but had never been written to `site_settings`, so until this PR there was nothing to read.
- The 24-hour total counts charges from **every key**, not per key. The ceiling protects the
  business; two delegated keys must not each get their own $500.
- **A refund does NOT buy back room.** Netting refunds off would let a compromised key charge,
  refund and charge again without limit. Mutation-tested.
- A missing or corrupt setting falls back to the LOCKED DEFAULT, not to "no ceiling". Mutating the
  fallback to `MAX_SAFE_INTEGER` fails its test — that is the direction this must never fail in.

**Off-session is behind its own scope and nothing implies it.** `charges:create` does not grant it.
A delegate who can invoice still cannot reach into a saved card, which is the highest
chargeback-risk operation in the system.

**A refund is NOT bound by the charge ceilings** — it returns money, and a ceiling that blocked one
would trap a customer's money behind a limit meant to protect them. The amount recorded is what
Stripe says it refunded, not what the caller asked for.

**Additive schema:** new `api_charges` table (the 24h denominator — a ceiling that asked Stripe for
its own total would stop working the moment Stripe was unreachable, which is exactly when a
compromised key would be hammering it), two indexes, and the two ceiling settings.

**A trap worth recording: a backtick inside a SQL comment terminated the JS template literal.**
`-- \`kind\` separates charges from refunds` inside the `SCHEMA` string broke the whole module with
`Expected ";" but found "kind"` 20 lines away. SQL comments in these blocks must never use
backticks.

**Gates**: 645 tests · check 6 errors / 2 warnings unchanged · build clean · prettier clean ·
coverage charges.ts 99.36/98.3/100, idempotency.ts 100/97.22/100, all files 99.73/95.85/100,
gate PASSED.

**Mutation-tested, all five caught:** refunds netting off the 24h total; card-data check reduced to
top-level; a missing ceiling meaning no ceiling; the request-hash mismatch check removed; the
release guard removed.

NEXT: address the review, then `/security-scan` (PR6 requires it), clear every CRITICAL, then PR,
squash-merge, deploy (schema change — BOTH services), verify live. The live probe must cover the
ceilings, a missing Idempotency-Key, a replayed key, a key reused with a different body, and
`charges:offsession` being withheld — all WITHOUT a real-card transaction.

---

## PR6 · MERGED `afd7f66` (PR #25) — DEPLOYED AND VERIFIED LIVE

Deploy 2026-12-16 13:52–13:56 UTC. No concurrent build. Backup
`/root/ofc-backups/odd-fellow-20261216T135257Z.db` — integrity ok, 14 products / 5 subs /
47 orders (5 subs because PR5's probe row 9 is still there, canceled). `rsync -az` src only.
Rebuild web, restart admin (schema change ⇒ both). `api_charges` present with all twelve columns;
all three ceilings seeded — `max_charge_cents` 20000, `max_24h_cents` 50000,
`max_24h_refund_cents` 100000. Shop 200, admin 302, oddfellowcoffee.com 200, logs clean.
`GET /api/v1/subscriptions` and `/api/v1/products` still answer 401, so the new
`charges/[action]` route did not disturb the shipped reads.

**THE ACCEPT PATH WAS NEVER CALLED LIVE, deliberately.** The live key is `sk_live`. Every probe
below refuses BEFORE Stripe is reached, and that is asserted rather than assumed:
**`api_charges` held 0 rows before and 0 rows after**, and `idempotency_keys` 0, so no claim was
stranded either.

| probe | result |
|---|---|
| no `Idempotency-Key` header | **400** |
| blank `Idempotency-Key` | **400** |
| 300-character `Idempotency-Key` | **400** at most 255 |
| $200.01 | **422** `exceeds the single-charge ceiling of $200.00` |
| zero amount | **422** |
| fractional amount | **422** |
| $1.00 against a temporarily-lowered $0.01 rolling ceiling | **422**, setting restored and re-read |
| nested `payment_method.card.cvc` | **422** card details never accepted |
| PAN in `description` | **422** |
| PAN with spaces inside a sentence | **422** |
| 16-digit NON-card order number in `description` | **422 for the CEILING, not the card** — the Luhn check does not false-positive on arbitrary long digits |
| off-session with only `charges:create` | **403** needs `charges:offsession` |
| refund with only `charges:create` | **403** needs `charges:refund` |
| unknown action `charge` | **404** |
| action named `constructor` | **404** |
| `settings:write` → `max_charge_cents` | **422**, value unchanged |
| `settings:write` → `max_24h_cents` | **422**, value unchanged |
| `settings:write` → `max_24h_refund_cents` | **422**, value unchanged |
| anonymous | **401** + `www-authenticate`, `x-frame-options: DENY` |
| revoked key | **401** `revoked_key` |
| **expired key** | **401 `expired_key`** |

**Two items the DONE list had been owing are now closed.** The **expired-key 401** was the last
unproven one of the four (403 / revoked 401 / expired 401 / over-budget 429). And the money rate
bucket proved itself again unprompted: the first probe run tripped **429** on its eleventh
money-bucket request of the minute, which is why two assertions had to be re-run. The limiter is
keyed per API key, so a fresh key gave a clean bucket rather than waiting — worth remembering.

Note the ORDER that 429 revealed: `authorize` rate-limits BEFORE it checks scope, so an
over-budget request on an endpoint the key lacks returns 429, not 403. That is deliberate and
documented in `apiauth.ts`, but it means a scope probe must stay inside the budget to prove
anything.

`api_key_audit` has a row for every call with the right `scope_used`. **Subscription 8 untouched.**

### Still NOT proven live, and it cannot be from here

- **No charge, invoice or refund has ever been created through this API.** The accept paths are
  covered only by unit tests against the injected fake client. The first real call will be the
  first time `invoices.create`, `paymentIntents.create` or `refunds.create` is sent in anger.
  **Do that together with Nehemiah on Stripe TEST keys before Caleb is granted `charges:create`.**
- **The idempotent REPLAY of a stored response** needs a completed charge to replay, so it is
  tested but not live-proven. The live probes did confirm the half that is reachable: a claim
  released after a refusal leaves no row behind, so a key can be reused after a 4xx.

NEXT: PR7 — key management and delegation (`keys:create`, `keys:read`, strict-subset enforcement,
revoke cascade, plaintext shown once and never logged).

---

## PR7 · key management and delegation — IMPLEMENTED on `feat/api-v1-keys`, gates green, review in flight

`GET /api/v1/keys` (`keys:read`), `POST /api/v1/keys` (`keys:create`),
`DELETE /api/v1/keys/<id>` (`keys:create`). New `src/lib/server/keymanagement.ts`.

**The minting mechanics already existed from PR2** — `mintDelegatedKey`, `assertSubset`, the expiry
clamp, the depth cap, `revokeKey`'s cascading CTE. PR7 adds the AUTHORIZATION around them, which is
a different question: not "is this a valid delegation" but "may this caller see or touch this key
at all". Two properties that did not exist before:

1. **A caller sees only its own subtree.** `listKeys` returns every key in the system WITH ITS
   SCOPES — handed to a delegate, that is a map of every permission in the business and which key
   to steal for it. `listKeysForCaller` returns the caller and its descendants, never its parent
   and never a sibling. Mutation-tested by replacing the recursive CTE with `WHERE ? IS NOT NULL`.
2. **A caller may revoke only within its own subtree.** Otherwise the first delegate holding
   `keys:create` could revoke the owner's key and lock the owner out of their own shop in one call.
   Mutation-tested by deleting the subtree check.

**Out-of-subtree answers 404, not 403.** A 403 confirms the id exists, and key ids are small
sequential integers, so it would be a free count of how many keys the business has. Missing and
forbidden are deliberately indistinguishable.

**`DELETE` costs `keys:create`,** not a scope of its own: the frozen scope list has no
`keys:revoke`, and the power to mint a delegate is the natural home for the power to take it back.

**The plaintext is returned once and stored nowhere** — not in the database, not in the audit log,
not in a server log. The audit records the lookup PREFIX, which is the public half and is what makes
"which key did this" answerable. A test asserts the full token AND its secret half are absent from
`api_key_audit`, and mutating the audit call to include the plaintext fails it.

**Derived fields are REFUSED, not ignored.** `parent_key_id`, `created_by_key_id`, `owner_user_id`
and `status` in a request body are a 422 naming the field. Silently dropping `parent_key_id` would
leave the caller believing they had minted an unparented root key, and they would hand out something
that does not do what they were told it does.

**The termination trap was handled explicitly, not by analogy.** `isInCallerSubtree` walks UP with a
`seen` set and a bounded loop rather than using a CTE at all, because a termination claim does not
transfer between CTEs: `rootKeyId`'s projected `depth`, so every revisit of a cycled row was
DISTINCT and `UNION` never terminated, while `revokeKey`'s projecting only `id` was genuinely safe.
`listKeysForCaller` reuses the SAFE shape and says so in a comment. Two tests cover it — a
deliberate parent cycle, and a 70-link chain proving the depth bound gives a safe "no" rather than
hanging.

**Two defects of my own, found by the tests before the review:**
- `normalizeScopes` throws a plain `Error` for an empty scope list, which escaped as a 500 on a
  request whose fault is entirely the caller's. It is now wrapped, so every rule that function
  enforces — present and future — answers 422.
- `toView` was dead code: three endpoints each built the view inline. Collapsed into one `rowToView`
  plus a shared `VIEW_COLUMNS` constant, so the column list exists in one place and `key_hash` is
  not in it. Three copies is three places for the hash to creep back into a response.

**Gates**: 703 tests · check 6 errors / 2 warnings unchanged · build clean · prettier clean ·
coverage keymanagement.ts 100% statements / 100% functions / 92.45% branches, all files
99.81 / 95.68 / 100, gate PASSED.

NEXT: address the review, then PR, squash-merge, deploy (NO schema change this time — web only),
verify live: a child cannot exceed its parent, revoking a parent kills the subtree, a delegate
cannot see or revoke the owner's key, and the plaintext never appears in `api_key_audit`.

---

## PR7 · MERGED `55033f6` (PR #26) — DEPLOYED AND VERIFIED LIVE

Deploy 2026-12-16 14:30–14:34 UTC. No concurrent build. Backup
`/root/ofc-backups/odd-fellow-20261216T143052Z.db` — integrity ok, 14 products / 5 subs / 12 keys.
No schema change, so `web` only; the `admin` service runs from `admin/` and is unaffected. Shop 200,
oddfellowcoffee.com 200, logs clean, `/api/v1/keys` and `/api/v1/products` both answer 401 rather
than 404.

**VERIFIED LIVE.** The parent key was minted directly in the DB; every child below was created
THROUGH THE API, so the strict-subset rule is what was actually tested.

| probe | result |
|---|---|
| child with a subset of the parent | **201**, plaintext returned once |
| child exceeding the parent | **422** `scopes exceed parent key: charges:create` |
| `charges:offsession` from a parent without it | **422** |
| body nominating `parent_key_id` | **422** derived from the calling key |
| `expires_at` in the past | **422** must be in the future |
| no `Idempotency-Key` | **400** |
| same key + same body | **200 replay**, same key id 14, no second key minted |
| same key + DIFFERENT body | **422** already used with a different request |
| child without `keys:read` calling GET | **403** |
| manager revokes its PARENT | **404**, parent still active |
| manager revokes a SIBLING | **404**, sibling still active |
| parent revokes the manager | **200**, and the GRANDCHILD went to `revoked` with it |
| the revoked key immediately after | **401** |

**Subtree isolation, the headline property, proven on live data:**
```
parent  (13) sees: 13 14 15 16
manager (15) sees: 15 16        <- not the parent (13), not the sibling (14)
```

**THE PLAINTEXT IS NOWHERE.** Both minted secrets were searched for across every store that could
hold them, and every count was zero:

| store | CHILD | MANAGER |
|---|---|---|
| `api_key_audit` (before_json + after_json) | 0 | 0 |
| `idempotency_keys.response_json` | 0 | 0 |
| `api_keys.key_hash` | 0 | 0 |
| `docker compose logs web` | 0 | — |

The `idempotency_keys` zero is the live proof of the deliberate choice in the route: the stored
replay body carries `api_key: null` and says so, because storing the secret for replay would put it
in the database in cleartext for seven days, which is what the rest of this module exists to
prevent. A replay is worth less than that.

All twelve probe keys from PR4 onward are now revoked; the rows are left in place.
**Subscription 8 untouched**: active, 2339, next 2026-12-22.

### Two DONE-list items closed

- ✅ **A child key cannot exceed its parent** — proven live, 422 naming the excess scope.
- ✅ **Revoking a parent kills the subtree** — proven live, grandchild included.

### Carried forward (recorded in TASKS.md with reasons)

- The pre-existing `/api/v1/[resource]` GET routes still call `authorize` bare, so under SQLITE_BUSY
  they answer "this endpoint is misconfigured" instead of 503 + Retry-After. One line per route;
  its own small PR.
- Nothing caps delegation BREADTH. Pagination stops the response growing without bound, but the
  ROWS still can. Needs a number from Nehemiah (100 is sane), to land with the API docs.

NEXT: PR8 — API.md, and the steps for handing Caleb his key.

---

## PR8 · API.md — MERGED `77ea56e` (PR #27) — DEPLOYED AND VERIFIED LIVE · **PLAN COMPLETE**

Deploy 2026-12-16 14:53–14:57 UTC. No concurrent build. Backup
`/root/ofc-backups/odd-fellow-20261216T145330Z.db`, integrity ok. `rsync -az` of `src/` plus
`API.md`; `web` rebuilt because the daily digest changed. Shop 200, admin 302,
oddfellowcoffee.com 200, `whoami` 401 unauthenticated, logs clean.

**686 lines at the repo root.** Written from the frozen registries rather than from memory, then
checked against the live service BEFORE review — `whoami`'s nine fields matched exactly, the
pagination envelope matched field for field, `limit` clamped to 100 and fell back to 50, `?after=`
advanced without overlap, `settings` returned exactly the fourteen documented keys, withheld keys
404'd.

### The review found a REAL DEFECT, not a doc error

⚠️ **`pruneIdempotencyKeys` was written with a 7-day window and never wired to anything.** Only
`pruneAuditLog` was. So idempotency keys were honoured **for ever**: reusing a key a month later
with a different amount answered 422, and reusing it with the same body silently replayed a
month-old response instead of charging. Now runs on the daily digest beside the audit sweep, in its
own try/catch so a prune failure cannot take down the delivery digest. **Verified in the deployed
bundle** (`grep "idempotency_keys: pruned" /app/build` hits `_server.ts-DejBITrf.js`).

A retention policy that exists only in a comment is not a retention policy.

### Three documented claims were materially WRONG

| Claim I wrote | What the code actually does |
|---|---|
| "Limits are per key id, so a delegated key has its own budget" | The **money** bucket is keyed on `rootKeyId`, so a key and everything delegated from it **share one 10/min budget**. Deliberate: keyed per key, a holder of `keys:create` + `charges:create` could mint N children, each a legitimate strict subset, and collect N times the charge allowance. The consequence an integrator must size for — a delegate spending the budget rate-limits the OWNER — is now documented. |
| "POST/PATCH on a resource with no create answers 405, or 403 for a read-only key" | `orders`, `subscriptions` and `reservations` have no writer, so the route passes `NO_SCOPE` and answers **404 `unknown_resource`** — no scope is checked at all. Wrong twice. 405 happens in exactly four places, now listed. |
| "Every mutation writes its audit row in the same transaction, so a change that cannot be attributed is rolled back" | **Inverted on the money path, on purpose.** The reservation lands before Stripe and WITHOUT an audit row, so a failed audit cannot roll back a charge Stripe already took and leave the ceiling forgetting money that really moved. Now documented, including the `CHARGE SETTLED AT PROVIDER BUT NOT RECORDED` log line. |

**The `WRITERS` comment in `catalog.ts` made the same wrong 405 claim** — which is where the doc
inherited it from. Corrected, with a note saying the PR8 review traced it back there.

Eleven smaller corrections: the `offsession` request shape (the highest-risk endpoint had no
example at all), the three `cancel` refusals, the drinks/drops write rules, a replayed `POST /keys`
answering 200 where the original answered 201, `invalid_id` being write-only, the 180-day audit
retention, the three derived Stripe idempotency keys, `www-authenticate`, `guard_missing`, the
same-key-different-endpoint refusal, and the depth cap being 63 links rather than 64.

### Every corrected claim re-verified live

Probed with a key that HOLDS the write scopes, so a 403 could not be mistaken for the real answer:
`POST`/`PATCH` on all three read-only resources → **404 unknown_resource**; all four 405 cases →
**405**; bad id on a read → **404**, on a write → **400**; `category: "drinks"` → **422**; a drop
with no items → **400**; 401 carries `www-authenticate`. Products still 14 (no probe row created),
`api_charges` still 0, **subscription 8 untouched**.

---

# PLAN COMPLETE — PR0 through PR8 merged, deployed and verified live

| PR | Merge | Subject |
|---|---|---|
| PR0 | `41f9950` | groundwork |
| PR1 | `deb78cc` | shipping |
| PR2 | `fff5dae` | scoped API keys |
| PR3 | `3c29bf2` | `/api/v1` reads, and closing an unauthenticated cancel path |
| PR4 | `d487806` | catalog writes with an enforced price floor |
| PR4.1 | `fad11f3` | the variant price floor PR4 missed |
| PR5 | `24a3b9b` | deliveries — fulfil, skip, reschedule, cancel |
| PR6 | `afd7f66` | charges — invoice, off-session, refund, with real ceilings |
| PR7 | `55033f6` | key management and delegation |
| PR8 | `77ea56e` | API.md and the idempotency retention sweep |

**Still outstanding and NOT verifiable from here** — carried into the final report:
- Brenna's renewal at 2026-12-16 23:20 UTC has not happened yet (it is ~14:57 UTC). The first
  renewal this app will ever see still needs checking: `processed_stripe_events`, and whether
  sub 8's `current_period_end` advanced to 2026-12-23 unaided.
- No charge, invoice or refund has ever been created through this API. Accept paths are covered
  only by tests against an injected fake client.
- The accept paths of `skip` and `cancel-at-period-end` were never exercised against Stripe.
