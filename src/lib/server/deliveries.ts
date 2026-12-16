/**
 * Delivery and subscription lifecycle writes for the operator API.
 *
 * Four operator actions live here: fulfil a delivery, skip a cycle, reschedule
 * the next one, and cancel. They are the things Nehemiah does by hand in the
 * admin today, and the things Caleb needs to be able to do programmatically.
 *
 * THREE RULES SHAPE EVERY FUNCTION IN THIS FILE.
 *
 * 1. **Dates are CALENDAR dates in Chicago.** The VPS runs UTC. Slicing an ISO
 *    string off `new Date()` records a 7pm-CT delivery in Tonkawa as the next
 *    day, and every subsequent date walks forward with it. This project has
 *    shipped that bug twice; everything here goes through `dates.ts`.
 *
 * 2. **Stripe is called BEFORE the local write, never inside the transaction.**
 *    A better-sqlite3 transaction is synchronous, so a network call cannot sit
 *    inside one. Of the two possible orders this is the only safe one: if the
 *    local write fails after Stripe succeeded, billing is paused or cancelled
 *    while the schedule still shows the delivery — visible, and in the customer's
 *    favour. The other order charges a customer for a cycle the operator was told
 *    was skipped.
 *
 * 3. **The mutation and its audit row share one transaction** (see `catalog.ts`).
 *    An unaudited change to somebody's billing is worse than a failed one.
 */

import type Database from 'better-sqlite3';
import { insertAuditRow } from './apiauth';
import { ValidationError, isCalendarDate } from './validators';
import {
	deliveryDateFor,
	nextDeliveryDate,
	nextBillingCycleDate,
	isBeforeTodayChicago
} from './dates';
import type { WriteMeta } from './catalog';

/** Carries an HTTP status and the offending field, like every other validator here. */
export class DeliveryError extends ValidationError {}

/** Long enough to be useful in a dispute, short enough not to be a notes field. */
export const MAX_CANCEL_REASON_LENGTH = 500;

/**
 * The Stripe operations these actions need, as an interface rather than the
 * Stripe client itself.
 *
 * `stripe.ts` imports `$env/static/private`, which vitest cannot load, so a
 * module that imported it directly would be untestable — and this is the money
 * path, which is the last place to accept untested code. The route injects the
 * real client; the tests inject one that records call order.
 */
export interface BillingClient {
	pauseCollection(stripeSubscriptionId: string, resumesAtUnix: number): Promise<unknown>;
	cancelAtPeriodEnd(stripeSubscriptionId: string): Promise<unknown>;
	cancelNow(stripeSubscriptionId: string): Promise<unknown>;
}

export interface FulfilmentNotice {
	email: string;
	productName: string;
	variant: string | null;
	nextDeliveryDate: string;
}

export type DeliveryNotifier = (notice: FulfilmentNotice) => Promise<unknown>;

export interface SubscriptionRow {
	id: number;
	stripe_subscription_id: string | null;
	customer_email: string | null;
	product_id: number | null;
	frequency: string | null;
	status: string | null;
	stripe_price_id: string | null;
	current_period_end: string | null;
	cancel_at_period_end: number;
	variant: string | null;
	price_cents: number | null;
	shipping_name: string | null;
	shipping_address: string | null;
	next_delivery_date: string | null;
	last_fulfilled_at: string | null;
	last_skipped_at: string | null;
	last_skipped_cycle_end: string | null;
	cancel_reason: string | null;
	canceled_at: string | null;
	created_at: string | null;
}

export interface DeliveryContext {
	now: Date;
	billing?: BillingClient;
	notify?: DeliveryNotifier;
}

const CANCELED = 'canceled';

/* ------------------------------------------------------------- shared -- */

function readSubscription(db: Database.Database, id: number): SubscriptionRow | undefined {
	return db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as
		| SubscriptionRow
		| undefined;
}

/**
 * The row this action is allowed to act on, or the reason it is not.
 *
 * A canceled subscription is 409, not 404: the caller found the right thing and
 * it is in the wrong state, which is a different fix from a wrong id.
 */
