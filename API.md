# Odd Fellow Coffee — Operator API

Version 1 · base URL `https://oddfellowcoffee.com/api/v1`

This API does everything the admin editor does: read and write the catalog, run
deliveries, charge and refund, and hand scoped access on to someone else. It is
built so the owner can delegate a slice of it without sharing their own key.

Everything below has been verified against the live service. Where a limit or a
rough edge exists, it is written down here rather than left to be discovered.

---

## Authentication

Every request carries a key as a bearer token:

```bash
curl https://oddfellowcoffee.com/api/v1/whoami \
  -H "Authorization: Bearer ofc_live_<prefix>_<secret>"
```

A key looks like `ofc_live_<prefix>_<secret>`. The prefix is a public lookup
handle and appears in the audit log; the secret half is stored only as a SHA-256
hash and **cannot be recovered**. If a key is lost, revoke it and mint another.

Start with `whoami`. It needs a valid key but **no scope at all**, so it answers
exactly one question — is this key working, and what may it do — without being
able to read or change anything:

```bash
curl https://oddfellowcoffee.com/api/v1/whoami -H "Authorization: Bearer $OFC_KEY"
```

```json
{
	"ok": true,
	"data": {
		"id": 3,
		"name": "Caleb — read only",
		"prefix": "2b852aec7ee3",
		"scopes": ["orders:read", "products:read", "reservations:read", "subs:read"],
		"parent_key_id": null,
		"status": "active",
		"expires_at": null,
		"last_used_at": "2026-12-16T14:31:02.418Z",
		"created_at": "2026-12-16T09:00:00.000Z"
	},
	"error": null
}
```

---

## The response envelope

Every response, success or failure, has the same three top-level fields, plus an
`x-request-id` header you can quote when asking what happened.

```json
{ "ok": true,  "data": { }, "error": null }
{ "ok": false, "data": null, "error": { "code": "insufficient_scope", "message": "…" } }
```

Responses are `cache-control: no-store` and `vary: Authorization`, because every
one of them is specific to the key that asked. A 401 also carries
`www-authenticate: Bearer realm="odd-fellow-api"`.

### Error codes

| HTTP | `code`                    | What it means                                                                                                                                                                              |
| ---- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 400  | `invalid_request`         | The body or a header is wrong. The message names the field.                                                                                                                                |
| 400  | `invalid_body`            | The body is not a JSON object.                                                                                                                                                             |
| 400  | `invalid_id`              | The id in the path is not a positive integer. Only on writes — `PATCH /<resource>/<id>`, `DELETE /keys/<id>` and the subscription actions. A bad id on a **read** answers 404 `not_found`. |
| 401  | `missing_credentials`     | No `Authorization` header.                                                                                                                                                                 |
| 401  | `invalid_key`             | The token is malformed, or the secret is wrong. A wrong secret and an unknown prefix answer identically on purpose.                                                                        |
| 401  | `revoked_key`             | The key was revoked, directly or by an ancestor's cascade.                                                                                                                                 |
| 401  | `expired_key`             | The key is past `expires_at`.                                                                                                                                                              |
| 402  | `card_declined`           | The card said no. **Not** an outage — retrying unchanged will fail again.                                                                                                                  |
| 403  | `insufficient_scope`      | The key is known and may not do this. The message names the scope needed.                                                                                                                  |
| 404  | `not_found`               | No such record — or one you may not see.                                                                                                                                                   |
| 404  | `unknown_resource`        | No such resource. Only returned to an authenticated caller.                                                                                                                                |
| 404  | `unknown_action`          | No such action on that resource.                                                                                                                                                           |
| 405  | `method_not_allowed`      | That resource does not support this verb.                                                                                                                                                  |
| 409  | `conflict`                | The record is in the wrong state: already cancelled, already fulfilled today, already skipped this cycle, or changed while the request was in flight.                                      |
| 422  | `unprocessable_entity`    | The request is well-formed but the rules refuse it: a price below its floor, a scope exceeding the parent, an amount over a ceiling.                                                       |
| 429  | `rate_limited`            | Too many requests. See **Rate limits**.                                                                                                                                                    |
| 500  | `internal_error`          | Our fault. The detail is in the server log against your `x-request-id`; it is never in the response.                                                                                       |
| 502  | `billing_unavailable`     | Stripe did not complete the request. **Check Stripe before retrying** — we cannot always tell a refusal from a lost reply.                                                                 |
| 500  | `guard_missing`           | A backstop: a handler returned something that bypassed this envelope. You should never see it; if you do, report it with the request id.                                                   |
| 503  | `temporarily_unavailable` | A transient database lock. Comes with `retry-after`. Retry.                                                                                                                                |

