import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { applySchema } from './db';
import {
	subscriptionPeriodEnd,
	invoiceSubscriptionId,
	invoicePeriodEnd,
	claimEvent,
	completeEvent,
	releaseEvent,
	STALE_CLAIM_MINUTES,
	shouldSetNextDelivery
} from './stripeEvents';

// 2026-12-16T23:20:53Z — the real next-cycle boundary on subscription 8.
const PERIOD_END_UNIX = 1797297653;
const PERIOD_END_ISO = new Date(PERIOD_END_UNIX * 1000).toISOString();

describe('subscriptionPeriodEnd', () => {
	it('reads the item field on a 2026-01-28.clover payload', () => {
		const sub = { items: { data: [{ current_period_end: PERIOD_END_UNIX }] } };
		expect(subscriptionPeriodEnd(sub)).toBe(PERIOD_END_ISO);
	});

	it('falls back to the top-level field on an older payload', () => {
		expect(subscriptionPeriodEnd({ current_period_end: PERIOD_END_UNIX })).toBe(PERIOD_END_ISO);
	});

	it('prefers the item when both are present', () => {
		const sub = {
			current_period_end: 1,
			items: { data: [{ current_period_end: PERIOD_END_UNIX }] }
		};
		expect(subscriptionPeriodEnd(sub)).toBe(PERIOD_END_ISO);
	});

	it('returns null instead of throwing when the field is missing', () => {
		// This is the whole point: the old code did `new Date(undefined * 1000)
		// .toISOString()` here, which throws RangeError -> 500 -> 3 days of retries.
		expect(subscriptionPeriodEnd({ items: { data: [{}] } })).toBeNull();
		expect(subscriptionPeriodEnd({})).toBeNull();
		expect(subscriptionPeriodEnd(null)).toBeNull();
		expect(subscriptionPeriodEnd(undefined)).toBeNull();
	});

	it('rejects nonsense values rather than coercing them', () => {
		expect(subscriptionPeriodEnd({ current_period_end: 'soon' })).toBeNull();
		expect(subscriptionPeriodEnd({ current_period_end: 0 })).toBeNull();
		expect(subscriptionPeriodEnd({ current_period_end: -5 })).toBeNull();
		expect(subscriptionPeriodEnd({ current_period_end: NaN })).toBeNull();
	});

	it('skips an item with no period and uses a later one', () => {
		const sub = { items: { data: [{}, { current_period_end: PERIOD_END_UNIX }] } };
		expect(subscriptionPeriodEnd(sub)).toBe(PERIOD_END_ISO);
	});
});

describe('invoiceSubscriptionId', () => {
	it('reads the clover nested location', () => {
		const invoice = { parent: { subscription_details: { subscription: 'sub_abc' } } };
		expect(invoiceSubscriptionId(invoice)).toBe('sub_abc');
	});

	it('reads the legacy top-level location', () => {
		expect(invoiceSubscriptionId({ subscription: 'sub_legacy' })).toBe('sub_legacy');
	});

	it('unwraps an expanded subscription object', () => {
		expect(invoiceSubscriptionId({ subscription: { id: 'sub_expanded' } })).toBe('sub_expanded');
	});

	it('returns null when absent, so payment_failed does not act on nothing', () => {
		// Before this, `invoice.subscription` was undefined on clover, the `if (subId)`
		// guard fell through, and the dunning email was never sent — a silent failure.
		expect(invoiceSubscriptionId({})).toBeNull();
		expect(invoiceSubscriptionId({ subscription: '' })).toBeNull();
		expect(invoiceSubscriptionId(null)).toBeNull();
	});
});

describe('invoicePeriodEnd', () => {
	it('reads the first line item period', () => {
		const invoice = { lines: { data: [{ period: { end: PERIOD_END_UNIX } }] } };
		expect(invoicePeriodEnd(invoice)).toBe(PERIOD_END_ISO);
	});

	it('returns null when there are no usable lines', () => {
		expect(invoicePeriodEnd({ lines: { data: [] } })).toBeNull();
		expect(invoicePeriodEnd({ lines: { data: [{ period: {} }] } })).toBeNull();
		expect(invoicePeriodEnd({})).toBeNull();
	});
});

