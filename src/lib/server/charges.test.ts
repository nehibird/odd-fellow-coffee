import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applySchema, setSettingOn, MAX_CHARGE_CENTS_DEFAULT, MAX_24H_CENTS_DEFAULT } from './db';
import { mintKey } from './apikeys';
import {
	assertNoCardData,
	assertWithinCeilings,
	recentChargeTotalCents,
	recentRefundTotalCents,
	assertWithinRefundCeiling,
	createInvoiceCharge,
	createOffSessionCharge,
	refundCharge,
	getChargeAction,
	CHARGE_ACTIONS,
	ChargeError,
	type ChargeClient
} from './charges';
import type { WriteMeta } from './catalog';

let dir: string;
let db: Database.Database;
let meta: WriteMeta;
let keyId: number;

const NOW = new Date('2026-12-16T12:00:00.000Z');

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-charges-'));
	db = new Database(join(dir, 'test.db'));
	db.pragma('journal_mode = WAL');
	applySchema(db);
	db.prepare('DELETE FROM api_charges').run();
	db.prepare('DELETE FROM api_key_audit').run();
	keyId = mintKey(db, {
		name: 'charges test key',
		scopes: ['charges:create', 'charges:refund', 'charges:offsession']
	}).id;
	meta = {
		keyId,
		requestId: 'req-charges',
		path: '/api/v1/charges/invoice',
		method: 'POST',
		scopeUsed: 'charges:create',
		table: 'api_charges'
	};
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

function fakeClient(): ChargeClient & { calls: Array<Record<string, unknown>> } {
	const calls: Array<Record<string, unknown>> = [];
	return {
		calls,
		async createInvoice(params) {
			calls.push({ op: 'createInvoice', ...params });
			return { id: 'in_TEST', status: 'open', hostedUrl: 'https://pay.example/in_TEST' };
		},
		async createOffSessionPayment(params) {
			calls.push({ op: 'createOffSessionPayment', ...params });
			return { id: 'pi_TEST', status: 'succeeded' };
		},
		async refund(params) {
			calls.push({ op: 'refund', ...params });
			return { id: 're_TEST', status: 'succeeded', amountCents: 500 };
		}
	};
}

function ctx(client: ChargeClient, key = 'idem-1') {
	return { now: NOW, client, idempotencyKey: key };
}

function chargeRows() {
	return db.prepare('SELECT * FROM api_charges ORDER BY id').all() as Array<
		Record<string, unknown>
	>;
}

function auditRows() {
	return db.prepare('SELECT * FROM api_key_audit ORDER BY id').all() as Array<
		Record<string, unknown>
	>;
}

/** Seeds a prior charge in the format production writes. */
function seedCharge(kind: string, amountCents: number, ageHours: number) {
	const at = new Date(NOW.getTime() - ageHours * 3_600_000)
		.toISOString()
		.slice(0, 19)
		.replace('T', ' ');
	db.prepare(
		`INSERT INTO api_charges (api_key_id, kind, amount_cents, currency, stripe_id, stripe_status, created_at)
		 VALUES (?,?,?,'usd','seed','succeeded',?)`
	).run(keyId, kind, amountCents, at);
}

describe('assertNoCardData', () => {
	it('refuses a raw card number at the top level', () => {
		expect(() => assertNoCardData({ card_number: '4242424242424242' })).toThrow(ChargeError);
		expect(() => assertNoCardData({ number: '4242424242424242' })).toThrow(ChargeError);
		expect(() => assertNoCardData({ cvc: '123' })).toThrow(ChargeError);
		expect(() => assertNoCardData({ exp_month: 12 })).toThrow(ChargeError);
		expect(() => assertNoCardData({ exp_year: 2030 })).toThrow(ChargeError);
	});

	it('refuses card data NESTED inside the body', () => {
		// The case a top-level-only check misses, and the one a client library would
		// actually produce.
		expect(() => assertNoCardData({ payment_method: { card: { number: '4242' } } })).toThrow(
			ChargeError
		);
		expect(() => assertNoCardData({ meta: { deep: { cvc: '999' } } })).toThrow(ChargeError);
	});

	it('refuses card data inside an array', () => {
		expect(() => assertNoCardData({ items: [{ cvc: '999' }] })).toThrow(ChargeError);
	});

	it('is case-insensitive about the field name', () => {
		expect(() => assertNoCardData({ CVC: '123' })).toThrow(ChargeError);
		expect(() => assertNoCardData({ Card_Number: '4242' })).toThrow(ChargeError);
	});

	it('allows an ordinary charge body', () => {
		expect(() =>
			assertNoCardData({ customer: 'cus_1', amount_cents: 500, description: 'A bag of coffee' })
		).not.toThrow();
	});

	it('allows a Stripe payment_method ID, which is not card data', () => {
		expect(() => assertNoCardData({ payment_method: 'pm_123' })).not.toThrow();
	});
});