function requireActionable(db: Database.Database, id: number): SubscriptionRow {
	const row = readSubscription(db, id);
	if (!row) throw new DeliveryError(404, 'id', 'Subscription not found');
	if (row.status === CANCELED) {
		throw new DeliveryError(409, 'status', 'This subscription is canceled.');
	}
	return row;
}

function audit(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	before: unknown,
	after: unknown,
	statusCode: number
): void {
	insertAuditRow(db, {
		keyId: meta.keyId,
		method: meta.method,
		path: meta.path,
		scopeUsed: meta.scopeUsed,
		targetTable: 'subscriptions',
		targetId: id,
		requestId: meta.requestId,
		statusCode,
		before,
		after
	});
}

/**
 * A write that asserts nothing moved underneath it.
 *
 * The `WHERE` repeats the values the decision was made from, mirroring the
 * inventory write at `api/checkout/+server.ts:24-48`. `IS` rather than `=` so a
 * NULL guard column compares as a value instead of swallowing the row. Zero rows
 * changed means a concurrent writer got there first, which must not be reported
 * as success.
 */
function applyGuarded(
	db: Database.Database,
	sql: string,
	params: unknown[],
	id: number
): SubscriptionRow {
	const changes = db.prepare(sql).run(...params).changes;
	if (changes !== 1) {
		throw new DeliveryError(
			409,
			'id',
			'This subscription changed while the request was in flight.'
		);
	}
	return readSubscription(db, id) as SubscriptionRow;
}

/**
 * The write that follows a SUCCESSFUL Stripe call, keyed on the id alone.
 *
 * This deliberately does NOT repeat the values the decision was made from. Once
 * billing has actually changed at Stripe, refusing the local write because the
 * row moved underneath leaves the two systems disagreeing and tells the operator
 * nothing happened when something did. The concrete path is not hypothetical:
 * `cancel --immediate` succeeds at Stripe, Stripe emits
 * `customer.subscription.deleted`, our own webhook sets `status = 'canceled'`,
 * and a guard on `status IS 'active'` would then match zero rows — stranding
 * `cancel_reason`, `canceled_at` and the cleared `next_delivery_date`, so the
 * subscription keeps a future delivery on the books for ever.
 *
 * Optimistic concurrency belongs on writes with no external side effect, which
 * is why `fulfil` and `reschedule` still use `applyGuarded`.
 */
function applyAfterBilling(
	db: Database.Database,
	sql: string,
	params: unknown[],
	id: number
): SubscriptionRow {
	db.prepare(sql).run(...params);
	return readSubscription(db, id) as SubscriptionRow;
}

/** Stripe's own failures are a 502, with the driver's text logged and never returned. */
async function callBilling<T>(label: string, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (err) {
		console.error(`billing call ${label} failed:`, err);
		throw new DeliveryError(
			502,
			'billing',
			'The billing provider refused the change. Nothing was changed.'
		);
	}
}

/* ------------------------------------------------------------- fulfil -- */

/**
 * The first date on or after `today` that still sits on the subscription's
 * cadence.
 *
 * Backfilling is the whole point of `delivered_on`, and a backfill far enough
 * back lands the NEXT delivery in the past too: a weekly delivery entered as
 * 2026-12-07 on 2026-12-16 computes 2026-12-14. The daily digest selects
 * `next_delivery_date <= today` and renders anything earlier as a red "OVERDUE"
 * line for ever, so the documented use case would have manufactured a permanent
 * false alarm. Rolling forward on the cadence — rather than clamping to today —
 * keeps a twice-weekly subscriber on Mondays and Fridays instead of moving their
 * rhythm to whatever day the operator happened to catch up on.
 *
 * Bounded: a monthly subscription backfilled from years ago must terminate, and
 * a date that cannot be advanced must not spin inside a request handler.
 */
const MAX_CADENCE_ROLLS = 400;

function rollForwardToFuture(
	candidate: string,
	frequency: string | null | undefined,
	today: string
): string {
	let next = candidate;
	for (let i = 0; i < MAX_CADENCE_ROLLS && next < today; i++) {
		next = nextDeliveryDate(next, frequency);
	}
	return next;
}

