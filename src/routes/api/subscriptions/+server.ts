import { json, error } from '@sveltejs/kit';
import { getDb } from '$lib/server/db';
import { isValidEmail } from '$lib/server/validation';

/**
 * ⚠️ THIS ENDPOINT AUTHENTICATES ON AN EMAIL ADDRESS, WHICH IS NOT A SECRET.
 *
 * Anyone who knows a customer's email can call it. `shipping_address` has been
 * removed from the projection for exactly that reason: a home address is not
 * something to hand out to whoever can guess an email, and the customer already
 * knows their own. The remaining fields say what the subscription IS, which is the
 * legitimate purpose, and leak nothing a stranger can act on.
 *
 * An operator who genuinely needs the address reads it through
 * `GET /api/v1/subscriptions` with a scoped API key.
 */
export async function GET({ url }) {
	const email = url.searchParams.get('email');
	if (!email) throw error(400, 'email required');
	if (!isValidEmail(email)) throw error(400, 'Invalid email format');

	const db = getDb();
	const subs = db
		.prepare(
			`SELECT s.id, s.frequency, s.status, s.current_period_end, s.cancel_at_period_end,
		        s.variant, s.price_cents, s.shipping_name,
		        p.name as product_name
		 FROM subscriptions s
		 LEFT JOIN products p ON p.id = s.product_id
		 WHERE s.customer_email = ? AND s.status != 'canceled'
		 ORDER BY s.created_at DESC`
		)
		.all(email);
	return json(subs);
}

/**
 * Self-service pause / resume / cancel is DISABLED.
 *
 * These handlers authorised on `(subscriptionId, customer_email)`. Neither value
 * is secret: an email is not a credential, and `subscriptions.id` is a small
 * sequential integer, so the pair is guessable for any known customer and was
 * harvestable in bulk the moment a read API existed. The CSRF hook does not help —
 * it only rejects a MISMATCHED Origin, and a request with no Origin header at all
 * (curl) passes straight through.
 *
 * That meant anyone could pause billing on, or cancel, somebody else's
 * subscription. With one real subscriber today that is a small blast radius; it
 * does not stay small.
 *
 * Disabled rather than patched, because "no self-serve cancellation" is already a
 * settled decision for this business, and because the honest fix needs a real
 * per-subscription credential — a signed manage-token emailed at signup, or a
 * Stripe billing-portal session — which is its own piece of work with its own
 * customer-facing flow, not something to bolt onto a read-only PR.
 *
 * Until then a customer asks, and the owner acts through the admin or the API.
 */
const SELF_SERVICE_DISABLED =
	'Subscription changes are handled personally — please reply to your confirmation email or contact us and we will take care of it.';

export async function PATCH() {
	throw error(403, SELF_SERVICE_DISABLED);
}

export async function DELETE() {
	throw error(403, SELF_SERVICE_DISABLED);
}