describe('assertWithinCeilings', () => {
	it('refuses a zero, negative or fractional amount', () => {
		for (const bad of [0, -1, 12.5]) {
			expect(() => assertWithinCeilings(db, bad, NOW)).toThrow(ChargeError);
		}
	});

	it('allows an amount exactly at the single-charge ceiling', () => {
		expect(() => assertWithinCeilings(db, MAX_CHARGE_CENTS_DEFAULT, NOW)).not.toThrow();
	});

	it('refuses a single charge one cent over the ceiling', () => {
		expect(() => assertWithinCeilings(db, MAX_CHARGE_CENTS_DEFAULT + 1, NOW)).toThrow(ChargeError);
	});

	it('counts the charge being made against the rolling 24-hour ceiling', () => {
		seedCharge('invoice', MAX_24H_CENTS_DEFAULT - 1000, 2);
		expect(() => assertWithinCeilings(db, 1000, NOW)).not.toThrow();
		expect(() => assertWithinCeilings(db, 1001, NOW)).toThrow(ChargeError);
	});

	it('ignores charges older than the window', () => {
		seedCharge('invoice', MAX_24H_CENTS_DEFAULT, 25);
		expect(() => assertWithinCeilings(db, 1000, NOW)).not.toThrow();
	});

	it('does NOT let a refund buy back room under the charge ceiling', () => {
		// A refund moves money the other way. Netting it off would let a compromised
		// key charge, refund, and charge again without limit.
		seedCharge('invoice', MAX_24H_CENTS_DEFAULT - 500, 1);
		seedCharge('refund', 40000, 1);
		expect(() => assertWithinCeilings(db, 1000, NOW)).toThrow(ChargeError);
	});

	it('counts charges made by EVERY key, not just this one', () => {
		// The ceiling protects the business, not a key. Two delegated keys must not
		// each get their own $500.
		const other = mintKey(db, { name: 'other', scopes: ['charges:create'] }).id;
		db.prepare(
			`INSERT INTO api_charges (api_key_id, kind, amount_cents, currency, stripe_status, created_at)
			 VALUES (?,'invoice',?,'usd','succeeded',?)`
		).run(other, MAX_24H_CENTS_DEFAULT, NOW.toISOString().slice(0, 19).replace('T', ' '));
		expect(() => assertWithinCeilings(db, 100, NOW)).toThrow(ChargeError);
	});

	it('honours ceilings an operator has lowered', () => {
		setSettingOn(db, 'max_charge_cents', '5000');
		expect(() => assertWithinCeilings(db, 5001, NOW)).toThrow(ChargeError);
		expect(() => assertWithinCeilings(db, 5000, NOW)).not.toThrow();
	});

	it('falls back to the locked default when the setting is missing or corrupt', () => {
		// The dangerous direction is treating an unreadable ceiling as "no ceiling".
		setSettingOn(db, 'max_charge_cents', 'twenty thousand');
		expect(() => assertWithinCeilings(db, MAX_CHARGE_CENTS_DEFAULT + 1, NOW)).toThrow(ChargeError);
		db.prepare('DELETE FROM site_settings WHERE key = ?').run('max_charge_cents');
		expect(() => assertWithinCeilings(db, MAX_CHARGE_CENTS_DEFAULT + 1, NOW)).toThrow(ChargeError);
	});
});

