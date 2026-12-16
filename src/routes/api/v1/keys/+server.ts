import { getDb } from '$lib/server/db';
import { apiSuccess, apiError, withScope, parseJsonBody } from '$lib/server/apiauth';
import { rejectWrite } from '$lib/server/catalog';
import { createDelegatedKey, listKeysForCaller } from '$lib/server/keymanagement';
import { parseLimit, MAX_PAGE_LIMIT } from '$lib/server/resources';
import {
	requireIdempotencyKey,
	canonicalRequestHash,
	claimIdempotencyKey,
	completeIdempotencyKey,
	releaseIdempotencyKey
} from '$lib/server/idempotency';

/**
 * `GET /api/v1/keys` — the caller's own key and everything descended from it.
 *
 * NOT every key in the system. A delegate that could enumerate the owner's keys
 * would learn every permission in the business and which key to steal for it.
 *
 * Routed through `withScope` even though it is a read. The handler needs no
 * protection from running early — there is nothing to undo — but `authorize`
 * issues real queries against a SQLite file shared with the `admin` service, and
 * calling it bare meant a SQLITE_BUSY past the busy_timeout escaped as a
 * framework 500 with no request id, which the structural guard then relabelled
 * "this endpoint is misconfigured". That is a retryable lock conflict reported as
 * a permanent fault. `withScope` answers 503 with Retry-After instead.
 */
export async function GET({ request, url }) {
	const db = getDb();

	return withScope({ request, url, db }, 'keys:read', async (ctx) => {
		const limit = parseLimit(url.searchParams.get('limit'));
		const { items, nextCursor } = listKeysForCaller(db, ctx.key, {
			limit,
			after: url.searchParams.get('after')
		});

		return apiSuccess(
			{ resource: 'keys', items, limit, max_limit: MAX_PAGE_LIMIT, next_cursor: nextCursor },
			ctx.requestId
		);
	});
}

/**
 * `POST /api/v1/keys` — delegate a subset of the caller's own access.
 *
 * The parent, the attribution and the scope ceiling come from the calling key,
 * never from the body, so there is nothing a request can nominate to escape its
 * own limits. The plaintext is in this one response and is stored nowhere — not
 * in the database, not in the audit log, not in the server log.
 *
 * `Idempotency-Key` is REQUIRED, as it is on the charge endpoints, and for a
 * sharper reason than money: if this response is lost in flight, a plain retry
 * mints a SECOND live key whose plaintext went with the lost response. The owner
 * is then holding a working credential they cannot recognise as orphaned, and the
 * revoke cascade does not help because it is a sibling, not a descendant.
 */
export async function POST({ request, url }) {
	const db = getDb();

	return withScope({ request, url, db }, 'keys:create', async (ctx) => {
		const body = await parseJsonBody(request);
		if (!body) {
			return apiError(400, 'invalid_body', 'Request body must be a JSON object.', ctx.requestId);
		}

		const meta = {
			keyId: ctx.key.id,
			requestId: ctx.requestId,
			path: url.pathname,
			method: request.method,
			scopeUsed: 'keys:create',
			table: 'api_keys',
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

		let claimed = false;
		try {
			const claim = claimIdempotencyKey(
				db,
				ctx.key.id,
				idempotencyKey,
				'/api/v1/keys',
				canonicalRequestHash(body)
			);
			if (claim.replay) {
				// NOTE: the stored response deliberately does NOT contain the plaintext —
				// see below. A replay therefore returns the key's identity and says the
				// secret is unavailable, which is the honest answer: it existed in one
				// response and that response is gone.
				return apiSuccess(claim.replay.body, ctx.requestId, claim.replay.statusCode);
			}
			claimed = true;

			const created = createDelegatedKey(db, meta, ctx.key, body);

			// Stored WITHOUT the plaintext. Writing it here would put the secret in the
			// database in cleartext for seven days, which is exactly what the rest of
			// this module exists to avoid — a replay is worth less than that.
			completeIdempotencyKey(db, ctx.key.id, idempotencyKey, 200, {
				resource: 'keys',
				key: created.key,
				api_key: null,
				api_key_notice:
					'This key was already created by an earlier request with this Idempotency-Key. The secret was shown only in that response and cannot be recovered — revoke this key and mint another if it was lost.'
			});

			return apiSuccess(
				{
					resource: 'keys',
					key: created.key,
					api_key: created.plaintext,
					api_key_notice:
						'This is the only time this value is shown. It is not stored anywhere and cannot be recovered — if it is lost, revoke the key and mint another.'
				},
				ctx.requestId,
				201
			);
		} catch (err) {
			if (claimed) releaseIdempotencyKey(db, ctx.key.id, idempotencyKey);
			const refusal = rejectWrite(db, meta, err, ctx.requestId);
			if (refusal) return refusal;
			throw err;
		}
	});
}
