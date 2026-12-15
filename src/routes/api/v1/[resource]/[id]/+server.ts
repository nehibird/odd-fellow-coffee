import { getDb } from '$lib/server/db';
import {
	authorize,
	apiSuccess,
	apiFailure,
	apiError,
	newRequestId,
	NO_SCOPE
} from '$lib/server/apiauth';
import { getResource, getRow, isReadableSettingKey } from '$lib/server/resources';

/** Fetch one record. Same registry, same gate, same column allow-list as the list route. */
export async function GET({ request, url, params }) {
	const requestId = newRequestId();
	const db = getDb();

	const def = getResource(params.resource);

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

	const row = getRow(db, def, params.id);

	// A withheld setting answers 404, not 403: confirming that a key exists but is
	// hidden is itself information about what is stored there.
	const withheld = def.table === 'site_settings' && !isReadableSettingKey(params.id);
	if (!row || withheld) {
		return apiError(404, 'not_found', 'No such record.', requestId);
	}

	return apiSuccess({ resource: params.resource, item: row }, requestId);
}