describe('recentChargeTotalCents', () => {
	it('sums only charges inside the window', () => {
		seedCharge('invoice', 1000, 1);
		seedCharge('offsession', 2000, 23);
		seedCharge('invoice', 9999, 25);
		seedCharge('refund', 500, 1);
		expect(recentChargeTotalCents(db, NOW)).toBe(3000);
	});

	it('is zero on an empty table', () => {
		expect(recentChargeTotalCents(db, NOW)).toBe(0);
	});
});

describe('createInvoiceCharge', () => {
	const body = () => ({ customer: 'cus_123', amount_cents: 1500, description: 'One 16oz bag' });

	it('creates the invoice and records it', async () => {
		const client = fakeClient();
		const result = await createInvoiceCharge(db, meta, body(), ctx(client));
		expect(result.stripe_id).toBe('in_TEST');
		expect(result.hosted_url).toBe('https://pay.example/in_TEST');

		const rows = chargeRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].kind).toBe('invoice');
		expect(rows[0].amount_cents).toBe(1500);
		expect(rows[0].stripe_id).toBe('in_TEST');
		expect(rows[0].idempotency_key).toBe('idem-1');
	});

	it('passes the Idempotency-Key through to Stripe', async () => {
		// So that a crash between our claim and our record still cannot double charge:
		// Stripe holds the dedup too.
		const client = fakeClient();
		await createInvoiceCharge(db, meta, body(), ctx(client, 'idem-xyz'));
		expect(client.calls[0].idempotencyKey).toBe('idem-xyz');
	});

	it('refuses a body carrying raw card data, without calling Stripe', async () => {
		const client = fakeClient();
		await expect(
			createInvoiceCharge(db, meta, { ...body(), cvc: '123' }, ctx(client))
		).rejects.toMatchObject({ status: 422 });
		expect(client.calls).toHaveLength(0);
	});

	it('refuses an amount over the ceiling, without calling Stripe', async () => {
		const client = fakeClient();
		await expect(
			createInvoiceCharge(db, meta, { ...body(), amount_cents: 999999 }, ctx(client))
		).rejects.toMatchObject({ status: 422 });
		expect(client.calls).toHaveLength(0);
		expect(chargeRows()).toHaveLength(0);
	});

	it('requires a customer', async () => {
		const client = fakeClient();
		await expect(
			createInvoiceCharge(db, meta, { amount_cents: 500 }, ctx(client))
		).rejects.toMatchObject({ status: 422, field: 'customer' });
	});

	it('requires an integer amount', async () => {
		const client = fakeClient();
		await expect(
			createInvoiceCharge(db, meta, { customer: 'cus_1', amount_cents: 'lots' }, ctx(client))
		).rejects.toMatchObject({ status: 422 });
	});

	it('reports a Stripe failure as 502 and frees the reservation', async () => {
		const client = fakeClient();
		client.createInvoice = vi.fn().mockRejectedValue(new Error('stripe exploded'));
		await expect(createInvoiceCharge(db, meta, body(), ctx(client))).rejects.toMatchObject({
			status: 502
		});
		// The attempt is recorded but no longer counts: no money moved.
		expect(chargeRows()[0].stripe_status).toBe('failed');
		expect(recentChargeTotalCents(db, NOW)).toBe(0);
	});

	it('reports a card DECLINE as 402, not as a transient 502', async () => {
		// A decline mapped to 502 billing_unavailable told the caller an outage had
		// occurred and invited retries that can never succeed.
		const client = fakeClient();
		client.createInvoice = vi
			.fn()
			.mockRejectedValue(
				Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError' })
			);
		await expect(createInvoiceCharge(db, meta, body(), ctx(client))).rejects.toMatchObject({
			status: 402
		});
	});

	it('treats a decline_code as a decline even without the Stripe error type', async () => {
		const client = fakeClient();
		client.createInvoice = vi
			.fn()
			.mockRejectedValue(Object.assign(new Error('declined'), { decline_code: 'do_not_honor' }));
		await expect(createInvoiceCharge(db, meta, body(), ctx(client))).rejects.toMatchObject({
			status: 402
		});
	});

	it('never returns the provider error text', async () => {
		const client = fakeClient();
		client.createInvoice = vi
			.fn()
			.mockRejectedValue(new Error('No such customer: cus_SECRET_INTERNAL'));
		await expect(createInvoiceCharge(db, meta, body(), ctx(client))).rejects.toMatchObject({
			message: expect.not.stringContaining('cus_SECRET_INTERNAL')
		});
	});
});