An error message never contains a SQL fragment, a stack trace, or text from
Stripe. Those go to the log with your request id.

---

## Scopes

Twenty scopes, frozen. There are no wildcards and no prefix matching:
`products` does not imply `products:write`, and `charges:create` does **not**
imply `charges:offsession`.

| Scope                | Unlocks                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| `products:read`      | `GET /products`                                                                                        |
| `products:write`     | `POST /products`, `PATCH /products/<id>`                                                               |
| `orders:read`        | `GET /orders`                                                                                          |
| `orders:write`       | _(reserved — no endpoint yet)_                                                                         |
| `subs:read`          | `GET /subscriptions`                                                                                   |
| `subs:write`         | `POST /subscriptions/<id>/skip`, `…/cancel`                                                            |
| `deliveries:write`   | `POST /subscriptions/<id>/fulfil`, `…/reschedule`                                                      |
| `reservations:read`  | `GET /reservations`                                                                                    |
| `reservations:write` | _(reserved — no endpoint yet)_                                                                         |
| `slots:read`         | `GET /slots`                                                                                           |
| `slots:write`        | `POST /slots`, `PATCH /slots/<id>`                                                                     |
| `drops:read`         | `GET /drops`                                                                                           |
| `drops:write`        | `POST /drops`, `PATCH /drops/<id>`                                                                     |
| `settings:read`      | `GET /settings`                                                                                        |
| `settings:write`     | `PATCH /settings`                                                                                      |
| `charges:create`     | `POST /charges/invoice`                                                                                |
| `charges:refund`     | `POST /charges/refund`                                                                                 |
| `charges:offsession` | `POST /charges/offsession` — charging a stored card with nobody present. **Never granted by default.** |
| `keys:read`          | `GET /keys`                                                                                            |
| `keys:create`        | `POST /keys`, `DELETE /keys/<id>`                                                                      |

**Why `skip` and `cancel` cost `subs:write` while `fulfil` and `reschedule` cost
`deliveries:write`:** the first two reach into Stripe and change what the
customer is charged. The split exists so a delivery operator can record and move
deliveries with no power over anyone's billing.

`DELETE /keys/<id>` costs `keys:create` rather than a scope of its own — there is
no `keys:revoke` in the frozen list, and the power to mint a delegate is the
natural home for the power to take it back.

---

## Rate limits

| Bucket   | Limit        | Applies to                                                     |
| -------- | ------------ | -------------------------------------------------------------- |
| Ordinary | 120 / minute | everything else                                                |
| Money    | 10 / minute  | `POST /charges/*`, `POST /subscriptions/<id>/skip`, `…/cancel` |

**The two buckets are keyed differently, and it matters:**

- The **ordinary** bucket is keyed on the key's own id, so each key has its own
  120/min.
- The **money** bucket is keyed on the **root ancestor** of the delegation tree,
  so a key and every key delegated from it **share one 10/min budget**.

That is deliberate. Keyed per key, a holder of `keys:create` plus `charges:create`
could mint N children — each a legitimate strict subset of itself — and collect N
times the charge allowance, defeating the one limit protecting card-not-present
charges.

