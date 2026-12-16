import { getDb } from '$lib/server/db';
import { apiSuccess, apiError, withScope, NO_SCOPE } from '$lib/server/apiauth';
import { rejectWrite } from '$lib/server/catalog';
import { getDeliveryAction, type BillingClient } from '$lib/server/deliveries';
import { stripe } from '$lib/server/stripe';
import { sendSubscriptionFulfilled } from '$lib/server/email';
import { formatDeliveryDate } from '$lib/server/dates';

/**
 * Operator actions on one subscription: fulfil, skip, reschedule, cancel.
 *
 * `POST /api/v1/subscriptions/<id>/<action>`. The action comes from a frozen
 * registry (`DELIVERY_ACTIONS`), never from the URL segment itself, and each
 * action declares the scope it costs — `deliveries:write` for the logistics ones,
 * `subs:write` for the two that reach into Stripe and change what the customer
 * is charged.
 *
 * It lives under `[resource]` rather than a static `subscriptions/` directory so
 * that adding it cannot change how the already-shipped `/api/v1/subscriptions`
 * read endpoints resolve. Any other resource 404s.
 */
const ACTIONABLE_RESOURCE = 'subscriptions';

/** The Stripe surface `deliveries.ts` needs, and nothing else it could reach. */
const billing: BillingClient = {
	pauseCollection: (id, resumesAt) =>
		stripe.subscriptions.update(id, {
			// `void` rather than `keep_as_draft`: the skipped cycle must not be
			// collected later, which is the whole point of skipping it.
			pause_collection: { behavior: 'void', resumes_at: resumesAt }
		}),
	cancelAtPeriodEnd: (id) => stripe.subscriptions.update(id, { cancel_at_period_end: true }),
	cancelNow: (id) => stripe.subscriptions.cancel(id)
};

export async function POST({ request, url, params }) {
	const db = getDb();
	const action = params.resource === ACTIONABLE_RESOURCE ? getDeliveryAction(params.action) : null;

	// An unknown resource or action still authenticates first, then 404s: a caller
	// without a valid key must not be able to map which actions exist.
	return withScope(
		{ request, url, db },
		action ? action.scope : NO_SCOPE,
		async (ctx) => {
			if (!action) {
				return apiError(404, 'unknown_action', 'No such action.', ctx.requestId);
			}

			const id = Number(params.id);
			if (!Number.isInteger(id) || id <= 0) {
				return apiError(400, 'invalid_id', 'Record id must be a positive integer.', ctx.requestId);
			}

			// An action with no body is ordinary — fulfil and skip usually have none — so
			// an EMPTY body is an empty object, not a 400. Decided on the body itself
			// rather than on Content-Length: curl and undici both send `content-length: 0`,
			// but a bodyless POST over chunked encoding or HTTP/2 sends no such header at
			// all, and testing the header would have 400'd an ordinary fulfil from those
			// clients. A body that is present but is not a JSON object is still a 400.
			const raw = (await request.text()).trim();
			let body: Record<string, unknown> = {};
			if (raw.length > 0) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(raw);
				} catch {
					return apiError(
						400,
						'invalid_body',
						'Request body must be a JSON object.',
						ctx.requestId
					);
				}
				if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
					return apiError(
						400,
						'invalid_body',
						'Request body must be a JSON object.',
						ctx.requestId
					);
				}
				body = parsed as Record<string, unknown>;
			}

			const meta = {
				keyId: ctx.key.id,
				requestId: ctx.requestId,
				path: url.pathname,
				method: request.method,
				scopeUsed: action.scope,
				table: 'subscriptions',
				targetId: id
			};

			try {
				const item = await action.run(db, meta, id, body, {
					now: new Date(),
					billing,
					notify: async (notice) =>
						sendSubscriptionFulfilled(
							notice.email,
							notice.productName,
							notice.variant,
							formatDeliveryDate(notice.nextDeliveryDate)
						)
				});
				return apiSuccess(
					{ resource: ACTIONABLE_RESOURCE, action: params.action, item },
					ctx.requestId
				);
			} catch (err) {
				const refusal = rejectWrite(db, meta, err, ctx.requestId);
				if (refusal) return refusal;
				throw err;
			}
		},
		// The two actions that touch Stripe are budgeted out of the TIGHT money bucket
		// (10/min) rather than the ordinary one (120/min). No legitimate caller pauses
		// or cancels billing ten times a minute. An unknown action gets the ordinary
		// bucket — it cannot reach Stripe.
		{ money: action?.money ?? false }
	);
}
