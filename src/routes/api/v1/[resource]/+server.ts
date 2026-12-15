import { getDb } from '$lib/server/db';
import {
	authorize,
	apiSuccess,
	apiFailure,
	apiError,
	newRequestId,
	NO_SCOPE
} from '$lib/server/apiauth';
import {
	getResource,
	listRows,
	parseLimit,
	isReadableSettingKey,
	MAX_PAGE_LIMIT
} from '$lib/server/resources';

/**
 * List a resource. One route for every readable resource, driven by the frozen
 * registry in `resources.ts`, so each one shares the same scope gate, column
 * allow-list and pagination rather than fourteen hand-written endpoints that can
 * each forget a control.
 *
 * `/api/v1/whoami` is a static route and still wins over this dynamic one.
 */
export async function GET({ request, url, params }) {
	const requestId = newRequestId();
	const db = getDb();

	const def = getResource(params.resource);

	// Authenticate FIRST, even for an unknown resource. Returning 404 before
	// checking credentials would let anyone enumerate which resources exist; this
	// way an anonymous caller gets 401 and learns nothing. When the resource is
	// unknown there is no scope to require, so the sentinel is used and the 404
	// comes after. One authorize call, so the rate limit is charged once.
	// SvelteKit serves HEAD from the GET export, so a refusal on HEAD would have
	// been recorded in api_key_audit as a GET. The audit table is the record of
	// record for "who touched this"; it should not quietly misreport the verb.
	const auth = authorize(db, request.headers.get('authorization'), def ? def.scope : NO_SCOPE, {
		method: request.method,
		path: url.pathname
	});
	if (!auth.ok) return apiFailure(auth, requestId);

	if (!def) {
		return apiError(404, 'unknown_resource', 'No such resource.', requestId);
	}

	const limit = parseLimit(url.searchParams.get('limit'));
	const { rows, nextCursor } = listRows(db, def, {
		limit,
		after: url.searchParams.get('after')
	});

	// site_settings is free-form key/value, so a column allow-list cannot protect
	// it — the risk is a future ROW. Credential-shaped keys are withheld here.
	// Filtering after pagination can return a short page; that is accepted
	// deliberately, because the alternative is leaking a key somebody stored there.
	const items =
		def.table === 'site_settings' ? rows.filter((r) => isReadableSettingKey(String(r.key))) : rows;

	return apiSuccess(
		{
			resource: params.resource,
			items,
			limit,
			max_limit: MAX_PAGE_LIMIT,
			next_cursor: nextCursor
		},
		requestId
	);
}
