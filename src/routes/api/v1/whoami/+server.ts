import { getDb } from '$lib/server/db';
import { authorize, apiSuccess, apiFailure, newRequestId, NO_SCOPE } from '$lib/server/apiauth';

/**
 * Identity echo for the Operator API.
 *
 * Deliberately the first endpoint: it is the canary for every PR that follows.
 * It requires a valid key but NO scope, so it answers exactly one question —
 * "is this key working, and what is it allowed to do?" — without being able to
 * read or change anything. That makes it the right thing to hand someone who is
 * setting a key up, and the right probe after every deploy.
 */
export async function GET({ request, url }) {
	const requestId = newRequestId();
	const db = getDb();

	// NO_SCOPE, not null: a falsy scope used to mean "skip authorization", which is
	// a fail-open shape waiting for a route to pass an undefined lookup.
	// `method`/`path` are supplied so REFUSALS are audited — a revoked key being
	// replayed should leave evidence.
	const auth = authorize(db, request.headers.get('authorization'), NO_SCOPE, {
		method: 'GET',
		path: url.pathname
	});
	if (!auth.ok) {
		return apiFailure(auth, requestId);
	}

	// Deliberately NOT audited on success. `recordAudit` takes the SQLite write
	// lock, and `web` and `admin` share one database file — auditing every
	// authenticated READ at up to 120/min per key would reinstate exactly the
	// contention that coalescing `last_used_at` was added to avoid, and grow a table
	// with no retention policy. Mutations are audited; successful reads are not.

	return apiSuccess(
		{
			id: auth.key.id,
			name: auth.key.name,
			prefix: auth.key.prefix,
			scopes: auth.key.scopes,
			parent_key_id: auth.key.parentKeyId,
			status: auth.key.status,
			expires_at: auth.key.expiresAt,
			last_used_at: auth.key.lastUsedAt,
			created_at: auth.key.createdAt
		},
		requestId
	);
}
