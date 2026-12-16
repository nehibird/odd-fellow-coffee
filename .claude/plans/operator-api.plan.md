# Plan: Operator API (full-capability programmatic access)

**Requested by**: Nehemiah, 2026-12-15
**Goal**: Caleb can do programmatically anything the admin UI can do — charges, products,
subscriptions, deliveries, orders, drinks/slots/drops, settings — and can later delegate a
*subset* of that to a third party without sharing his own key or gaining new power.
**Complexity**: Large (money path + new authn/authz subsystem + two services)

## 1. What exists today (verified, not assumed)

| Thing | Reality |
|---|---|
| Services | **TWO**: `web` (SvelteKit, 127.0.0.1:3200) and `admin` (Express, 127.0.0.1:3201, `BASE_PATH=/admin`). Separate Dockerfiles, **same SQLite file** via bind mount. |
| Storefront auth | `src/lib/server/auth.ts` — one shared `ADMIN_USERNAME`/`ADMIN_PASSWORD` from `$env/static/private`, in-memory session `Map`, 8h, 5-attempt rate limit. No users, no roles, no attribution. |
| Admin-service auth | `admin/lib/auth.js` — **real users**: `admin_users` (bcrypt `password_hash`) + `admin_sessions` (SQLite session store). 1 user row live. |
| Which admin is canonical | `src/routes/api/admin/products/+server.ts:9` says `admin/routes/products.js` "is the editor that is actually deployed". Product editing exists in **both**. |
| Stripe | Lives only in `web` (`src/lib/server/stripe.ts`, `api/checkout`, `api/webhook/stripe`). The `admin` service has no Stripe. |
| Tests | vitest, `src/lib/server/**/*.test.ts` only (`vitest.config.ts`). Logic outside `src/lib/server/` is untestable by the current harness. |
| Schema changes | Additive only, via the `alterStatements` array in `src/lib/server/db.ts:71`. |

**Consequence**: the API belongs in **`web`**, because that is where Stripe, `getDb()` and the
test harness are. `admin_users` is the identity table to build on — it already has bcrypt.

## 2. Patterns to mirror

| Category | Source | Pattern |
|---|---|---|
| Endpoint shape | `src/routes/api/admin/products/+server.ts:1` | `json()` / `error()` from `@sveltejs/kit`; a `validateX()` helper that `throw error(400, msg)` per field; `MAX_*` consts |
| Auth gate | `src/routes/api/admin/subscriptions/+server.ts:7` | first line of every handler is the auth check |
| Atomic writes | `src/routes/api/checkout/+server.ts:24-48` | conditional `UPDATE` inside `db.transaction()` — **reuse, do not invent** |
| Password hashing | `admin/lib/auth.js:48` | bcrypt compare against `admin_users.password_hash` |
| Schema | `src/lib/server/db.ts:71` | append to `alterStatements`, wrapped in try/catch |
| Tests | `src/lib/server/reservations.test.ts` | temp DB per test, single fork |

## 3. Prerequisite — PR0, must land first

An API that writes subscription state while **renewals are invisible** compounds the drift I
have hand-patched twice. Fix the intake before adding writers:

- Stripe webhook endpoint is subscribed to **2** events; the code handles **5**.
- No `invoice.payment_succeeded` handler exists at all.
- `daily-digest` matches `next_delivery_date = today` exactly — an overdue delivery never resurfaces.
- `fulfill` does UTC date arithmetic on a UTC VPS (off-by-one for evening CT deliveries).

## 4. Design — the key model

```
api_keys          id, prefix, key_hash, name, owner_user_id, parent_key_id,
                  scopes (JSON array), status, last_used_at, expires_at,
                  created_at, revoked_at, created_by_key_id
api_key_audit     id, key_id, ts, method, path, scope_used, target_table,
                  target_id, request_id, status_code, before_json, after_json
```

- Key format `ofc_live_<prefix>_<secret>`; only a **hash** is stored (bcrypt, matching `admin/lib/auth.js`).
  Shown once at creation. Prefix is the lookup index so verification is one bcrypt compare, not a table scan.
- **Scopes**, not roles: `products:read`, `products:write`, `subs:read`, `subs:write`,
  `deliveries:write`, `orders:read`, `orders:write`, `drinks:write`, `settings:write`,
  `charges:create`, `charges:refund`, `keys:create`. Caleb gets all of them.
- **Delegation by construction**: a child key's scopes must be a strict subset of its parent's,
  and revoking a parent cascades. This is how "his muse" gets access later without Caleb's key
  and without the ability to exceed Caleb's own power. Designing it in now costs nothing;
  retrofitting it onto a god-token costs a rewrite.
- Keys live in the **database**, not env — so issuing and revoking needs no container rebuild.
  (`$env/static/private` inlines at build time; this is why the shared password can't be rotated
  without a rebuild.)