/**
 * Record a delivery and schedule the next one.
 *
 * `delivered_on` exists because deliveries get recorded late: Dec 7 and Dec 15
 * were both entered by hand after the fact. Without it, a day entered late
 * schedules the next delivery from the day it was TYPED, quietly pushing the
 * customer's whole schedule forward.
 */
export async function fulfilDelivery(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	body: Record<string, unknown>,
	ctx: DeliveryContext
): Promise<SubscriptionRow> {
	const today = deliveryDateFor(ctx.now);
	let deliveredOn = today;

	if (body.delivered_on !== undefined && body.delivered_on !== null) {
		if (typeof body.delivered_on !== 'string' || !isCalendarDate(body.delivered_on)) {
			throw new DeliveryError(422, 'delivered_on', 'delivered_on must be a YYYY-MM-DD date.');
		}
		// A delivery cannot have happened tomorrow. Permitting it would let a typo
		// move a real customer's schedule a month out with no trace of why.
		if (body.delivered_on > today) {
			throw new DeliveryError(422, 'delivered_on', 'delivered_on cannot be in the future.');
		}
		deliveredOn = body.delivered_on;
	}

	const apply = db.transaction((): { row: SubscriptionRow; productName: string } => {
		const before = requireActionable(db, id);

		// Recording the same day twice is a double-click, not two deliveries. The date
		// arithmetic is already idempotent, but the confirmation email and the audit
		// row are not: without this the customer is told twice that their coffee is on
		// its way. Same shape as the skip guard, for the same reason.
		if (before.last_fulfilled_at === deliveredOn) {
			throw new DeliveryError(
				409,
				'delivered_on',
				`A delivery is already recorded for ${deliveredOn}.`
			);
		}

		const next = rollForwardToFuture(
			nextDeliveryDate(deliveredOn, before.frequency),
			before.frequency,
			today
		);

		const row = applyGuarded(
			db,
			`UPDATE subscriptions SET last_fulfilled_at = ?, next_delivery_date = ?
			  WHERE id = ? AND status IS ? AND next_delivery_date IS ?`,
			[deliveredOn, next, id, before.status, before.next_delivery_date],
			id
		);

		const product = db.prepare('SELECT name FROM products WHERE id = ?').get(before.product_id) as
			| { name: string }
			| undefined;

		audit(db, meta, id, before, row, 200);
		return { row, productName: product?.name ?? 'Subscription Item' };
	});

	const { row, productName } = apply();

	// Best-effort, and deliberately outside the transaction: a mail server being
	// down is not a reason to refuse to record a delivery that physically happened.
	if (ctx.notify && row.customer_email) {
		try {
			await ctx.notify({
				email: row.customer_email,
				productName,
				variant: row.variant,
				nextDeliveryDate: row.next_delivery_date as string
			});
		} catch (err) {
			console.error(`fulfilment notice failed for subscription ${id}:`, err);
		}
	}

	return row;
}

/* --------------------------------------------------------------- skip -- */

/** One day past the cycle end, so the invoice for the skipped cycle is voided. */
const RESUME_GRACE_SECONDS = 86_400;

/**
 * Skip one cycle: void the next invoice and move the delivery date forward.
 *
 * This is the 48 g/day fix. A weekly subscriber who is away does not want to pay
 * for coffee nobody drinks, and the only alternative today is cancelling and
 * re-subscribing at a new price.
 */
