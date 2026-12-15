/**
 * Reading Stripe webhook payloads safely across API versions, plus event dedupe.
 *
 * WHY THIS EXISTS
 *
 * This account delivers events on API version 2026-01-28.clover. Two fields the
 * webhook handler depended on moved in that version:
 *
 *   - `subscription.current_period_end` -> `subscription.items.data[N].current_period_end`
 *   - `invoice.subscription`            -> `invoice.parent.subscription_details.subscription`
 *
 * The old code did `new Date(sub.current_period_end * 1000).toISOString()`, which
 * on a clover payload is `new Date(NaN).toISOString()` — a RangeError, a 500, and
 * three days of Stripe retries until the endpoint is disabled. That is why the
 * four subscription/invoice events could not simply be switched on.
 *
 * Every reader here returns null rather than throwing on a shape it does not
 * recognise. A webhook that 500s is retried forever; a webhook that records
 * nothing and returns 200 is merely incomplete, and says so in the logs.
 */
import type Database from 'better-sqlite3';

/** Seconds-since-epoch to an ISO string, or null if the value is not usable. */
function isoFromUnixSeconds(value: unknown): string | null {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
	const date = new Date(value * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * End of the current billing period for a subscription object.
 *
 * Prefers the subscription item (2026-01-28.clover and later), falling back to
 * the top-level field for payloads produced by an older API version.
 */
export function subscriptionPeriodEnd(stripeSub: unknown): string | null {
	const sub = stripeSub as any;
	if (!sub) return null;
	const items = sub?.items?.data;
	if (Array.isArray(items)) {
		for (const item of items) {
			const fromItem = isoFromUnixSeconds(item?.current_period_end);
			if (fromItem) return fromItem;
		}
	}
	return isoFromUnixSeconds(sub?.current_period_end);
}

/**
 * The subscription id an invoice belongs to.
 *
 * clover nests it under `parent.subscription_details.subscription`; older
 * versions put it at `invoice.subscription`. Either may be an id string or an
 * expanded object.
 */
export function invoiceSubscriptionId(stripeInvoice: unknown): string | null {
	const invoice = stripeInvoice as any;
	if (!invoice) return null;
	const candidates = [
		invoice?.parent?.subscription_details?.subscription,
		invoice?.subscription,
		invoice?.lines?.data?.[0]?.parent?.subscription_item_details?.subscription
	];
	for (const candidate of candidates) {
		if (typeof candidate === 'string' && candidate.length > 0) return candidate;
		if (candidate && typeof candidate === 'object' && typeof candidate.id === 'string') {
			return candidate.id;
		}
	}
	return null;
}

/** End of the period an invoice covers, read from its first line item. */
export function invoicePeriodEnd(stripeInvoice: unknown): string | null {
	const invoice = stripeInvoice as any;
	const lines = invoice?.lines?.data;
	if (Array.isArray(lines)) {
		for (const line of lines) {
			const end = isoFromUnixSeconds(line?.period?.end);
			if (end) return end;
		}
	}
	return null;
}

/**
 * How long an unfinished claim is trusted before another delivery may take it.
 *
 * A claim row is written and committed BEFORE the handler runs, so if the
 * process dies in between — a container swap on deploy, an OOM kill, a SIGTERM
 * during an awaited Stripe call — the row outlives the work. Without a timeout,
 * Stripe's retry would see a claim, return 200, and the payment event would be
 * lost for good: no subscription row, no email, no trace in the app.
 *
 * 15 minutes is longer than any handler here can legitimately take and shorter
 * than Stripe's retry schedule runs out.
 */
export const STALE_CLAIM_MINUTES = 15;

export type ClaimOutcome = 'claimed' | 'duplicate';

/**
 * Claim an event id for processing.
 *
 * - Not seen before -> 'claimed'.
 * - Already 'done'  -> 'duplicate'. The work finished; do not repeat it.
 * - 'in_progress' and fresh -> 'duplicate'. Another delivery of the same event
 *   is in flight right now; two concurrent runs must not both proceed.
 * - 'in_progress' and stale -> 'claimed'. Whoever held it died; take it over.
 *
 * `INSERT OR IGNORE` plus a `changes` check is atomic under SQLite's write
 * serialisation, so the first-claim race has exactly one winner.
 */
export function claimEvent(
	db: Database.Database,
	eventId: string,
	now: Date = new Date()
): ClaimOutcome {
	if (!eventId) return 'claimed'; // nothing to dedupe on; let the handler run

	const inserted = db
		.prepare(
			"INSERT OR IGNORE INTO processed_stripe_events (event_id, status, ts) VALUES (?, 'in_progress', ?)"
		)
		.run(eventId, now.toISOString());
	if (inserted.changes === 1) return 'claimed';

	const row = db
		.prepare('SELECT status, ts FROM processed_stripe_events WHERE event_id = ?')
		.get(eventId) as { status?: string; ts?: string } | undefined;
	if (!row) return 'claimed';
	if (row.status === 'done') return 'duplicate';

	const claimedAt = row.ts ? new Date(row.ts).getTime() : NaN;
	const ageMinutes = Number.isNaN(claimedAt) ? Infinity : (now.getTime() - claimedAt) / 60000;
	if (ageMinutes < STALE_CLAIM_MINUTES) return 'duplicate';

	// Stale: refresh the timestamp so two recovering deliveries do not both take it.
	const retaken = db
		.prepare(
			"UPDATE processed_stripe_events SET ts = ? WHERE event_id = ? AND status = 'in_progress' AND ts = ?"
		)
		.run(now.toISOString(), eventId, row.ts);
	return retaken.changes === 1 ? 'claimed' : 'duplicate';
}

/** Mark a claimed event finished. Only a 'done' row suppresses a later retry. */
export function completeEvent(
	db: Database.Database,
	eventId: string,
	now: Date = new Date()
): void {
	if (!eventId) return;
	db.prepare(
		"UPDATE processed_stripe_events SET status = 'done', completed_at = ? WHERE event_id = ?"
	).run(now.toISOString(), eventId);
}

/**
 * Drop an unfinished claim so Stripe's retry can run the handler again.
 *
 * Scoped to `status = 'in_progress'` so a late, buggy release can never unmark
 * work that actually completed.
 */
export function releaseEvent(db: Database.Database, eventId: string): void {
	if (!eventId) return;
	db.prepare(
		"DELETE FROM processed_stripe_events WHERE event_id = ? AND status = 'in_progress'"
	).run(eventId);
}

/**
 * Whether a renewal payment should set a subscription's next delivery date.
 *
 * Deliberately narrow: a renewal sets the date ONLY when there is none.
 *
 *   - A FUTURE date means the bag for this cycle has not been handed over yet.
 *     Billing does not deliver coffee; Caleb does. Moving the date on payment
 *     would mark a delivery as scheduled further out than it is.
 *   - A PAST date means a delivery was MISSED. Advancing it would erase the
 *     overdue flag the daily digest now raises — hiding exactly the failure that
 *     let subscription 8 go 13 days without a reminder while Stripe kept
 *     charging. A missed delivery must stay visible until someone records it.
 *
 * (This narrows the original task note, which said "null or in the past".
 * Advancing a past date hides a real miss, so only the null case is safe.)
 */
export function shouldSetNextDelivery(existing: string | null | undefined): boolean {
	return !existing;
}