The practical consequence, which you should size for: if a delegate spends the
money budget, **the owner's own charges and cancels are rate-limited too**, until
the window rolls.

⚠️ **The limiter runs before the scope check.** An over-budget request to an
endpoint your key is not allowed to use returns **429, not 403**. If you are
probing what a key can do, stay inside the budget or you will mistake a rate
limit for a permission.

---

## Reading

All seven readable resources behave the same way.

| Resource                                                                      | Scope         |
| ----------------------------------------------------------------------------- | ------------- |
| `products` `orders` `subscriptions` `reservations` `slots` `drops` `settings` | `<name>:read` |

```bash
curl "https://oddfellowcoffee.com/api/v1/products?limit=25" \
  -H "Authorization: Bearer $OFC_KEY"
```

```json
{
	"ok": true,
	"data": {
		"resource": "products",
		"items": [{ "id": 12, "name": "Coffee", "price_cents": 1399 }],
		"limit": 25,
		"max_limit": 100,
		"next_cursor": "12"
	},
	"error": null
}
```

**Pagination is keyset, not offset.** Pass the `next_cursor` you were given back
as `?after=`, and keep going until `next_cursor` is `null`:

```bash
curl "https://oddfellowcoffee.com/api/v1/orders?limit=100&after=47" \
  -H "Authorization: Bearer $OFC_KEY"
```

`limit` defaults to 50 and is clamped to 100. An unparseable `limit` falls back to
the default rather than failing the read.

One record by id:

```bash
curl https://oddfellowcoffee.com/api/v1/subscriptions/8 \
  -H "Authorization: Bearer $OFC_KEY"
```

Two deliberate omissions you should know about:

- **Columns are allow-listed per resource.** Reads never return a key hash or a
  Stripe secret. `reservations` in particular omits `stripe_session_id`: that value
  authorises releasing and confirming the reservation, so it is a credential, not
  an identifier, and handing it to anything with a read scope would hand over the
  ability to act on that booking.
- **`settings` is filtered by key.** Only the operational settings are readable;
  anything unrecognised is invisible by default, so a credential stored there
  later is not exposed by this endpoint. A withheld key answers **404**, not 403 —
  confirming that something exists under a name is itself information.

---

## Writing the catalog

| Endpoint                                                       | Scope            | Notes                                           |
| -------------------------------------------------------------- | ---------------- | ----------------------------------------------- |
| `POST /products` `POST /slots` `POST /drops`                   | `<name>:write`   | create                                          |
| `PATCH /products/<id>` `PATCH /slots/<id>` `PATCH /drops/<id>` | `<name>:write`   | partial update; omitted fields keep their value |
| `PATCH /settings`                                              | `settings:write` | whole-resource patch, all-or-nothing            |

```bash
curl -X PATCH https://oddfellowcoffee.com/api/v1/products/12 \
  -H "Authorization: Bearer $OFC_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"description":"Locally roasted, ground to order."}'
```

**`orders`, `subscriptions` and `reservations` are read-only.** They have no
writer at all, so `POST` or `PATCH` on them answers **404 `unknown_resource`** —
not 405, and not 403, because with no writer there is no scope to check. Orders
arrive from checkout, reservations from the booking flow, and subscriptions are
changed through the delivery actions below.

**405 `method_not_allowed`** is narrower than it looks. It happens in exactly
three places:

| Request                                         | Why                                              |
| ----------------------------------------------- | ------------------------------------------------ |
| `POST /settings`                                | settings are patched, never created              |
| `PATCH /products` `PATCH /slots` `PATCH /drops` | patch an individual record at `/<resource>/<id>` |
| `PATCH /settings/<key>`                         | settings are patched as a whole resource         |

For those three your key must already hold the write scope: scope is checked
first, so a read-only key gets **403** rather than 405.

### Rules that refuse ordinary-looking writes

