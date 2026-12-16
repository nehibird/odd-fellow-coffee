/**
 * Key management and delegation for the operator API.
 *
 * The minting, subset and cascade mechanics already live in `apikeys.ts`. What
 * this module adds is the AUTHORIZATION around them, which is a different
 * question: not "is this a valid delegation" but "is this caller allowed to see
 * or touch this key at all".
 *
 * TWO PROPERTIES, neither of which existed before:
 *
 * 1. **A caller sees only its own subtree.** `listKeys` returns every key in the
 *    system with its scopes attached — handed to a delegate, that is a map of
 *    every permission in the business and which key to steal for it. A caller now
 *    sees itself and its descendants, never its parent and never a sibling.
 * 2. **A caller may revoke only within its own subtree.** Otherwise the first
 *    delegate with `keys:create` could revoke the owner's key, locking the owner
 *    out of their own shop with a single call.
 *
 * Anything outside the subtree answers **404, not 403**. A 403 would confirm that
 * a key id exists, and since ids are small sequential integers that is a free
 * enumeration of how many keys the business has.
 *
 * `DELETE` costs `keys:create` rather than a scope of its own, because the frozen
 * scope list has no `keys:revoke` and the power to mint a delegate is the natural
 * place to put the power to take it back.
 */

import type Database from 'better-sqlite3';
import { insertAuditRow } from './apiauth';
import { ValidationError } from './validators';
import {
	mintDelegatedKey,
	revokeKey,
	normalizeScopes,
	isValidScope,
	SCOPES,
	type ApiKey
} from './apikeys';
import { DEFAULT_PAGE_LIMIT } from './resources';
import type { WriteMeta } from './catalog';

/** Carries an HTTP status and the offending field, like every other validator here. */
export class KeyError extends ValidationError {}

export const MAX_KEY_NAME_LENGTH = 100;
/** There are only 20 scopes in existence; anything beyond that is noise. */
export const MAX_SCOPES_PER_KEY = SCOPES.length;
/** How many invalid scopes a refusal message will quote back. */
const MAX_NAMED_BAD_SCOPES = 5;

/**
 * Fields that are DERIVED from the caller and must never be taken from a body.
 *
 * Refused rather than ignored. Silently dropping `parent_key_id` would leave the
 * caller believing they had minted an unparented root key, and they would hand
 * out something that does not do what they were told it does.
 */
const DERIVED_FIELDS = ['parent_key_id', 'created_by_key_id', 'owner_user_id', 'status'] as const;

/** What a key looks like over the wire. Never the hash, never the secret. */
export interface ApiKeyView {
	id: number;
	prefix: string;
	name: string;
	scopes: string[];
	parent_key_id: number | null;
	status: string;
	expires_at: string | null;
	last_used_at: string | null;
	created_at: string | null;
}

/**
 * One row-to-view conversion, used by all three endpoints.
 *
 * It was three inline copies, which is three places for the hash to creep back
 * into a response. The columns are listed once, here, and `key_hash` is not among
 * them.
 */
function rowToView(row: Record<string, unknown>): ApiKeyView {
	return {
		id: Number(row.id),
		prefix: String(row.prefix),
		name: String(row.name),
		scopes: parseScopes(row.scopes),
		parent_key_id: row.parent_key_id === null ? null : Number(row.parent_key_id),
		status: String(row.status),
		expires_at: (row.expires_at as string | null) ?? null,
		last_used_at: (row.last_used_at as string | null) ?? null,
		created_at: (row.created_at as string | null) ?? null
	};
}

/** The columns a view needs. Never `key_hash`. */
const VIEW_COLUMNS =
	'id, prefix, name, scopes, parent_key_id, status, expires_at, last_used_at, created_at';

function audit(
	db: Database.Database,
	meta: WriteMeta,
	targetId: number,
	before: unknown,
	after: unknown,
	statusCode: number
): void {
	insertAuditRow(db, {
		keyId: meta.keyId,
		method: meta.method,
		path: meta.path,
		scopeUsed: meta.scopeUsed,
		targetTable: 'api_keys',
		targetId,
		requestId: meta.requestId,
		statusCode,
		before,
		after
	});
}

