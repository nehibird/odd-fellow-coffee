import { getDb } from '$lib/server/db';
import { apiSuccess, apiError, withScope } from '$lib/server/apiauth';
import { rejectWrite } from '$lib/server/catalog';
import { revokeKeyForCaller } from '$lib/server/keymanagement';

/**
 * `DELETE /api/v1/keys/<id>` — revoke a key in the caller's subtree, cascading.
 *
 * Costs `keys:create` rather than a scope of its own: the frozen scope list has
 * no `keys:revoke`, and the power to mint a delegate is the natural place to put
 * the power to take it back.
 *
 * A key outside the caller's subtree answers 404, not 403 — a 403 would confirm
 * that the id exists, and key ids are small sequential integers.
 */
export async function DELETE({ request, url, params }) {
	const db = getDb();

	return withScope({ request, url, db }, 'keys:create', async (ctx) => {
		const id = Number(params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return apiError(400, 'invalid_id', 'Key id must be a positive integer.', ctx.requestId);
		}

		const meta = {
			keyId: ctx.key.id,
			requestId: ctx.requestId,
			path: url.pathname,
			method: request.method,
			scopeUsed: 'keys:create',
			table: 'api_keys',
			targetId: id
		};

		try {
			const result = revokeKeyForCaller(db, meta, ctx.key, id);
			return apiSuccess(
				{ resource: 'keys', key: result.key, revoked: result.revoked },
				ctx.requestId
			);
		} catch (err) {
			const refusal = rejectWrite(db, meta, err, ctx.requestId);
			if (refusal) return refusal;
			throw err;
		}
	});
}