- **Drinks are not writable through this API.** `POST /products` refuses
  `category: "drinks"` (422), and `PATCH /products/<id>` refuses moving a product
  into _or_ out of `drinks` (422). Drinks are wired to the reservation flow, so the
  API is not a back door around that setup.
- **`POST /drops` requires a non-empty `items` array** (400), and every product in
  it must exist and must not be a drink.
- **`PATCH /drops/<id>` never touches `items`.** Despite "omitted fields keep their
  value", sending `items` on a patch changes nothing — drop contents are set at
  creation. Create a new drop rather than expecting a patch to re-stock one.

### Price floors

Three places carry a price, and the floor is enforced on all three:

1. `products.price_cents`
2. `drop_items.price_cents_override` — a second price for the same product, which
   checkout honours
3. the per-size prices **inside** the `variants` JSON — where the live coffee
   actually keeps its 8oz and 16oz prices

A write below the floor is `422`. A floor may be **raised** through the API but
never lowered or removed, because otherwise the guard defends nothing: lower the
floor, then lower the price. Per-variant floors (`variant_floors_json`) are
owner-only and `422` if you try to write them.

### Settings are all-or-nothing

One unwritable key rejects the whole patch rather than applying the acceptable
half — a partially applied settings change is the hardest kind to reason about
afterwards. The three spending ceilings (`max_charge_cents`, `max_24h_cents`,
`max_24h_refund_cents`) are **readable but never writable**: a key that could
raise its own limit would not be limited by one.

---

## Deliveries

```
POST /api/v1/subscriptions/<id>/fulfil      deliveries:write
POST /api/v1/subscriptions/<id>/reschedule  deliveries:write
POST /api/v1/subscriptions/<id>/skip        subs:write   (money bucket)
POST /api/v1/subscriptions/<id>/cancel      subs:write   (money bucket)
```

All dates are **calendar dates in America/Chicago**, never UTC. A delivery handed
over at 7pm in Tonkawa happened that day, not the next.

### fulfil

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/subscriptions/8/fulfil \
  -H "Authorization: Bearer $OFC_KEY"
```

Records today and schedules the next delivery from the subscription's frequency.
To record a delivery **after the fact**, pass the day it actually happened:

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/subscriptions/8/fulfil \
  -H "Authorization: Bearer $OFC_KEY" -H 'Content-Type: application/json' \
  -d '{"delivered_on":"2026-12-15"}'
```

The next delivery is then computed from the day it was **delivered**, not the day
you typed it — otherwise a late entry quietly pushes the customer's whole
schedule forward. A `delivered_on` in the future is `422`. Recording the same day
twice is `409`: that is a double-click, not two deliveries, and the second one
would email the customer again.

If the backfill lands the next delivery in the past, it rolls forward **on the
cadence**, so a twice-weekly subscriber keeps their Mondays and Fridays rather
than moving to whatever day you caught up on.

### skip — one cycle, not one delivery

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/subscriptions/8/skip \
  -H "Authorization: Bearer $OFC_KEY"
```

Voids the next invoice in Stripe (`pause_collection`, behaviour `void`, so the
skipped cycle is never collected later) and advances the delivery date by one
**billing** cycle.

⚠️ For `twice_weekly` that is a **week**, covering both of that week's
deliveries — Stripe bills it weekly at double quantity, so skipping one delivery
would leave a delivery inside a cycle the customer was not charged for.

A second skip in the same billing cycle is `409`. A subscription with no Stripe
subscription id, or whose billing period has already ended, is `422`.

### reschedule

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/subscriptions/8/reschedule \
  -H "Authorization: Bearer $OFC_KEY" -H 'Content-Type: application/json' \
  -d '{"next_delivery_date":"2026-12-24"}'
```

Billing is untouched — this is a logistics change. Today is fine; a past date is
`422`, because it makes the subscription permanently overdue in the daily digest.