describe('createOffSessionCharge', () => {
	const body = () => ({ customer: 'cus_123', payment_method: 'pm_1', amount_cents: 1500 });

	it('charges off-session and records the kind separately', async () => {
		const client = fakeClient();
		const result = await createOffSessionCharge(db, meta, body(), ctx(client));
		expect(result.stripe_id).toBe('pi_TEST');
		expect(chargeRows()[0].kind).toBe('offsession');
	});

	it('requires a payment method, because there is nobody present to choose one', async () => {
		const client = fakeClient();
		await expect(
			createOffSessionCharge(db, meta, { customer: 'cus_1', amount_cents: 500 }, ctx(client))
		).rejects.toMatchObject({ status: 422, field: 'payment_method' });
		expect(client.calls).toHaveLength(0);
	});

	it('is bound by the same ceilings', async () => {
		const client = fakeClient();
		await expect(
			createOffSessionCharge(db, meta, { ...body(), amount_cents: 999999 }, ctx(client))
		).rejects.toMatchObject({ status: 422 });
	});
});

describe('refundCharge', () => {
	it('refunds and records the refund', async () => {
		const client = fakeClient();
		const result = await refundCharge(
			db,
			{ ...meta, scopeUsed: 'charges:refund' },
			{ payment_intent: 'pi_123', amount_cents: 500, reason: 'spilled' },
			ctx(client)
		);
		expect(result.stripe_id).toBe('re_TEST');
		const rows = chargeRows();
		expect(rows[0].kind).toBe('refund');
		expect(rows[0].amount_cents).toBe(500);
	});

	it('refunds in full when no amount is given', async () => {
		const client = fakeClient();
		await refundCharge(
			db,
			{ ...meta, scopeUsed: 'charges:refund' },
			{ payment_intent: 'pi_123' },
			ctx(client)
		);
		expect(client.calls[0].amountCents).toBeNull();
		// The recorded amount is what STRIPE refunded, not what we guessed.
		expect(chargeRows()[0].amount_cents).toBe(500);
	});

	it('requires a payment_intent', async () => {
		const client = fakeClient();
		await expect(
			refundCharge(db, { ...meta, scopeUsed: 'charges:refund' }, {}, ctx(client))
		).rejects.toMatchObject({ status: 422, field: 'payment_intent' });
	});

	it('is NOT limited by the charge ceiling', async () => {
		// Refunding more than the daily charge cap is legitimate — it returns money.
		seedCharge('invoice', MAX_24H_CENTS_DEFAULT, 1);
		const client = fakeClient();
		await expect(
			refundCharge(
				db,
				{ ...meta, scopeUsed: 'charges:refund' },
				{ payment_intent: 'pi_123' },
				ctx(client)
			)
		).resolves.toBeTruthy();
	});

	it('reports a Stripe failure as 502 and frees the reservation', async () => {
		const client = fakeClient();
		client.refund = vi.fn().mockRejectedValue(new Error('already refunded'));
		await expect(
			refundCharge(
				db,
				{ ...meta, scopeUsed: 'charges:refund' },
				{ payment_intent: 'pi_123' },
				ctx(client)
			)
		).rejects.toMatchObject({ status: 502 });
		expect(chargeRows()[0].stripe_status).toBe('failed');
		expect(recentRefundTotalCents(db, NOW)).toBe(0);
	});
});

describe('the charge action registry', () => {
	it('resolves only the three named actions', () => {
		expect(getChargeAction('invoice')).toBe(CHARGE_ACTIONS.invoice);
		expect(getChargeAction('offsession')).toBe(CHARGE_ACTIONS.offsession);
		expect(getChargeAction('refund')).toBe(CHARGE_ACTIONS.refund);
	});

	it('returns null for anything else, including inherited properties', () => {
		expect(getChargeAction('charge')).toBeNull();
		expect(getChargeAction('constructor')).toBeNull();
		expect(getChargeAction('__proto__')).toBeNull();
		expect(getChargeAction('')).toBeNull();
	});

	it('puts off-session behind its own scope, never charges:create', () => {
		expect(CHARGE_ACTIONS.invoice.scope).toBe('charges:create');
		expect(CHARGE_ACTIONS.refund.scope).toBe('charges:refund');
		expect(CHARGE_ACTIONS.offsession.scope).toBe('charges:offsession');
	});

	it('puts every charge action in the tight money rate bucket', () => {
		for (const action of Object.values(CHARGE_ACTIONS)) {
			expect(action.money).toBe(true);
		}
	});

	it('is frozen', () => {
		expect(Object.isFrozen(CHARGE_ACTIONS)).toBe(true);
		expect(Object.isFrozen(CHARGE_ACTIONS.invoice)).toBe(true);
	});
});