export async function skipDelivery(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	_body: Record<string, unknown>,
	ctx: DeliveryContext
): Promise<SubscriptionRow> {
	const before = requireActionable(db, id);

	if (!before.stripe_subscription_id) {
		throw new DeliveryError(
			422,
			'stripe_subscription_id',
			'This subscription has no Stripe subscription to pause.'
		);
	}

	// `current_period_end` only moves when the cycle rolls over, so storing the one
	// that was skipped is an exact "already skipped this cycle" test. A second skip
	// would otherwise void two invoices and advance the schedule twice.
	if (
		before.last_skipped_cycle_end !== null &&
		before.last_skipped_cycle_end === before.current_period_end
	) {
		throw new DeliveryError(409, 'skip', 'This billing cycle has already been skipped.');
	}

	const cycleEndMs = before.current_period_end ? Date.parse(before.current_period_end) : NaN;
	if (Number.isNaN(cycleEndMs)) {
		throw new DeliveryError(
			422,
			'current_period_end',
			'This subscription has no usable billing period to skip.'
		);
	}
	// A STALE period end is worse than a missing one. `resumes_at` derived from it
	// lands in the past, so Stripe either refuses the pause or resumes it
	// immediately — while we would have recorded a skip that never happened and,
	// through the duplicate guard below, made the cycle unskippable. The webhook is
	// the only writer of this column and it has been behind before.
	if (cycleEndMs <= ctx.now.getTime()) {
		throw new DeliveryError(
			422,
			'current_period_end',
			'This subscription\u2019s billing period has already ended; it cannot be skipped until the next one is known.'
		);
	}

	const billing = ctx.billing;
	if (!billing) throw new DeliveryError(500, 'billing', 'No billing client was supplied.');

	const resumesAt = Math.floor(cycleEndMs / 1000) + RESUME_GRACE_SECONDS;
	await callBilling('pauseCollection', () =>
		billing.pauseCollection(before.stripe_subscription_id as string, resumesAt)
	);

	const skippedOn = deliveryDateFor(ctx.now);
	const anchor = before.next_delivery_date ?? skippedOn;
	// The BILLING cycle, not the delivery cadence. See `nextBillingCycleDate`:
	// twice_weekly bills weekly at double quantity, so advancing by the delivery
	// cadence would void a week of billing and skip only one of that week's two
	// deliveries.
	const next = nextBillingCycleDate(anchor, before.frequency);

	const apply = db.transaction((): SubscriptionRow => {
		const row = applyAfterBilling(
			db,
			`UPDATE subscriptions
			    SET next_delivery_date = ?, last_skipped_at = ?, last_skipped_cycle_end = ?
			  WHERE id = ?`,
			[next, skippedOn, before.current_period_end, id],
			id
		);
		audit(db, meta, id, before, row, 200);
		return row;
	});

	return apply();
}

/* --------------------------------------------------------- reschedule -- */

/** Move the next delivery. Billing is untouched — this is a logistics change. */
export function rescheduleDelivery(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	body: Record<string, unknown>,
	ctx: DeliveryContext
): SubscriptionRow {
	const requested = body.next_delivery_date;
	if (typeof requested !== 'string' || !isCalendarDate(requested)) {
		throw new DeliveryError(
			422,
			'next_delivery_date',
			'next_delivery_date must be a YYYY-MM-DD date.'
		);
	}
	// Today is fine — a same-day delivery is ordinary. Yesterday is not: a past
	// delivery date makes the subscription permanently overdue in the daily digest.
	if (isBeforeTodayChicago(requested, ctx.now)) {
		throw new DeliveryError(422, 'next_delivery_date', 'next_delivery_date cannot be in the past.');
	}

	const apply = db.transaction((): SubscriptionRow => {
		const before = requireActionable(db, id);
		const row = applyGuarded(
			db,
			`UPDATE subscriptions SET next_delivery_date = ?
			  WHERE id = ? AND status IS ? AND next_delivery_date IS ?`,
			[requested, id, before.status, before.next_delivery_date],
			id
		);
		audit(db, meta, id, before, row, 200);
		return row;
	});

	return apply();
}

/* ------------------------------------------------------------- cancel -- */

/**
 * Cancel a subscription. A reason is required and is stored.
 *
 * The DEFAULT is at period end, because the customer has already paid for the
 * cycle they are in and cancelling mid-cycle takes away coffee they bought.
 * `immediate: true` is the exception an operator needs for fraud or a customer
 * who asks for it outright, and it also clears the delivery date — a canceled
 * subscription with a future delivery on the books shows up in the digest for
 * ever.
 */