### cancel

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/subscriptions/8/cancel \
  -H "Authorization: Bearer $OFC_KEY" -H 'Content-Type: application/json' \
  -d '{"reason":"customer is moving away"}'
```

A `reason` is **required** and is stored. The default is **cancel at period end**,
because the customer has already paid for the cycle they are in and cancelling
mid-cycle takes away coffee they bought.

For fraud, or when a customer asks outright, `{"immediate": true}` cancels now and
clears the delivery date so the subscription stops appearing in the digest.

Three refusals to expect:

- `reason` longer than 500 characters → **400**. It is a reason, not a notes field.
- A subscription **already set to cancel at period end** → **409**, even though it
  is still active.
- A subscription with **no Stripe subscription id** → **422** unless you pass
  `immediate`; there is no Stripe billing to stop at period end, so a local-only
  cancellation has to be explicit.

---

## Charges

```
POST /api/v1/charges/invoice     charges:create      (money bucket)
POST /api/v1/charges/offsession  charges:offsession  (money bucket)
POST /api/v1/charges/refund      charges:refund      (money bucket)
```

### No card details, ever

This API accepts a Stripe customer and a payment-method **token**. It refuses raw
card data at any depth in the body — `card`, `number`, `cvc`, `exp_month` and the
rest — and it also refuses a **card number hidden in free text**, such as a PAN
pasted into `description`. Both are `422`.

### Spending ceilings

| Setting                | Default   | Applies to                          |
| ---------------------- | --------- | ----------------------------------- |
| `max_charge_cents`     | $200.00   | one charge                          |
| `max_24h_cents`        | $500.00   | all charges in any rolling 24 hours |
| `max_24h_refund_cents` | $1,000.00 | all refunds in any rolling 24 hours |

The 24-hour totals count **every key**, not each key separately — the ceiling
protects the business, so two delegated keys do not each get their own $500. A
refund never buys back room under the charge ceiling. All three are owner-only;
changing one is done in the admin or the database.

The amount is **reserved before Stripe is called**, in the same transaction that
reads the ceiling, so concurrent requests cannot each slip under the limit.

### invoice

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/charges/invoice \
  -H "Authorization: Bearer $OFC_KEY" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"customer":"cus_XXXX","amount_cents":2599,"description":"One 16oz bag"}'
```

Creates and finalises a Stripe invoice due in 7 days and returns the hosted
payment page. The customer pays when they choose; no card is stored or charged by
us.

### refund

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/charges/refund \
  -H "Authorization: Bearer $OFC_KEY" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"payment_intent":"pi_XXXX","amount_cents":2599,"reason":"spilled in transit"}'
```

Omit `amount_cents` to refund in full. **Pass it when you can:** a full refund
cannot be reserved exactly until Stripe answers, so a burst of simultaneous full
refunds can overshoot the refund ceiling by the amount in flight.

Refunds are not bound by the charge ceilings — a refund returns money, and a
limit meant to protect the customer should not trap theirs.

### offsession

Charging a saved card with nobody present. Behind its own scope, never granted by
default: it is the highest chargeback-risk operation here, and it depends on a
mandate the customer agreed to at checkout. If that mandate does not cover the
charge, the customer's recourse is a dispute.

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/charges/offsession \
  -H "Authorization: Bearer $OFC_KEY" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"customer":"cus_XXXX","payment_method":"pm_XXXX","amount_cents":2599}'
```

`customer`, `payment_method` and `amount_cents` are all required — `422` if any is
missing. `payment_method` must be a Stripe token; raw card details are refused, as
everywhere else. The same ceilings apply as to an invoice.

### ⚠️ Known limitation: unpaid invoices hold the ceiling

An invoice counts against the 24-hour ceiling from the moment it is created, and
is not yet reconciled against whether it was paid. A run of invoices nobody pays
can therefore block legitimate charges for up to 24 hours.