describe('shouldSetNextDelivery', () => {
	it('sets a date when there is none', () => {
		expect(shouldSetNextDelivery(null)).toBe(true);
		expect(shouldSetNextDelivery(undefined)).toBe(true);
		expect(shouldSetNextDelivery('')).toBe(true);
	});

	it('does NOT move a future date — billing does not deliver coffee', () => {
		expect(shouldSetNextDelivery('2026-12-22')).toBe(false);
	});

	it('does NOT move a past date — that would hide a missed delivery', () => {
		// Subscription 8 sat at 2026-12-02 unfulfilled for 13 days. Advancing it on
		// each weekly payment is precisely how that stayed invisible.
		expect(shouldSetNextDelivery('2026-12-02')).toBe(false);
	});
});

describe('event claim lifecycle', () => {
	let dir: string;
	let db: Database.Database;
	const t0 = new Date('2026-12-15T12:00:00.000Z');
	const later = (minutes: number) => new Date(t0.getTime() + minutes * 60000);

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'ofc-events-'));
		db = new Database(join(dir, 'test.db'));
		applySchema(db);
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it('claims an unseen id', () => {
		expect(claimEvent(db, 'evt_1', t0)).toBe('claimed');
	});

	it('refuses a second concurrent delivery of the same id', () => {
		expect(claimEvent(db, 'evt_1', t0)).toBe('claimed');
		expect(claimEvent(db, 'evt_1', later(1))).toBe('duplicate');
	});

	it('refuses a replay of completed work forever', () => {
		claimEvent(db, 'evt_1', t0);
		completeEvent(db, 'evt_1', later(1));
		expect(claimEvent(db, 'evt_1', later(2))).toBe('duplicate');
		// Well past the stale window: a finished event is never reprocessed.
		expect(claimEvent(db, 'evt_1', later(STALE_CLAIM_MINUTES + 120))).toBe('duplicate');
	});

	it('lets a retry through after a claim is abandoned mid-handler', () => {
		// The lost-payment scenario: claim committed, then the container is swapped
		// out on deploy before the handler finishes. Nothing marks it done.
		claimEvent(db, 'evt_crash', t0);
		expect(claimEvent(db, 'evt_crash', later(STALE_CLAIM_MINUTES - 1))).toBe('duplicate');
		expect(claimEvent(db, 'evt_crash', later(STALE_CLAIM_MINUTES + 1))).toBe('claimed');
	});

	it('lets only ONE of two recovering deliveries retake a stale claim', () => {
		claimEvent(db, 'evt_stale', t0);
		const recovery = later(STALE_CLAIM_MINUTES + 1);
		const first = claimEvent(db, 'evt_stale', recovery);
		const second = claimEvent(db, 'evt_stale', recovery);
		expect([first, second].sort()).toEqual(['claimed', 'duplicate']);
	});

	it('releases an unfinished claim so the retry can run', () => {
		claimEvent(db, 'evt_fail', t0);
		releaseEvent(db, 'evt_fail');
		expect(claimEvent(db, 'evt_fail', later(1))).toBe('claimed');
	});

	it('release cannot unmark work that actually completed', () => {
		claimEvent(db, 'evt_done', t0);
		completeEvent(db, 'evt_done', later(1));
		releaseEvent(db, 'evt_done');
		expect(claimEvent(db, 'evt_done', later(2))).toBe('duplicate');
	});

	it('treats distinct ids independently', () => {
		expect(claimEvent(db, 'evt_a', t0)).toBe('claimed');
		expect(claimEvent(db, 'evt_b', t0)).toBe('claimed');
	});

	it('records exactly one row per id', () => {
		claimEvent(db, 'evt_dupe', t0);
		claimEvent(db, 'evt_dupe', later(1));
		const row = db
			.prepare('SELECT COUNT(*) AS c FROM processed_stripe_events WHERE event_id = ?')
			.get('evt_dupe') as { c: number };
		expect(row.c).toBe(1);
	});

	it('lets the handler run when there is no id to dedupe on', () => {
		expect(claimEvent(db, '', t0)).toBe('claimed');
		expect(() => completeEvent(db, '')).not.toThrow();
		expect(() => releaseEvent(db, '')).not.toThrow();
	});

	it('reclaims a row whose timestamp is unreadable rather than wedging', () => {
		claimEvent(db, 'evt_badts', t0);
		db.prepare('UPDATE processed_stripe_events SET ts = ? WHERE event_id = ?').run(
			'not-a-timestamp',
			'evt_badts'
		);
		expect(claimEvent(db, 'evt_badts', later(1))).toBe('claimed');
	});
});