describe('field guards on the money path', () => {
	const client = () => fakeClient();

	it('refuses an over-long description rather than letting Stripe truncate it', async () => {
		await expect(
			createInvoiceCharge(
				db,
				meta,
				{ customer: 'cus_1', amount_cents: 500, description: 'x'.repeat(501) },
				ctx(client())
			)
		).rejects.toMatchObject({ status: 422, field: 'description' });
	});

	it('refuses a non-string description', async () => {
		await expect(
			createInvoiceCharge(
				db,
				meta,
				{ customer: 'cus_1', amount_cents: 500, description: { text: 'hi' } },
				ctx(client())
			)
		).rejects.toMatchObject({ status: 422, field: 'description' });
	});

	it('treats an empty description as absent, not as an error', async () => {
		const c = client();
		await createInvoiceCharge(
			db,
			meta,
			{ customer: 'cus_1', amount_cents: 500, description: '   ' },
			ctx(c)
		);
		expect(c.calls[0].description).toBeNull();
	});

	it('refuses an implausibly long Stripe ID', async () => {
		await expect(
			createInvoiceCharge(
				db,
				meta,
				{ customer: 'cus_' + 'x'.repeat(300), amount_cents: 500 },
				ctx(client())
			)
		).rejects.toMatchObject({ status: 422, field: 'customer' });
	});

	it('refuses a zero or negative refund amount', async () => {
		for (const bad of [0, -500]) {
			await expect(
				refundCharge(
					db,
					{ ...meta, scopeUsed: 'charges:refund' },
					{ payment_intent: 'pi_1', amount_cents: bad },
					ctx(client())
				)
			).rejects.toMatchObject({ status: 422, field: 'amount_cents' });
		}
	});
});

describe('the ceiling under concurrency — the control this module exists for', () => {
	it('cannot be walked past by requests that are all in flight at once', async () => {
		// Each request used to read the 24h total, then await Stripe, then record.
		// Every in-flight request therefore saw a denominator that excluded all the
		// others, so five concurrent $200 charges all passed a $500 cap and recorded
		// $1,000. The money limiter allows 10/min, so one key could move ~$2,000 a
		// minute past a $500/day ceiling.
		const client = fakeClient();
		const results = await Promise.allSettled(
			[1, 2, 3, 4, 5].map((n) =>
				createInvoiceCharge(
					db,
					meta,
					{ customer: 'cus_1', amount_cents: 20000 },
					ctx(client, `idem-concurrent-${n}`)
				)
			)
		);

		const accepted = results.filter((r) => r.status === 'fulfilled').length;
		expect(accepted).toBe(2); // 2 x $200 = $400; a third would breach $500.
		expect(recentChargeTotalCents(db, NOW)).toBeLessThanOrEqual(MAX_24H_CENTS_DEFAULT);
	});

	it('reserves the amount before calling Stripe, so the reservation is the limit', async () => {
		const client = fakeClient();
		// A client that never resolves: the reservation must already be counted while
		// the provider call is outstanding.
		let release: (() => void) | undefined;
		client.createInvoice = () =>
			new Promise((resolve) => {
				release = () => resolve({ id: 'in_SLOW', status: 'open', hostedUrl: null });
			});

		const inFlight = createInvoiceCharge(
			db,
			meta,
			{ customer: 'cus_1', amount_cents: 20000 },
			ctx(client, 'idem-slow')
		);
		// Nothing has settled, but the money is already spoken for.
		expect(recentChargeTotalCents(db, NOW)).toBe(20000);
		release?.();
		await inFlight;
		expect(recentChargeTotalCents(db, NOW)).toBe(20000);
	});

	it('frees the reservation when the provider refuses, without deleting the row', async () => {
		const client = fakeClient();
		client.createInvoice = vi.fn().mockRejectedValue(new Error('stripe refused'));
		await expect(
			createInvoiceCharge(db, meta, { customer: 'cus_1', amount_cents: 20000 }, ctx(client))
		).rejects.toMatchObject({ status: 502 });

		// The attempt is still on the record — nothing is deleted — but it no longer
		// consumes the ceiling, because no money moved.
		expect(recentChargeTotalCents(db, NOW)).toBe(0);
		const rows = chargeRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].stripe_status).toBe('failed');
	});

	it('keeps a record of a charge whose audit row cannot be written', async () => {
		// Previously the audit insert and the charge row shared one transaction, so a
		// failed audit rolled the charge away entirely: Stripe had taken the money,
		// the ceiling's denominator went back to zero, and the only trace was a
		// console line. The reservation now lands BEFORE Stripe, so it survives.
		const client = fakeClient();
		db.exec('DROP TABLE api_key_audit');
		await expect(
			createInvoiceCharge(db, meta, { customer: 'cus_1', amount_cents: 1500 }, ctx(client))
		).rejects.toThrow();
		const rows = chargeRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].amount_cents).toBe(1500);
		// And it still counts, so the ceiling cannot be widened by breaking the audit.
		expect(recentChargeTotalCents(db, NOW)).toBe(1500);
	});
});