This is deliberate. Excluding unpaid invoices would reopen the bypass from
another direction — a key could issue unlimited invoices, each a real payment
demand to a real customer, without ever touching the ceiling. It fails _closed_.
The fix is reconciling from Stripe's `invoice.paid` webhook, which is not built
yet.

---

## Idempotency

**Required** on `POST /charges/*` and on `POST /keys`. Send a unique value per
operation:

```
Idempotency-Key: 9f1c2e4a-7b3d-4f2a-9c8e-1d6b5a4c3e2f
```

Three rules:

1. **Same key, same body → the original response, verbatim.** Not a new charge and
   not an error. A retry after a timeout is indistinguishable from the first
   success, which is the point: without this, the only safe behaviour available to
   you would be to never retry a charge.
2. **Same key, different body → `422`.** Answering with the old response would
   tell you the new amount was charged; charging the new amount would contradict
   the key you sent.
3. **A request still in flight → `409`.** Retry shortly.

A key is honoured for **7 days**, after which it is swept and the value becomes
reusable. The sweep runs on the daily digest.

Two more rules worth knowing:

4. **The same key on a different endpoint is `422`** — reusing
   `Idempotency-Key: nightly` for both an invoice and a refund is refused by name,
   because it is a client bug worth being told about precisely.
5. **Keys are scoped per API key.** Two different keys may use the same value
   without colliding.

The value is capped at 255 characters (`400` beyond that).

The same value is passed through to Stripe, so even a crash between our record and
theirs cannot produce a second charge. For an invoice it is passed as three derived
keys — `<your-key>:invoice`, `:item` and `:finalize` — because creating, itemising
and finalising are three Stripe calls. The guarantee holds per call; just do not
expect to find your exact value in the Stripe dashboard.

One exception worth knowing: a replayed `POST /keys` returns the key's identity
but `api_key: null`, and it answers **200 where the original answered 201**. So do
not branch on `201 === created` for a retry. The secret was shown in the original
response only — storing it for replay would mean keeping a live credential in the
database in cleartext for a week.

---

## Keys and delegation

```
GET    /api/v1/keys       keys:read
POST   /api/v1/keys       keys:create
DELETE /api/v1/keys/<id>  keys:create
```

### Minting a delegate

```bash
curl -X POST https://oddfellowcoffee.com/api/v1/keys \
  -H "Authorization: Bearer $OFC_KEY" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{
        "name": "the muse — catalog only",
        "scopes": ["products:read", "products:write"],
        "expires_at": "2027-03-01T00:00:00.000Z"
      }'
```

```json
{
	"ok": true,
	"data": {
		"resource": "keys",
		"key": { "id": 14, "prefix": "2b852aec7ee3", "scopes": ["products:read", "products:write"] },
		"api_key": "ofc_live_2b852aec7ee3_…",
		"api_key_notice": "This is the only time this value is shown. …"
	},
	"error": null
}
```

**`api_key` is shown exactly once.** It is not stored anywhere and cannot be
recovered. If it is lost, revoke the key and mint another.

The rules, all enforced at mint time:

- **Strict subset.** A child can only hold scopes its parent holds. Asking for
  more is `422`, and the message names the excess scope. No chain of sub-keys can
  escalate.
- **Expiry is clamped to the parent.** A 30-day key cannot mint a permanent child
  and launder a temporary grant into a standing one. An `expires_at` in the past
  is `422` — a key that is already dead is not a useful thing to be handed.
- **Parent and attribution come from the calling key**, never from the body.
  Sending `parent_key_id` yourself is `422` rather than being ignored, because
  ignoring it would leave you believing you had minted something you had not.
- **Depth is capped.** The deepest key a chain can reach is 63 links below the
  root — 64 keys in total, counting the root.

### What a key can see and revoke

A caller sees **itself and its descendants** — never its parent, never a sibling.
Listing is paginated like any other read:

```bash
curl "https://oddfellowcoffee.com/api/v1/keys?limit=50" -H "Authorization: Bearer $OFC_KEY"
```

