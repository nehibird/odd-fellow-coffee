import { json, error } from '@sveltejs/kit';
import { getDb, getSetting } from '$lib/server/db';
import { sendOwnerDailyDigest, sendDeliveryDayReminder } from '$lib/server/email';
import { env } from '$env/dynamic/private';
import { isAuthenticated } from '$lib/server/auth';
import { pruneAuditLog } from '$lib/server/apiauth';
import { pruneIdempotencyKeys } from '$lib/server/idempotency';
import { todayInChicago, isBeforeTodayChicago, formatDigestDate } from '$lib/server/dates';

/**
 * Daily delivery digest endpoint.
 * Called by n8n cron or external scheduler.
 * Sends:
 *   1. Owner (Deborah) gets a digest of ALL deliveries due today
 *   2. Each customer with a delivery today gets a reminder email
 *
 * Auth: requires ?secret=<CRON_SECRET> query param to prevent abuse.
 * If CRON_SECRET is not set, falls back to admin cookie auth.
 */
export async function POST({ url, cookies }) {
	// Authenticate: either cron secret or admin session
	const secret = url.searchParams.get('secret');
	const cronSecret = env.CRON_SECRET;
	if (cronSecret && secret === cronSecret) {
		// Valid cron secret — proceed
	} else if (!isAuthenticated(cookies)) {
		throw error(401, 'Unauthorized');
	}

	const db = getDb();
	const now = new Date();

	// Piggyback the audit-log retention sweep on the only guaranteed-daily job.
	// Wrapped so a pruning failure can never take down the delivery digest, which
	// is the thing Deborah actually depends on. If the Operator API grows its own
	// scheduled work, this belongs there instead.
	try {
		const pruned = pruneAuditLog(db, undefined, now);
		if (pruned > 0) console.log(`api_key_audit: pruned ${pruned} rows past the retention window`);
	} catch (e) {
		console.error('api_key_audit prune failed (digest continues):', e);
	}

	// The idempotency sweep rides along for the same reason. `pruneIdempotencyKeys`
	// was written with a 7-day window and then never wired to anything, so keys were
	// honoured FOR EVER: reusing `nightly-invoice` a month later with a different
	// amount answered 422, and reusing it with the same body silently replayed a
	// month-old response instead of charging. A retention policy that exists only in
	// a comment is not a retention policy.
	try {
		const pruned = pruneIdempotencyKeys(db, now);
		if (pruned > 0)
			console.log(`idempotency_keys: pruned ${pruned} rows past the retention window`);
	} catch (e) {
		console.error('idempotency_keys prune failed (digest continues):', e);
	}
	// Chicago, not UTC. The container clock is UTC, so between 6pm and midnight CT
	// `new Date().toISOString()` is already tomorrow — the digest would skip a day
	// of deliveries and then report them as overdue.
	const today = todayInChicago(now);
	const todayFormatted = formatDigestDate(today);

	// Every active subscription due TODAY OR EARLIER.
	//
	// This was `= ?`. An exact match means a delivery that slips for any reason is
	// never mentioned again: subscription 8 came due 2026-12-02, was not fulfilled,
	// and no reminder was sent for the following 13 days while Stripe kept billing
	// weekly. An overdue delivery is the single most important thing this email can
	// say, so it is now `<= ?`, ordered oldest first.
	const dueSubs = db
		.prepare(
			`SELECT s.*, p.name as product_name FROM subscriptions s
		 LEFT JOIN products p ON p.id = s.product_id
		 WHERE s.status = 'active'
		   AND s.next_delivery_date IS NOT NULL
		   AND s.next_delivery_date <= ?
		 ORDER BY s.next_delivery_date ASC`
		)
		.all(today) as any[];

	if (dueSubs.length === 0) {
		return json({ ok: true, message: 'No deliveries today', sent: 0 });
	}

	let customerEmailsSent = 0;
	let ownerEmailSent = false;

	// The owner digest wants everything due or overdue. The CUSTOMER reminder must
	// not: `sendDeliveryDayReminder` says "your delivery is scheduled for today" and
	// "hand-delivered this evening", which is simply false for an overdue one, and
	// there is no per-day send guard on subscriptions. Widening the owner query to
	// `<= today` without this split would have mailed an overdue subscriber that
	// same untrue promise once a day, every day — 13 times over for subscription 8.
	const dueToday = dueSubs.filter((sub) => sub.next_delivery_date === today);

	// 1. Send customer delivery-day reminders — only for deliveries due TODAY.
	for (const sub of dueToday) {
		try {
			let parsedAddr = null;
			if (sub.shipping_address) {
				try {
					parsedAddr = JSON.parse(sub.shipping_address);
				} catch {
					/* ignore */
				}
			}
			await sendDeliveryDayReminder(
				sub.customer_email,
				sub.product_name || 'Coffee Subscription',
				sub.variant,
				sub.shipping_name ? 'local' : null,
				parsedAddr
			);
			customerEmailsSent++;
		} catch (e) {
			console.error(`Delivery reminder failed for ${sub.customer_email}:`, e);
		}
	}

	// 2. Send owner daily digest
	try {
		const ownerEmail = getSetting('owner_notification_email');
		if (ownerEmail) {
			const deliveries = dueSubs.map((sub) => {
				let parsedAddr = null;
				if (sub.shipping_address) {
					try {
						parsedAddr = JSON.parse(sub.shipping_address);
					} catch {
						/* ignore */
					}
				}
				return {
					customerEmail: sub.customer_email,
					shippingName: sub.shipping_name,
					productName: sub.product_name || 'Coffee Subscription',
					variant: sub.variant,
					frequency: sub.frequency,
					shippingAddress: parsedAddr,
					dueDate: sub.next_delivery_date,
					overdue: isBeforeTodayChicago(sub.next_delivery_date, now)
				};
			});
			await sendOwnerDailyDigest(ownerEmail, deliveries, todayFormatted);
			ownerEmailSent = true;
		}
	} catch (e) {
		console.error('Owner daily digest failed:', e);
	}

	return json({
		ok: true,
		date: today,
		deliveries: dueSubs.length,
		dueToday: dueToday.length,
		overdue: dueSubs.filter((s) => isBeforeTodayChicago(s.next_delivery_date, now)).length,
		customerEmailsSent,
		ownerEmailSent
	});
}