## 5. Design — the money path

Three distinct things get conflated by "make charges". Proposed defaults:

| Capability | Mechanism | Default |
|---|---|---|
| Bill a customer for an off-cycle bag | Stripe **invoice** or payment link, customer pays | **on** (`charges:create`) |
| Charge a saved card without the customer present | Stripe off-session `PaymentIntent` | **off** — separate scope, explicit opt-in |
| Refund | `refunds.create`, capped per call | **on** (`charges:refund`) |

- Every money endpoint **requires** an `Idempotency-Key` header, stored and replayed, and passes
  it through to Stripe. Without this a retried call double-charges.
- Hard per-key ceilings: max amount per call and per rolling 24h, refused above.
- No endpoint ever takes a raw card number. Stripe only.

**Why off-session is off by default**: charging a card with nobody present is the highest
chargeback-risk operation in the system and depends on having captured a mandate at checkout.
It is one config flag away once you want it — I just won't make it the default.

## 6. Price floors

Caleb will be able to set prices via API. The Feb 5 doc claims a server-side `floorPrice` guard;
**it was never implemented** (no `floor_price` column, no validation in `src/`). The grossed-up DB
prices were the only protection and they have already been overwritten once. Add
`products.floor_price_cents` and reject any write below it — UI and API alike. This is the natural
moment: it is the same validator.

## 7. PR breakdown

| PR | Scope | Depends on |
|---|---|---|
| **PR0** | Webhook events + `invoice.payment_succeeded` + digest overdue catch-up + CT date arithmetic | — |
| **PR1** | `api_keys` + `api_key_audit` schema; `src/lib/server/apikeys.ts` (mint/verify/scope-check/revoke/subset rule) + full vitest coverage. No endpoints yet. | PR0 |
| **PR2** | `requireScope()` guard + `/api/v1` router skeleton + per-key rate limit + audit middleware + `GET /api/v1/whoami` | PR1 |
| **PR3** | Read endpoints: products, orders, subscriptions, reservations, slots, drops, settings | PR2 |
| **PR4** | Write endpoints: products (with floor guard), settings, slots, drops | PR3 |
| **PR5** | Subscriptions + deliveries: fulfil, reschedule, pause/**skip a week**, cancel | PR3 |
| **PR6** | Money: invoice/payment-link create, refund, idempotency store, ceilings. `/security-scan` + `/code-review` mandatory. | PR2 |
| **PR7** | Key management endpoints + delegation (child keys), revoke cascade | PR2 |
| **PR8** | Docs: `API.md`, curl examples, Caleb's first key issued out-of-band | all |
| **PR9** *(later)* | Website content writes | PR4 |

Also fixes en route: IDOR on `/api/subscriptions` (email alone reveals `shipping_address` and
authorizes cancel) — must not be reproduced in v1.

## 8. Validation

```bash
PATH="/opt/homebrew/opt/node@20/bin:$PATH" npm run test
npm run check && npm run lint && npm run build
# per PR: /code-review with explicit file paths; /security-scan on PR6
```

Live verification per PR against oddfellowcoffee.com, plus: a key with a missing scope gets 403,
a revoked key gets 401, a child key cannot exceed its parent, a replayed Idempotency-Key does not
double-charge, and the audit table has a row for every mutation. **Probe every guard both ways.**

## 9. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| A leaked key can drain the business | Medium | Scopes, ceilings, audit, revocation without rebuild, expiry |
| Double charge on retry | High without care | Mandatory idempotency keys, stored + replayed |
| Two services drift (products editable in both) | High | API in `web` only; `admin` Express UI continues to write the same tables — do **not** fork the validator, extract it to `src/lib/server/` |
| `admin` Express service bypasses the new floor guard | High | Floor check must live in the DB layer or be duplicated deliberately with a test proving both paths |
| Untestable surface | Medium | All logic in `src/lib/server/*.ts`; route files stay thin |
| Deploy pipeline refuses this project (`rc=3`, needs multi-service support) | Certain | Ships today by rsync + `docker compose up -d --build web`; both services share a DB so schema changes need **both** restarted |

## 10. Open decisions (need sign-off)

1. **Scoped keys vs one god key** — recommend scoped, for delegation + revocation.
2. **Off-session card charging** — recommend off by default, invoices/links instead.
3. **Audit log** — recommend mandatory on every mutation.
4. **Price floors** — recommend adding and enforcing now.
5. **Rate limits / ceilings** — recommend per-key cap and a 24h money ceiling; need a number.
6. **Identity** — build on `admin_users` (bcrypt, real users) and retire the shared
   `ADMIN_USERNAME`/`ADMIN_PASSWORD` from the SvelteKit side, or leave that alone for now?
