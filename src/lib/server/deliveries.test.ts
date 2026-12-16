import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applySchema } from './db';
import {
	fulfilDelivery,
	skipDelivery,
	rescheduleDelivery,
	cancelSubscription,
	getDeliveryAction,
	DELIVERY_ACTIONS,
	DeliveryError,
	type BillingClient,
	type SubscriptionRow
} from './deliveries';
import type { WriteMeta } from './catalog';
import { mintKey } from './apikeys';

let dir: string;
let db: Database.Database;
let meta: WriteMeta;

/**
 * Seeds a subscription the way checkout does, not by hand-writing every column:
 * a fixture that diverges from production is a test that cannot fail for the
 * right reason. Only the columns checkout actually sets are set here.
 */
function seedSub(overrides: Partial<SubscriptionRow> = {}): number {
	const row = {
		stripe_subscription_id: 'sub_TEST123',
		customer_email: 'brenna@example.com',
		product_id: 1,
		frequency: 'weekly',
		status: 'active',
		stripe_price_id: 'price_TEST',
		current_period_end: '2026-12-23T23:20:00.000Z',
		cancel_at_period_end: 0,
		variant: '16oz - Whole Bean',
		price_cents: 2339,
		shipping_name: 'Brenna',
		shipping_address: '1 Main St',
		next_delivery_date: '2026-12-22',
		last_fulfilled_at: null as string | null,
		...overrides
	};
	const r = db
		.prepare(
			`INSERT INTO subscriptions
			   (stripe_subscription_id, customer_email, product_id, frequency, status,
			    stripe_price_id, current_period_end, cancel_at_period_end, variant,
			    price_cents, shipping_name, shipping_address, next_delivery_date, last_fulfilled_at)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
		)
		.run(
			row.stripe_subscription_id,
			row.customer_email,
			row.product_id,
			row.frequency,
			row.status,
			row.stripe_price_id,
			row.current_period_end,
			row.cancel_at_period_end,
			row.variant,
			row.price_cents,
			row.shipping_name,
			row.shipping_address,
			row.next_delivery_date,
			row.last_fulfilled_at
		);
	return Number(r.lastInsertRowid);
}

function readSub(id: number): SubscriptionRow {
	return db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as SubscriptionRow;
}

function auditRows() {
	return db.prepare('SELECT * FROM api_key_audit ORDER BY id').all() as Array<
		Record<string, unknown>
	>;
}

/** A billing client that records call order, so "Stripe first" is assertable. */
function fakeBilling(): BillingClient & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		async pauseCollection(subId: string, resumesAt: number) {
			calls.push(`pause:${subId}:${resumesAt}`);
		},
		async cancelAtPeriodEnd(subId: string) {
			calls.push(`cancelAtPeriodEnd:${subId}`);
		},
		async cancelNow(subId: string) {
			calls.push(`cancelNow:${subId}`);
		}
	};
}

/** 2026-12-16 12:00 UTC — mid-morning in Chicago, unambiguously the 16th there. */
const NOW = new Date('2026-12-16T12:00:00.000Z');

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-deliveries-'));
	db = new Database(join(dir, 'test.db'));
	db.pragma('journal_mode = WAL');
	applySchema(db);
	db.prepare('DELETE FROM subscriptions').run();
	db.prepare('DELETE FROM api_key_audit').run();

	// A REAL key, minted through the production path: api_key_audit.key_id is a
	// foreign key, so auditing against an invented id fails in a way production
	// never would — and a fixture that cannot fail the way production fails is
	// not a fixture.
	const key = mintKey(db, {
		name: 'deliveries test key',
		scopes: ['deliveries:write', 'subs:write']
	});
	meta = {
		keyId: key.id,
		requestId: 'req-deliveries',
		path: `/api/v1/subscriptions/1/fulfil`,
		method: 'POST',
		scopeUsed: 'deliveries:write'
	};
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('fulfilDelivery', () => {
	it('records the delivery today in Chicago and advances one week', async () => {
		const id = seedSub();
		const row = await fulfilDelivery(db, meta, id, {}, { now: NOW });
		expect(row.last_fulfilled_at).toBe('2026-12-16');
		expect(row.next_delivery_date).toBe('2026-12-23');
	});

	it('uses the CHICAGO date, not the UTC one, just after midnight UTC', async () => {
		// 05:30Z on the 16th is 23:30 on the 15th in Chicago. A delivery handed over
		// then happened on the 15th, and the next one is the 22nd — not the 23rd.
		const id = seedSub();
		const row = await fulfilDelivery(
			db,
			meta,
			id,
			{},
			{ now: new Date('2026-12-16T05:30:00.000Z') }
		);
		expect(row.last_fulfilled_at).toBe('2026-12-15');
		expect(row.next_delivery_date).toBe('2026-12-22');
	});

	it('backfills a missed day from an explicit delivered_on', async () => {
		const id = seedSub();
		const row = await fulfilDelivery(db, meta, id, { delivered_on: '2026-12-15' }, { now: NOW });
		expect(row.last_fulfilled_at).toBe('2026-12-15');
		// Computed from the day it was DELIVERED, not from today.
		expect(row.next_delivery_date).toBe('2026-12-22');
	});

	it('rolls a backfilled schedule forward instead of leaving it overdue', async () => {
		// A weekly delivery entered nine days late computes 2026-12-15, which is
		// already past. The daily digest renders anything before today as a red
		// "OVERDUE" line, so the documented backfill case would have manufactured a
		// permanent false alarm. It rolls forward ON THE CADENCE, so the subscriber
		// keeps their day of the week rather than moving to whenever the operator
		// caught up.
		const id = seedSub();
		const row = await fulfilDelivery(db, meta, id, { delivered_on: '2026-12-08' }, { now: NOW });
		expect(row.last_fulfilled_at).toBe('2026-12-08');
		expect(row.next_delivery_date).toBe('2026-12-22');
		expect(row.next_delivery_date! >= '2026-12-16').toBe(true);
	});

	it('keeps a twice-weekly subscriber on Mondays and Fridays when rolling forward', async () => {
		const id = seedSub({ frequency: 'twice_weekly' });
		// 2026-12-05 was a Saturday; the cadence runs Mon/Fri and must still land on
		// one of those after rolling past today, not on today itself.
		const row = await fulfilDelivery(db, meta, id, { delivered_on: '2026-12-05' }, { now: NOW });
		expect(row.next_delivery_date).toBe('2026-12-18');
	});

	it('refuses to record the same delivery day twice', async () => {
		// The dates are idempotent, but the confirmation email and the audit row are
		// not: a double-click would tell the customer twice that coffee is on its way.
		const id = seedSub();
		const notify = vi.fn().mockResolvedValue(undefined);
		await fulfilDelivery(db, meta, id, {}, { now: NOW, notify });
		await expect(fulfilDelivery(db, meta, id, {}, { now: NOW, notify })).rejects.toMatchObject({
			status: 409,
			field: 'delivered_on'
		});
		expect(notify).toHaveBeenCalledOnce();
		expect(auditRows()).toHaveLength(1);
	});

	it('refuses a delivered_on in the future', async () => {
		const id = seedSub();
		await expect(
			fulfilDelivery(db, meta, id, { delivered_on: '2026-12-17' }, { now: NOW })
		).rejects.toMatchObject({ status: 422, field: 'delivered_on' });
		expect(readSub(id).last_fulfilled_at).toBeNull();
	});

	it('refuses a delivered_on that is not a calendar date', async () => {
		const id = seedSub();
		await expect(
			fulfilDelivery(db, meta, id, { delivered_on: '2026-13-45' }, { now: NOW })
		).rejects.toMatchObject({ status: 422 });
	});

	it('advances twice_weekly to the next Monday or Friday', async () => {
		const id = seedSub({ frequency: 'twice_weekly' });
		// 2026-12-16 is a Wednesday; the next delivery day is Friday the 18th.
		const row = await fulfilDelivery(db, meta, id, {}, { now: NOW });
		expect(row.next_delivery_date).toBe('2026-12-18');
	});

	it('refuses to fulfil a canceled subscription', async () => {
		const id = seedSub({ status: 'canceled' });
		await expect(fulfilDelivery(db, meta, id, {}, { now: NOW })).rejects.toMatchObject({
			status: 409
		});
	});

	it('404s on an unknown subscription', async () => {
		await expect(fulfilDelivery(db, meta, 999, {}, { now: NOW })).rejects.toMatchObject({
			status: 404
		});
	});

	it('writes one audit row carrying before and after', async () => {
		const id = seedSub();
		await fulfilDelivery(db, meta, id, {}, { now: NOW });
		const rows = auditRows();
		expect(rows).toHaveLength(1);
		expect(rows[0].target_table).toBe('subscriptions');
		expect(String(rows[0].target_id)).toBe(String(id));
		expect(String(rows[0].before_json)).toContain('2026-12-22');
		expect(String(rows[0].after_json)).toContain('2026-12-23');
	});

	it('rolls the fulfilment back if the audit row cannot be written', async () => {
		const id = seedSub();
		db.exec('DROP TABLE api_key_audit');
		await expect(fulfilDelivery(db, meta, id, {}, { now: NOW })).rejects.toThrow();
		// The whole point: an unaudited fulfilment must not survive.
		expect(readSub(id).next_delivery_date).toBe('2026-12-22');
		expect(readSub(id).last_fulfilled_at).toBeNull();
	});

	it('still fulfils when the confirmation email fails', async () => {
		const id = seedSub();
		const notify = vi.fn().mockRejectedValue(new Error('smtp down'));
		const row = await fulfilDelivery(db, meta, id, {}, { now: NOW, notify });
		expect(notify).toHaveBeenCalledOnce();
		expect(row.next_delivery_date).toBe('2026-12-23');
	});

	it('notifies with the product name and the NEW delivery date', async () => {
		// NOT a fixed id: applySchema seeds products, so hard-coding one collides.
		const productId = Number(
			db
				.prepare(
					"INSERT INTO products (name, category, price_cents) VALUES ('Probe Coffee','coffee',1399)"
				)
				.run().lastInsertRowid
		);
		const id = seedSub({ product_id: productId });
		const notify = vi.fn().mockResolvedValue(undefined);
		await fulfilDelivery(db, meta, id, {}, { now: NOW, notify });
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				email: 'brenna@example.com',
				productName: 'Probe Coffee',
				variant: '16oz - Whole Bean',
				nextDeliveryDate: '2026-12-23'
			})
		);
	});
});

describe('skipDelivery', () => {
	it('pauses collection in Stripe and advances the local date one cycle', async () => {
		const id = seedSub();
		const billing = fakeBilling();
		const row = await skipDelivery(db, meta, id, {}, { now: NOW, billing });
		expect(row.next_delivery_date).toBe('2026-12-29');
		expect(row.last_skipped_at).toBe('2026-12-16');
		expect(billing.calls).toHaveLength(1);
		expect(billing.calls[0]).toContain('pause:sub_TEST123');
	});

	it('calls Stripe BEFORE it writes, so a Stripe failure leaves nothing local', async () => {
		const id = seedSub();
		const billing: BillingClient = {
			pauseCollection: vi.fn().mockRejectedValue(new Error('stripe 500')),
			cancelAtPeriodEnd: vi.fn(),
			cancelNow: vi.fn()
		};
		await expect(skipDelivery(db, meta, id, {}, { now: NOW, billing })).rejects.toMatchObject({
			status: 502
		});
		const after = readSub(id);
		expect(after.next_delivery_date).toBe('2026-12-22');
		expect(after.last_skipped_at).toBeNull();
	});

	it('advances a twice-weekly skip by a WEEK, matching the voided invoice', async () => {
		// Stripe bills twice_weekly weekly at double quantity. Advancing by the
		// DELIVERY cadence would move 2026-12-22 to the 25th — a 3-day advance
		// against a 7-day voided invoice — so Caleb would still deliver once inside
		// the cycle the customer was not charged for.
		const id = seedSub({ frequency: 'twice_weekly' });
		const row = await skipDelivery(db, meta, id, {}, { now: NOW, billing: fakeBilling() });
		expect(row.next_delivery_date).toBe('2026-12-29');
	});

	it('refuses a second skip inside the same billing cycle', async () => {
		const id = seedSub();
		const billing = fakeBilling();
		await skipDelivery(db, meta, id, {}, { now: NOW, billing });
		await expect(skipDelivery(db, meta, id, {}, { now: NOW, billing })).rejects.toMatchObject({
			status: 409
		});
		// And the second attempt must not have touched Stripe either.
		expect(billing.calls).toHaveLength(1);
	});

	it('refuses to skip a subscription with no Stripe subscription id', async () => {
		const id = seedSub({ stripe_subscription_id: null });
		const billing = fakeBilling();
		await expect(skipDelivery(db, meta, id, {}, { now: NOW, billing })).rejects.toMatchObject({
			status: 422,
			field: 'stripe_subscription_id'
		});
		expect(billing.calls).toHaveLength(0);
	});

	it('refuses to skip a canceled subscription', async () => {
		const id = seedSub({ status: 'canceled' });
		const billing = fakeBilling();
		await expect(skipDelivery(db, meta, id, {}, { now: NOW, billing })).rejects.toMatchObject({
			status: 409
		});
		expect(billing.calls).toHaveLength(0);
	});

	it('writes an audit row', async () => {
		const id = seedSub();
		await skipDelivery(db, meta, id, {}, { now: NOW, billing: fakeBilling() });
		const rows = auditRows();
		expect(rows).toHaveLength(1);
		expect(String(rows[0].after_json)).toContain('2026-12-29');
	});
});

describe('rescheduleDelivery', () => {
	it('moves the next delivery to the requested date', () => {
		const id = seedSub();
		const row = rescheduleDelivery(
			db,
			meta,
			id,
			{ next_delivery_date: '2026-12-24' },
			{ now: NOW }
		);
		expect(row.next_delivery_date).toBe('2026-12-24');
	});

	it('accepts today', () => {
		const id = seedSub();
		const row = rescheduleDelivery(
			db,
			meta,
			id,
			{ next_delivery_date: '2026-12-16' },
			{ now: NOW }
		);
		expect(row.next_delivery_date).toBe('2026-12-16');
	});

	it('refuses a date already past in Chicago', () => {
		const id = seedSub();
		expect(() =>
			rescheduleDelivery(db, meta, id, { next_delivery_date: '2026-12-15' }, { now: NOW })
		).toThrow(DeliveryError);
		expect(readSub(id).next_delivery_date).toBe('2026-12-22');
	});

	it('requires a calendar date', () => {
		const id = seedSub();
		expect(() =>
			rescheduleDelivery(db, meta, id, { next_delivery_date: 'next tuesday' }, { now: NOW })
		).toThrow(DeliveryError);
	});

	it('requires the field at all', () => {
		const id = seedSub();
		expect(() => rescheduleDelivery(db, meta, id, {}, { now: NOW })).toThrow(DeliveryError);
	});

	it('refuses to reschedule a canceled subscription', () => {
		const id = seedSub({ status: 'canceled' });
		expect(() =>
			rescheduleDelivery(db, meta, id, { next_delivery_date: '2026-12-24' }, { now: NOW })
		).toThrow(DeliveryError);
	});

	it('writes an audit row', () => {
		const id = seedSub();
		rescheduleDelivery(db, meta, id, { next_delivery_date: '2026-12-24' }, { now: NOW });
		expect(auditRows()).toHaveLength(1);
	});
});

describe('cancelSubscription', () => {
	it('requires a reason', async () => {
		const id = seedSub();
		await expect(
			cancelSubscription(db, meta, id, {}, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 400, field: 'reason' });
	});

	it('refuses a blank reason', async () => {
		const id = seedSub();
		await expect(
			cancelSubscription(db, meta, id, { reason: '   ' }, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 400 });
	});

	it('refuses an over-long reason', async () => {
		const id = seedSub();
		await expect(
			cancelSubscription(
				db,
				meta,
				id,
				{ reason: 'x'.repeat(501) },
				{ now: NOW, billing: fakeBilling() }
			)
		).rejects.toMatchObject({ status: 400 });
	});

	it('cancels at period end by default, leaving the paid cycle intact', async () => {
		const id = seedSub();
		const billing = fakeBilling();
		const row = await cancelSubscription(
			db,
			meta,
			id,
			{ reason: 'moving away' },
			{ now: NOW, billing }
		);
		expect(row.cancel_at_period_end).toBe(1);
		// The customer paid for this cycle; the subscription is still active until it ends.
		expect(row.status).toBe('active');
		expect(row.cancel_reason).toBe('moving away');
		expect(row.canceled_at).toBeNull();
		expect(billing.calls).toEqual(['cancelAtPeriodEnd:sub_TEST123']);
	});

	it('cancels immediately when asked, and stops the schedule', async () => {
		const id = seedSub();
		const billing = fakeBilling();
		const row = await cancelSubscription(
			db,
			meta,
			id,
			{ reason: 'fraudulent order', immediate: true },
			{ now: NOW, billing }
		);
		expect(row.status).toBe('canceled');
		expect(row.canceled_at).toBe('2026-12-16');
		// A canceled subscription must not keep a future delivery on the books.
		expect(row.next_delivery_date).toBeNull();
		expect(billing.calls).toEqual(['cancelNow:sub_TEST123']);
	});

	it('calls Stripe before it writes', async () => {
		const id = seedSub();
		const billing: BillingClient = {
			pauseCollection: vi.fn(),
			cancelAtPeriodEnd: vi.fn().mockRejectedValue(new Error('stripe down')),
			cancelNow: vi.fn()
		};
		await expect(
			cancelSubscription(db, meta, id, { reason: 'moving away' }, { now: NOW, billing })
		).rejects.toMatchObject({ status: 502 });
		expect(readSub(id).cancel_reason).toBeNull();
		expect(readSub(id).cancel_at_period_end).toBe(0);
	});

	it('refuses to cancel one that is already canceled', async () => {
		const id = seedSub({ status: 'canceled' });
		await expect(
			cancelSubscription(db, meta, id, { reason: 'again' }, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 409 });
	});

	it('is idempotent about a cancel already pending at period end', async () => {
		const id = seedSub({ cancel_at_period_end: 1 });
		await expect(
			cancelSubscription(db, meta, id, { reason: 'again' }, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 409 });
	});

	it('cancels locally when there is no Stripe subscription to cancel', async () => {
		const id = seedSub({ stripe_subscription_id: null });
		const billing = fakeBilling();
		const row = await cancelSubscription(
			db,
			meta,
			id,
			{ reason: 'never completed checkout', immediate: true },
			{ now: NOW, billing }
		);
		expect(row.status).toBe('canceled');
		expect(billing.calls).toHaveLength(0);
	});

	it('records the reason in the audit row', async () => {
		const id = seedSub();
		await cancelSubscription(
			db,
			meta,
			id,
			{ reason: 'moving away' },
			{ now: NOW, billing: fakeBilling() }
		);
		const rows = auditRows();
		expect(rows).toHaveLength(1);
		expect(String(rows[0].after_json)).toContain('moving away');
	});
});

describe('the action registry', () => {
	it('resolves only the four named actions', () => {
		expect(getDeliveryAction('fulfil')).toBe(DELIVERY_ACTIONS.fulfil);
		expect(getDeliveryAction('skip')).toBe(DELIVERY_ACTIONS.skip);
		expect(getDeliveryAction('reschedule')).toBe(DELIVERY_ACTIONS.reschedule);
		expect(getDeliveryAction('cancel')).toBe(DELIVERY_ACTIONS.cancel);
	});

	it('returns null for an unknown action rather than undefined', () => {
		expect(getDeliveryAction('refund')).toBeNull();
		expect(getDeliveryAction('')).toBeNull();
	});

	it('does not resolve inherited Object properties', () => {
		// `DELIVERY_ACTIONS['constructor']` is truthy on any plain object. A lookup
		// that forgot hasOwnProperty would hand the route a function to call.
		expect(getDeliveryAction('constructor')).toBeNull();
		expect(getDeliveryAction('toString')).toBeNull();
		expect(getDeliveryAction('__proto__')).toBeNull();
	});

	it('charges the Stripe-touching actions subs:write, not deliveries:write', () => {
		expect(DELIVERY_ACTIONS.fulfil.scope).toBe('deliveries:write');
		expect(DELIVERY_ACTIONS.reschedule.scope).toBe('deliveries:write');
		expect(DELIVERY_ACTIONS.skip.scope).toBe('subs:write');
		expect(DELIVERY_ACTIONS.cancel.scope).toBe('subs:write');
	});

	it('runs reschedule through the registry adapter', async () => {
		const id = seedSub();
		const row = (await DELIVERY_ACTIONS.reschedule.run(
			db,
			meta,
			id,
			{ next_delivery_date: '2026-12-24' },
			{ now: NOW }
		)) as SubscriptionRow;
		expect(row.next_delivery_date).toBe('2026-12-24');
	});

	it('is frozen, so an action cannot be swapped at runtime', () => {
		expect(Object.isFrozen(DELIVERY_ACTIONS)).toBe(true);
		expect(Object.isFrozen(DELIVERY_ACTIONS.cancel)).toBe(true);
	});
});

describe('guards that only fire on malformed state', () => {
	it('refuses to skip when the billing period cannot be parsed', async () => {
		const id = seedSub({ current_period_end: 'sometime next week' });
		await expect(
			skipDelivery(db, meta, id, {}, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 422, field: 'current_period_end' });
	});

	it('refuses to skip when the billing period is missing entirely', async () => {
		const id = seedSub({ current_period_end: null });
		await expect(
			skipDelivery(db, meta, id, {}, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 422, field: 'current_period_end' });
	});

	it('refuses a skip with no billing client wired up', async () => {
		const id = seedSub();
		await expect(skipDelivery(db, meta, id, {}, { now: NOW })).rejects.toMatchObject({
			status: 500,
			field: 'billing'
		});
	});

	it('refuses a cancel with no billing client wired up', async () => {
		const id = seedSub();
		await expect(
			cancelSubscription(db, meta, id, { reason: 'x' }, { now: NOW })
		).rejects.toMatchObject({ status: 500, field: 'billing' });
	});

	it('refuses an at-period-end cancel when there is no Stripe subscription', async () => {
		const id = seedSub({ stripe_subscription_id: null });
		await expect(
			cancelSubscription(db, meta, id, { reason: 'x' }, { now: NOW, billing: fakeBilling() })
		).rejects.toMatchObject({ status: 422, field: 'stripe_subscription_id' });
	});

	it('skips from today when no delivery was ever scheduled', async () => {
		const id = seedSub({ next_delivery_date: null });
		const row = await skipDelivery(db, meta, id, {}, { now: NOW, billing: fakeBilling() });
		// Anchored on today rather than on null, which would have thrown inside dates.ts.
		expect(row.next_delivery_date).toBe('2026-12-23');
	});

	it('fulfils a subscription with no email without trying to notify', async () => {
		const id = seedSub({ customer_email: null });
		const notify = vi.fn();
		const row = await fulfilDelivery(db, meta, id, {}, { now: NOW, notify });
		expect(notify).not.toHaveBeenCalled();
		expect(row.next_delivery_date).toBe('2026-12-23');
	});

	it('never strands a Stripe side effect when the row changes under the request', async () => {
		// Once Stripe has actually paused collection, refusing the local write leaves
		// the two systems disagreeing and tells the operator nothing happened. So a
		// post-billing write is keyed on the id alone and converges.
		const id = seedSub();
		const billing = fakeBilling();
		const original = billing.pauseCollection;
		billing.pauseCollection = async (subId: string, resumesAt: number) => {
			await original(subId, resumesAt);
			db.prepare('UPDATE subscriptions SET next_delivery_date = ? WHERE id = ?').run(
				'2027-01-05',
				id
			);
		};
		const row = await skipDelivery(db, meta, id, {}, { now: NOW, billing });
		expect(row.last_skipped_at).toBe('2026-12-16');
		expect(row.last_skipped_cycle_end).toBe('2026-12-23T23:20:00.000Z');
	});

	it('still cancels locally when the webhook has already marked it canceled', async () => {
		// The real race: cancelNow succeeds, Stripe emits
		// customer.subscription.deleted, our webhook sets status='canceled', and a
		// guard on status would then match zero rows — stranding cancel_reason,
		// canceled_at and the cleared next_delivery_date, so the subscription keeps a
		// future delivery on the books for ever.
		const id = seedSub();
		const billing = fakeBilling();
		const original = billing.cancelNow;
		billing.cancelNow = async (subId: string) => {
			await original(subId);
			db.prepare("UPDATE subscriptions SET status = 'canceled' WHERE id = ?").run(id);
		};
		const row = await cancelSubscription(
			db,
			meta,
			id,
			{ reason: 'customer asked', immediate: true },
			{ now: NOW, billing }
		);
		expect(row.status).toBe('canceled');
		expect(row.cancel_reason).toBe('customer asked');
		expect(row.canceled_at).toBe('2026-12-16');
		expect(row.next_delivery_date).toBeNull();
	});

	it('refuses to skip a billing period that has already ended', async () => {
		// A stale current_period_end would put resumes_at in the PAST, so Stripe
		// either refuses the pause or resumes immediately — while we record a skip
		// that never happened and, through the duplicate guard, make the cycle
		// unskippable. The webhook is the only writer of that column and has lagged.
		const id = seedSub({ current_period_end: '2026-12-09T23:20:00.000Z' });
		const billing = fakeBilling();
		await expect(skipDelivery(db, meta, id, {}, { now: NOW, billing })).rejects.toMatchObject({
			status: 422,
			field: 'current_period_end'
		});
		expect(billing.calls).toHaveLength(0);
	});
});

describe('the optimistic-concurrency guard on writes with no Stripe side effect', () => {
	/**
	 * `fulfil` and `reschedule` repeat the values the decision was made from in
	 * their WHERE, so a row that moved underneath matches nothing. Within one
	 * process a transaction cannot be interleaved, so the UPDATE is stubbed to
	 * report zero rows changed — otherwise the arm would be a guard that cannot
	 * fail, which this project has shipped four times already.
	 */
	function stubZeroChangeUpdate() {
		const realPrepare = db.prepare.bind(db);
		return vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
			const stmt = realPrepare(sql);
			if (sql.includes('UPDATE subscriptions')) {
				return { ...stmt, run: () => ({ changes: 0, lastInsertRowid: 0 }) } as never;
			}
			return stmt;
		});
	}

	it('reports a fulfil whose row moved as a conflict, not a success', async () => {
		const id = seedSub();
		const spy = stubZeroChangeUpdate();
		try {
			await expect(fulfilDelivery(db, meta, id, {}, { now: NOW })).rejects.toMatchObject({
				status: 409
			});
		} finally {
			spy.mockRestore();
		}
		// And nothing was recorded, because the audit shares the transaction.
		expect(readSub(id).last_fulfilled_at).toBeNull();
		expect(auditRows()).toHaveLength(0);
	});

	it('reports a reschedule whose row moved as a conflict', () => {
		const id = seedSub();
		const spy = stubZeroChangeUpdate();
		try {
			expect(() =>
				rescheduleDelivery(db, meta, id, { next_delivery_date: '2026-12-24' }, { now: NOW })
			).toThrow(DeliveryError);
		} finally {
			spy.mockRestore();
		}
		expect(readSub(id).next_delivery_date).toBe('2026-12-22');
	});
});