/* ------------------------------------------------------------ subtree -- */

/**
 * The ONE definition of "descended from this key", as a SQL fragment.
 *
 * `UNION` over `id` alone, which is the shape `revokeKey` already uses: a cycle in
 * `parent_key_id` revisits an id that is already in the result, `UNION` dedupes
 * it, and the recursion terminates. This matters because the sibling CTE in
 * `rootKeyId` projected `depth` as well, which made every revisit of a cycled row
 * DISTINCT so `UNION` never deduped and the query never finished. A termination
 * claim does not transfer between CTEs — this one is safe because of what it
 * projects, not because another one nearby is.
 *
 * It is a shared fragment rather than two queries because the first version had a
 * bounded walk for membership and an unbounded CTE for listing, which DISAGREED:
 * past 64 links `GET /api/v1/keys` listed a descendant that `DELETE` then called
 * "No such key". Revocation already cascades by this same rule, so membership,
 * listing and the cascade now cannot drift apart.
 */
const DESCENDANTS_OF = `
	WITH RECURSIVE descendants(id) AS (
	  SELECT id FROM api_keys WHERE id = ?
	  UNION
	  SELECT k.id FROM api_keys k JOIN descendants d ON k.parent_key_id = d.id
	)
	SELECT id FROM descendants`;

/** Whether `candidateId` is the caller or one of its descendants. */
export function isInCallerSubtree(
	db: Database.Database,
	candidateId: number,
	callerId: number
): boolean {
	if (candidateId === callerId) return true;
	const row = db
		.prepare(`SELECT 1 AS hit FROM (${DESCENDANTS_OF}) WHERE id = ?`)
		.get(callerId, candidateId) as { hit: number } | undefined;
	return row !== undefined;
}

/**
 * The caller's own key and everything descended from it.
 *
 * The recursive CTE here is the SAME shape as `revokeKey`'s — it projects only
 * `id` and uses `UNION`, so a cycle collapses to an already-seen row and the
 * recursion terminates. That is stated rather than assumed, because the one in
 * `rootKeyId` that projected an extra column did NOT terminate.
 */
export interface KeyPage {
	items: ApiKeyView[];
	/** Pass back as `?after=` for the next page; null when the page is the last. */
	nextCursor: string | null;
}

/**
 * The caller's own key and everything descended from it, one page at a time.
 *
 * Paginated like every other list endpoint, and for a concrete reason: nothing
 * caps delegation BREADTH, so a key holding `keys:create` can mint at the
 * ordinary 120/min rate indefinitely. An unbounded list would then serialise an
 * ever-larger JSON body off the SQLite file the storefront also writes to.
 * Keyset, not offset, so a key minted mid-walk cannot shift a page.
 */
export function listKeysForCaller(
	db: Database.Database,
	caller: ApiKey,
	opts: { limit?: number; after?: string | null } = {}
): KeyPage {
	const limit = opts.limit ?? DEFAULT_PAGE_LIMIT;
	const after = opts.after ? Number(opts.after) : 0;
	const cursor = Number.isInteger(after) && after > 0 ? after : 0;

	const rows = db
		.prepare(
			`SELECT ${VIEW_COLUMNS}
			   FROM api_keys
			  WHERE id IN (${DESCENDANTS_OF})
			    AND id > ?
			  ORDER BY id
			  LIMIT ?`
		)
		.all(caller.id, cursor, limit + 1) as Array<Record<string, unknown>>;

	const page = rows.slice(0, limit).map(rowToView);
	const nextCursor = rows.length > limit ? String(page[page.length - 1].id) : null;
	return { items: page, nextCursor };
}

/** A corrupt scopes blob lists nothing rather than throwing a 500 at the reader. */
function parseScopes(raw: unknown): string[] {
	try {
		const parsed = JSON.parse(String(raw ?? '[]'));
		return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
	} catch {
		return [];
	}
}

