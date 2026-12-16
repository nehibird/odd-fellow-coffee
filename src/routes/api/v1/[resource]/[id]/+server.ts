import { getDb } from '$lib/server/db';
import {
	authorize,
	apiSuccess,
	apiFailure,
	apiError,
	newRequestId,
	NO_SCOPE,
	withScope,
	parseJsonBody
} from '$lib/server/apiauth';
import { getWriter, rejectWrite } from '$lib/server/catalog';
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

/**
 * Partially update one record. Omitted columns keep their current value — see
 * `mergeProductPatch`. Authorization happens in `withScope`, before the handler
 * can run, so no write here is reachable without its scope.
 */
export async function PATCH({ request, url, params }) {
	const db = getDb();
	const writer = getWriter(params.resource);

	return withScope({ request, url, db }, writer ? writer.scope : NO_SCOPE, async (ctx) => {
		if (!writer) return apiError(404, 'unknown_resource', 'No such resource.', ctx.requestId);
		if (!writer.update) {
			return apiError(
				405,
				'method_not_allowed',
				`${params.resource} records cannot be patched individually.`,
				ctx.requestId
			);
		}

		const id = Number(params.id);
		if (!Number.isInteger(id) || id <= 0) {
			return apiError(400, 'invalid_id', 'Record id must be a positive integer.', ctx.requestId);
		}

		const body = await parseJsonBody(request);
		if (!body) {
			return apiError(400, 'invalid_body', 'Request body must be a JSON object.', ctx.requestId);
		}

		const meta = {
			keyId: ctx.key.id,
			requestId: ctx.requestId,
			path: url.pathname,
			method: request.method,
			scopeUsed: writer.scope,
			table: writer.table,
			targetId: id
		};

		try {
			const item = writer.update(db, meta, id, body);
			return apiSuccess({ resource: params.resource, item }, ctx.requestId);
		} catch (err) {
			const refusal = rejectWrite(db, meta, err, ctx.requestId);
			if (refusal) return refusal;
			throw err;
		}
	});
}