Revocation follows the same rule and **cascades to the whole subtree**: taking
back a key takes back everything minted from it, or a revoked operator keeps
access through a sub-key.

```bash
curl -X DELETE https://oddfellowcoffee.com/api/v1/keys/14 -H "Authorization: Bearer $OFC_KEY"
```

A key outside your subtree answers **404, not 403**. A 403 would confirm the id
exists, and key ids are small sequential integers. Revoking something already
revoked reports `revoked: 0` rather than failing, so a retry is safe.

### ⚠️ Nothing caps how many keys a delegate may mint

`keys:create` sits on the ordinary 120/minute bucket, so a delegate can mint keys
faster than an owner can read them. Pagination keeps the list manageable; the row
count is still unbounded. Grant `keys:create` to someone you would trust with
that.

---

## The audit log

Every catalog, delivery and key mutation writes a row to `api_key_audit` in the
**same transaction** as the change, so a change that cannot be attributed is
rolled back rather than kept. A row records the key id, method, path, scope used,
target table and id, your request id, the status code, and before/after snapshots.

⚠️ **The money path is the one exception, deliberately.** A charge reserves its
amount in `api_charges` _before_ Stripe is called and _without_ an audit row,
because the reservation has to survive an audit failure — otherwise a failed audit
would roll back a charge Stripe had already taken, and the ceiling would forget
about money that really moved. The audit row is written when the charge settles.
If that write fails, the server logs `CHARGE SETTLED AT PROVIDER BUT NOT RECORDED`
with your request id, the Stripe id and the amount, and the reservation still
stands and still counts against the ceiling. So on the money path the guarantee is
inverted on purpose: the record of the money is never lost, but its attribution
can be — and when it is, it is loud in the log rather than silent.

Refused writes are audited too — "who tried to put the 16oz bag below its floor"
is exactly what the table exists to answer. Successful **reads** are not audited:
at 120/min per key that would contend for the write lock with the storefront.

Minted key secrets never appear in it. Only the public prefix does.

⚠️ **Rows are deleted after 180 days**, swept on the daily digest. If you need an
audit trail for a tax quarter or a dispute older than that, export it before it
ages out.

---

## Minting the first key

The first key has no parent, so it cannot be created through this API. It is
minted directly in the database on the server:

```bash
# On KVM1, in /opt/odd-fellow-coffee
PREFIX=$(openssl rand -hex 6)
SECRET=$(openssl rand -hex 32)
HASH=$(printf '%s' "$SECRET" | openssl dgst -sha256 -hex | awk '{print $NF}')

sqlite3 data/odd-fellow.db "INSERT INTO api_keys
  (prefix, key_hash, name, scopes, status, created_at)
  VALUES ('$PREFIX', '$HASH', 'Caleb — read only',
          '[\"products:read\",\"orders:read\",\"subs:read\",\"reservations:read\"]',
          'active', '$(date -u +%Y-%m-%dT%H:%M:%S.000Z)');"

# The token to hand over — write it down once, then clear your scrollback.
echo "ofc_live_${PREFIX}_${SECRET}"
```

Verify it before handing it over:

```bash
curl https://oddfellowcoffee.com/api/v1/whoami -H "Authorization: Bearer ofc_live_${PREFIX}_${SECRET}"
```

**Start read-only.** `products:read`, `orders:read`, `subs:read` and
`reservations:read` let someone see everything and change nothing, which is enough
to build against. Widen it afterwards, one scope at a time, once you have seen
what they actually do with it — and never grant `charges:offsession` without a
specific reason.

To revoke by hand:

```bash
sqlite3 data/odd-fellow.db "UPDATE api_keys SET status='revoked',
  revoked_at='$(date -u +%Y-%m-%dT%H:%M:%S.000Z)' WHERE prefix='<prefix>';"
```

That takes effect on the next request, and the cascade takes every key minted
from it with it.