/* ------------------------------------------------------------- create -- */

export interface CreatedKey {
	key: ApiKeyView;
	/** Returned exactly ONCE, in the create response, and stored nowhere. */
	plaintext: string;
}

/**
 * Mint a delegated key on behalf of the caller.
 *
 * The parent, the attribution and the scope ceiling all come from the caller's
 * verified key, never from the body — `mintDelegatedKey` exists for that reason.
 * The strict-subset and expiry-clamp checks live in `mintKey` and are allowed to
 * throw; they are translated to 422 here so the caller gets a usable message
 * instead of a 500.
 */
export function createDelegatedKey(
	db: Database.Database,
	meta: WriteMeta,
	caller: ApiKey,
	body: Record<string, unknown>,
	opts: { now?: Date } = {}
): CreatedKey {
	for (const field of DERIVED_FIELDS) {
		if (Object.prototype.hasOwnProperty.call(body, field)) {
			throw new KeyError(
				422,
				field,
				`${field} is derived from the calling key and cannot be set on a request.`
			);
		}
	}

	const rawName = body.name;
	if (typeof rawName !== 'string' || rawName.trim().length === 0) {
		throw new KeyError(422, 'name', 'A key name is required.');
	}
	const name = rawName.trim();
	if (name.length > MAX_KEY_NAME_LENGTH) {
		throw new KeyError(
			422,
			'name',
			`A key name must be at most ${MAX_KEY_NAME_LENGTH} characters.`
		);
	}

	if (!Array.isArray(body.scopes)) {
		throw new KeyError(422, 'scopes', 'scopes must be an array.');
	}
	// A cap, because the refusal MESSAGE is written verbatim into
	// `api_key_audit.after_json` by `rejectWrite`. Without one, a caller holding
	// `keys:create` could push most of adapter-node's 512KB body limit of
	// attacker-chosen text into the audit table on every request, 120 times a
	// minute, against the database the storefront writes checkout rows to.
	if (body.scopes.length > MAX_SCOPES_PER_KEY) {
		throw new KeyError(422, 'scopes', `A key may be granted at most ${MAX_SCOPES_PER_KEY} scopes.`);
	}
	const unknown = body.scopes.filter((s) => !isValidScope(s));
	if (unknown.length > 0) {
		// Only the first few are named, and each is truncated, for the same reason.
		const named = unknown
			.slice(0, MAX_NAMED_BAD_SCOPES)
			.map((s) => JSON.stringify(String(s).slice(0, 40)))
			.join(', ');
		const more =
			unknown.length > MAX_NAMED_BAD_SCOPES
				? ` (and ${unknown.length - MAX_NAMED_BAD_SCOPES} more)`
				: '';
		throw new KeyError(
			422,
			'scopes',
			`Unknown scope(s): ${named}${more}. Valid scopes: ${SCOPES.join(', ')}`
		);
	}
	// WRAPPED, not pre-checked. `normalizeScopes` throws a plain Error for an empty
	// list — and would for any rule added to it later — which would have escaped as
	// a 500 on a request whose fault is entirely the caller's. Catching it here
	// means every rule that function enforces, present and future, answers 422.
	let scopes: string[];
	try {
		scopes = normalizeScopes(body.scopes);
	} catch (err) {
		throw new KeyError(422, 'scopes', (err as Error).message);
	}

	let expiresAt: string | undefined;
	if (body.expires_at !== undefined && body.expires_at !== null) {
		if (typeof body.expires_at !== 'string' || Number.isNaN(Date.parse(body.expires_at))) {
			// Refused rather than ignored: `new Date('never').getTime()` is NaN and
			// `NaN <= now` is false, which would mint a PERMANENT key while the caller
			// believed it expired.
			throw new KeyError(422, 'expires_at', 'expires_at must be a parseable date.');
		}
		// And it must be in the future. A past expiry otherwise returned 201 with a
		// plaintext that `verifyKey` rejects as expired on its very first use — a
		// credential born dead, and the caller has no way to tell from the response.
		if (Date.parse(body.expires_at) <= (opts.now ?? new Date()).getTime()) {
			throw new KeyError(422, 'expires_at', 'expires_at must be in the future.');
		}
		expiresAt = body.expires_at;
	}

	const create = db.transaction((): CreatedKey => {
		let minted: { plaintext: string; prefix: string; id: number };
		try {
			minted = mintDelegatedKey(db, caller, { name, scopes, expiresAt });
		} catch (err) {
			// mintKey throws plain Errors for the delegation rules. Those are the
			// caller's fault, not ours, so they become a 422 with the reason — but the
			// FIELD has to match the actual problem, because that is what an automated
			// client branches on. Labelling "chain would exceed the maximum depth" as a
			// scopes problem sends the caller to fix the wrong thing.
			throw new KeyError(422, fieldForMintFailure((err as Error).message), (err as Error).message);
		}

		const row = db
			.prepare(`SELECT ${VIEW_COLUMNS} FROM api_keys WHERE id = ?`)
			.get(minted.id) as Record<string, unknown>;
		const view = rowToView(row);

		// NOTE WHAT IS AUDITED: the view, which carries the lookup PREFIX and never
		// the secret. The prefix is not sensitive — it is the public half, and
		// recording it is what makes "which key did this" answerable later. The
		// plaintext is returned to the caller and written nowhere, here or anywhere.
		// 201, because that is what the caller receives. The audit table is the
		// record of record for "who minted this key"; a row claiming 200 would be
		// describing a response that was never sent.
		audit(db, meta, view.id, null, view, 201);
		return { key: view, plaintext: minted.plaintext };
	});

	return create();
}