describe('card numbers hidden in free text', () => {
	it('refuses a PAN in the description, where a field-name check never looks', async () => {
		// 4242424242424242 passes Luhn. It was accepted, forwarded to Stripe, and
		// persisted in plaintext in api_charges.description.
		await expect(
			createInvoiceCharge(
				db,
				meta,
				{ customer: 'cus_1', amount_cents: 500, description: '4242424242424242' },
				ctx(fakeClient())
			)
		).rejects.toMatchObject({ status: 422 });
	});

	it('refuses one written with spaces or dashes, the way people type them', () => {
		expect(() => assertNoCardData({ note: '4242 4242 4242 4242' })).toThrow(ChargeError);
		expect(() => assertNoCardData({ note: '4242-4242-4242-4242' })).toThrow(ChargeError);
	});

	it('refuses a PAN embedded in a longer sentence', () => {
		expect(() => assertNoCardData({ note: 'customer gave 4242424242424242 by phone' })).toThrow(
			ChargeError
		);
	});

	it('allows a long digit string that is NOT card-shaped', () => {
		// A 16-digit order number that fails Luhn is left alone — the check is not
		// "refuse all long numbers".
		expect(() => assertNoCardData({ note: '1234567890123456' })).not.toThrow();
		expect(() => assertNoCardData({ note: 'order 00112233' })).not.toThrow();
	});

	it('allows ordinary Stripe identifiers', () => {
		expect(() =>
			assertNoCardData({ customer: 'cus_Q9xYz12345', payment_intent: 'pi_3QabcdEfGh1234567890' })
		).not.toThrow();
	});

	it('REFUSES a body nested below the depth limit instead of ignoring it', () => {
		// The cutoff used to `return`, so a cvc one level below it was never looked
		// at. A guard that silently gives up reads as protection and is not.
		let deep: Record<string, unknown> = { cvc: '123' };
		for (let i = 0; i < 12; i++) deep = { nest: deep };
		expect(() => assertNoCardData(deep)).toThrow(ChargeError);
	});
});