export async function cancelSubscription(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	body: Record<string, unknown>,
	ctx: DeliveryContext
): Promise<SubscriptionRow> {
	const rawReason = body.reason;
	if (typeof rawReason !== 'string' || rawReason.trim().length === 0) {
		throw new DeliveryError(400, 'reason', 'A cancellation reason is required.');
	}
	const reason = rawReason.trim();
	if (reason.length > MAX_CANCEL_REASON_LENGTH) {
		throw new DeliveryError(
			400,
			'reason',
			`A cancellation reason must be at most ${MAX_CANCEL_REASON_LENGTH} characters.`
		);
	}

	const immediate = body.immediate === true;
	const before = requireActionable(db, id);

	if (before.cancel_at_period_end === 1 && !immediate) {
		throw new DeliveryError(
			409,
			'cancel_at_period_end',
			'This subscription is already set to cancel at period end.'
		);
	}

	const stripeId = before.stripe_subscription_id;
	if (!stripeId && !immediate) {
		throw new DeliveryError(
			422,
			'stripe_subscription_id',
			'There is no Stripe subscription to cancel at period end; pass immediate to cancel it locally.'
		);
	}

	const billing = ctx.billing;
	if (!billing) throw new DeliveryError(500, 'billing', 'No billing client was supplied.');

	// A subscription that never reached Stripe has nothing to cancel there, and
	// calling with a null id would be a 400 from Stripe reported as our 502.
	if (stripeId) {
		await callBilling(immediate ? 'cancelNow' : 'cancelAtPeriodEnd', () =>
			immediate ? billing.cancelNow(stripeId) : billing.cancelAtPeriodEnd(stripeId)
		);
	}

	const canceledOn = deliveryDateFor(ctx.now);

	const apply = db.transaction((): SubscriptionRow => {
		const row = immediate
			? applyAfterBilling(
					db,
					`UPDATE subscriptions
					    SET status = ?, cancel_reason = ?, canceled_at = ?, next_delivery_date = NULL,
					        cancel_at_period_end = 1
					  WHERE id = ?`,
					[CANCELED, reason, canceledOn, id],
					id
				)
			: applyAfterBilling(
					db,
					`UPDATE subscriptions SET cancel_at_period_end = 1, cancel_reason = ?
					  WHERE id = ?`,
					[reason, id],
					id
				);
		audit(db, meta, id, before, row, 200);
		return row;
	});

	return apply();
}

/* ----------------------------------------------------------- registry -- */

/**
 * The only actions the route will dispatch, and the scope each one costs.
 *
 * Frozen and explicit for the same reason the resource registries are: a route
 * that derives a handler from the URL will one day derive one nobody meant to
 * expose. Anything not named here 404s.
 *
 * SCOPES, and why they are not all `deliveries:write`: `skip` and `cancel` reach
 * into Stripe and change what the customer is charged, so they cost `subs:write`.
 * A delivery operator — Caleb's "muse", eventually — can be given
 * `deliveries:write` to record and move deliveries without any power over billing.
 */
export const DELIVERY_ACTIONS = Object.freeze({
	fulfil: Object.freeze({
		scope: 'deliveries:write',
		money: false,
		run: fulfilDelivery
	}),
	skip: Object.freeze({
		scope: 'subs:write',
		// Reaches Stripe and changes what the customer is charged, so it is budgeted
		// out of the tight money bucket (10/min) rather than the ordinary one
		// (120/min). No legitimate caller pauses billing ten times a minute, and a
		// compromised key should not be able to issue 120 pauses in one.
		money: true,
		run: skipDelivery
	}),
	reschedule: Object.freeze({
		scope: 'deliveries:write',
		money: false,
		run: async (
			db: Database.Database,
			meta: WriteMeta,
			id: number,
			body: Record<string, unknown>,
			ctx: DeliveryContext
		) => rescheduleDelivery(db, meta, id, body, ctx)
	}),
	cancel: Object.freeze({
		scope: 'subs:write',
		money: true,
		run: cancelSubscription
	})
});

export type DeliveryAction = keyof typeof DELIVERY_ACTIONS;

/** The action, or null — never a lookup on a raw URL segment. */
export function getDeliveryAction(name: string): (typeof DELIVERY_ACTIONS)[DeliveryAction] | null {
	return Object.prototype.hasOwnProperty.call(DELIVERY_ACTIONS, name)
		? DELIVERY_ACTIONS[name as DeliveryAction]
		: null;
}