/**
 * Which request field a `mintKey` failure is actually about.
 *
 * Message matching, which is ugly, and the alternative was typed errors
 * throughout `apikeys.ts` — a change to code three PRs of live behaviour depend
 * on. The messages are ours and are covered by tests, and the fallback is the
 * scope ceiling, which is the most common cause.
 */
function fieldForMintFailure(message: string): string {
	// ORDER MATTERS, and the first version had it wrong: `assertSubset` throws
	// "scopes exceed parent key: …", which contains "parent key", so a plain
	// substring ladder labelled the single most common refusal — asking for more
	// than you hold — as a problem with the PARENT. The scope ceiling is checked
	// first for that reason.
	if (message.includes('scopes exceed')) return 'scopes';
	if (message.includes('depth') || message.includes('parent key')) return 'parent_key_id';
	return 'scopes';
}

/* ------------------------------------------------------------- revoke -- */

/**
 * Revoke a key in the caller's subtree, cascading to its descendants.
 *
 * Idempotent: revoking an already-revoked key reports zero changes rather than
 * failing, because a retry after a lost response must not look like an error.
 */
export function revokeKeyForCaller(
	db: Database.Database,
	meta: WriteMeta,
	caller: ApiKey,
	id: number
): { revoked: number; key: ApiKeyView | null } {
	const revokeIt = db.transaction((): { revoked: number; key: ApiKeyView | null } => {
		const before = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as
			| Record<string, unknown>
			| undefined;

		// Missing and out-of-subtree answer the SAME 404 on purpose. A 403 here would
		// confirm the id exists, and ids are small sequential integers.
		if (!before || !isInCallerSubtree(db, id, caller.id)) {
			throw new KeyError(404, 'id', 'No such key.');
		}

		const revoked = revokeKey(db, id);

		const after = db.prepare(`SELECT ${VIEW_COLUMNS} FROM api_keys WHERE id = ?`).get(id) as Record<
			string,
			unknown
		>;
		const view = rowToView(after);

		audit(db, meta, id, { status: String(before.status) }, { status: view.status, revoked }, 200);
		return { revoked, key: view };
	});

	return revokeIt();
}
