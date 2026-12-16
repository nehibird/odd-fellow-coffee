import { getDb } from '$lib/server/db';
import { apiSuccess, apiError, withScope, NO_SCOPE } from '$lib/server/apiauth';
import { rejectWrite } from '$lib/server/catalog';
import { getChargeAction, type ChargeClient } from '$lib/server/charges';
import {
	requireIdempotencyKey,
	canonicalRequestHash,
	claimIdempotencyKey,
	completeIdempotencyKey,
	releaseIdempotencyKey
} from '$lib/server/idempotency';
import { stripe } from '$lib/server/stripe';

/**
 * `POST /api/v1/charges/{invoice,offsession,refund}` — the money endpoints.
 *
 * Every one requires an `Idempotency-Key`, and the flow around it is the reason
 * this route is not thin:
 *
 *   validate the key → hash the body → CLAIM the key → run the action →
 *   record the response against the key, or RELEASE it
 *
 * The claim happens before the action so two concurrent retries cannot both
 * charge; the release happens only when the action failed, and only ever frees a
 * claim that has no stored response. The same key is handed to Stripe as its own
 * idempotency key, which is what makes releasing safe: a retry after a Stripe
 * timeout returns Stripe's original object instead of creating a second charge.
 */

/**
 * The Stripe surface, adapted to the narrow interface `charges.ts` declares.
 *
 * An invoice is created, has one line item added, and is finalised, so the
 * customer gets a payable hosted page rather than a draft nobody can pay.
 */
const client: ChargeClient = {
	async createInvoice({ customerId, amountCents, currency, description, idempotencyKey }) {
		const invoice = await stripe.invoices.create(
			{
				customer: customerId,
				collection_method: 'send_invoice',
				days_until_due: 7,
				description: description ?? undefined,
				auto_advance: false
			},
			{ idempotencyKey: `${idempotencyKey}:invoice` }
		);
		await stripe.invoiceItems.create(
			{
				customer: customerId,
				invoice: invoice.id,
				amount: amountCents,
				currency,
				description: description ?? undefined
			},
			{ idempotencyKey: `${idempotencyKey}:item` }
		);
		const finalised = await stripe.invoices.finalizeInvoice(invoice.id as string, undefined, {
			idempotencyKey: `${idempotencyKey}:finalize`
		});
		return {
			id: finalised.id as string,
			status: finalised.status ?? 'open',
			hostedUrl: finalised.hosted_invoice_url ?? null
		};
	},

	async createOffSessionPayment({
		customerId,
		paymentMethodId,
		amountCents,
		currency,
		description,
		idempotencyKey
	}) {
		const intent = await stripe.paymentIntents.create(
			{
				customer: customerId,
				payment_method: paymentMethodId,
				amount: amountCents,
				currency,
				description: description ?? undefined,
				// The mandate this depends on was captured at checkout. Stripe refuses
				// the charge if the method cannot be used without the customer present,
				// which is the behaviour we want rather than a silent fallback.
				off_session: true,
				confirm: true
			},
			{ idempotencyKey }
		);
		return { id: intent.id, status: intent.status };
	},

	async refund({ paymentIntentId, amountCents, reason, idempotencyKey }) {
		const refund = await stripe.refunds.create(
			{
				payment_intent: paymentIntentId,
				...(amountCents === null ? {} : { amount: amountCents }),
				...(reason === null ? {} : { metadata: { reason } })
			},
			{ idempotencyKey }
		);
		return {
			id: refund.id,
			status: refund.status ?? 'pending',
			amountCents: refund.amount
		};
	}
};

export async function POST({ request, url, params }) {
	const db = getDb();
	const action = getChargeAction(params.action);

	// An unknown action still authenticates first, then 404s: a caller without a
	// valid key must not be able to map which money endpoints exist.
	return withScope(
		{ request, url, db },
		action ? action.scope : NO_SCOPE,
		async (ctx) => {
			if (!action) {
				return apiError(404, 'unknown_action', 'No such charge action.', ctx.requestId);
			}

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
				table: 'api_charges',
				targetId: null
			};

			let idempotencyKey: string;
			try {
				idempotencyKey = requireIdempotencyKey(request.headers.get('idempotency-key'));
			} catch (err) {
				const refusal = rejectWrite(db, meta, err, ctx.requestId);
				if (refusal) return refusal;
				throw err;
			}

			// Claimed BEFORE the action runs. Two concurrent retries would otherwise
			// both find no stored response and both charge.
			let claimed = false;
			try {
				const claim = claimIdempotencyKey(
					db,
					ctx.key.id,
					idempotencyKey,
					`/api/v1/charges/${params.action}`,
					canonicalRequestHash(body)
				);
				if (claim.replay) {
					// The ORIGINAL response, verbatim. A retry is indistinguishable from
					// the first success, which is the entire point.
					return apiSuccess(claim.replay.body, ctx.requestId, claim.replay.statusCode);
				}
				claimed = true;

				const item = await action.run(db, meta, body, {
					now: new Date(),
					client,
					idempotencyKey,
					// Stored INSIDE the settle transaction, so the charge record and the
					// replayable response commit together. Storing it afterwards left a
					// window where a crash between the two stranded the claim with a NULL
					// response, and every retry then answered 409 "still in progress"
					// until the 7-day prune — the caller could never learn the outcome
					// and could never reuse the key.
					completeKey: (charge) =>
						completeIdempotencyKey(db, ctx.key.id, idempotencyKey, 200, {
							action: params.action,
							charge
						})
				});

				return apiSuccess({ action: params.action, charge: item }, ctx.requestId);
			} catch (err) {
				// Free the key so the caller can retry with it. Safe because Stripe holds
				// the same key: a retry after a provider timeout returns Stripe's original
				// object rather than creating a second charge. releaseIdempotencyKey
				// refuses to free a claim that already has a stored response.
				if (claimed) releaseIdempotencyKey(db, ctx.key.id, idempotencyKey);
				const refusal = rejectWrite(db, meta, err, ctx.requestId);
				if (refusal) return refusal;
				throw err;
			}
		},
		// Every charge action draws on the tight money budget.
		{ money: action?.money ?? false }
	);
}