describe('the refund ceiling', () => {
	it('allows a refund up to the ceiling and refuses one past it', () => {
		expect(() => assertWithinRefundCeiling(db, 100000, NOW)).not.toThrow();
		expect(() => assertWithinRefundCeiling(db, 100001, NOW)).toThrow(ChargeError);
	});

	it('counts refunds already made in the window', () => {
		seedCharge('refund', 99000, 2);
		expect(() => assertWithinRefundCeiling(db, 1000, NOW)).not.toThrow();
		expect(() => assertWithinRefundCeiling(db, 1001, NOW)).toThrow(ChargeError);
	});

	it('is not reduced by charges', () => {
		seedCharge('invoice', MAX_24H_CENTS_DEFAULT, 1);
		expect(() => assertWithinRefundCeiling(db, 100000, NOW)).not.toThrow();
	});

	it('accepts a zero reservation, which is how a full refund is held', () => {
		expect(() => assertWithinRefundCeiling(db, 0, NOW)).not.toThrow();
	});

	it('refuses a negative or fractional reservation', () => {
		expect(() => assertWithinRefundCeiling(db, -1, NOW)).toThrow(ChargeError);
		expect(() => assertWithinRefundCeiling(db, 1.5, NOW)).toThrow(ChargeError);
	});

	it('stops a refund that would breach the ceiling before Stripe is called', async () => {
		seedCharge('refund', 100000, 1);
		const client = fakeClient();
		await expect(
			refundCharge(
				db,
				{ ...meta, scopeUsed: 'charges:refund' },
				{ payment_intent: 'pi_1', amount_cents: 500 },
				ctx(client)
			)
		).rejects.toMatchObject({ status: 422 });
		expect(client.calls).toHaveLength(0);
	});

	it('falls back to the locked default when the setting is corrupt', () => {
		setSettingOn(db, 'max_24h_refund_cents', 'unlimited');
		expect(() => assertWithinRefundCeiling(db, 100001, NOW)).toThrow(ChargeError);
	});
});

describe('the idempotent response lands with the charge record', () => {
	it('completes the key inside the settle transaction', async () => {
		const client = fakeClient();
		const completed: unknown[] = [];
		await createInvoiceCharge(
			db,
			meta,
			{ customer: 'cus_1', amount_cents: 500 },
			{
				now: NOW,
				client,
				idempotencyKey: 'idem-k',
				completeKey: (result) => completed.push(result)
			}
		);
		expect(completed).toHaveLength(1);
		expect((completed[0] as Record<string, unknown>).stripe_id).toBe('in_TEST');
	});

	it('rolls the charge record back if the key cannot be stored', async () => {
		// Storing the response AFTER the charge record left a window where a crash
		// stranded the claim with a NULL response: every retry then answered 409
		// "still in progress" until the 7-day prune.
		const client = fakeClient();
		await expect(
			createInvoiceCharge(
				db,
				meta,
				{ customer: 'cus_1', amount_cents: 500 },
				{
					now: NOW,
					client,
					idempotencyKey: 'idem-k',
					completeKey: () => {
						throw new Error('key row vanished');
					}
				}
			)
		).rejects.toThrow();
		// The reservation survives — Stripe took the money — but it is not settled.
		const rows = chargeRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].stripe_status).toBe('pending');
	});
});

describe('releasing a reservation when even that write fails', () => {
	it('logs and does not mask the provider error', async () => {
		// If the release itself cannot be written there is nothing useful left to do:
		// the reservation stands, which errs toward a ceiling that is too tight
		// rather than too loose. The caller must still see the provider's 502.
		const client = fakeClient();
		client.createInvoice = vi.fn().mockRejectedValue(new Error('stripe exploded'));
		const realPrepare = db.prepare.bind(db);
		const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
			if (sql.includes("stripe_status = 'failed'")) {
				throw new Error('disk full');
			}
			return realPrepare(sql);
		});
		try {
			await expect(
				createInvoiceCharge(db, meta, { customer: 'cus_1', amount_cents: 500 }, ctx(client))
			).rejects.toMatchObject({ status: 502 });
		} finally {
			spy.mockRestore();
		}
		// Still reserved, so the ceiling is not silently widened by a failed release.
		expect(recentChargeTotalCents(db, NOW)).toBe(500);
	});

	it('frees an off-session reservation the provider refused', async () => {
		const client = fakeClient();
		client.createOffSessionPayment = vi.fn().mockRejectedValue(new Error('no such pm'));
		await expect(
			createOffSessionCharge(
				db,
				meta,
				{ customer: 'cus_1', payment_method: 'pm_1', amount_cents: 500 },
				ctx(client)
			)
		).rejects.toMatchObject({ status: 502 });
		expect(chargeRows()[0].stripe_status).toBe('failed');
		expect(recentChargeTotalCents(db, NOW)).toBe(0);
	});
});
