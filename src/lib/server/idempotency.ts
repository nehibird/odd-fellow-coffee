/**
 * Idempotency for the money endpoints.
 *
 * `Idempotency-Key` is REQUIRED on every charge and refund. A retry after a
 * timeout is the normal case, not the exceptional one: the caller cannot tell a
 * lost response from a request that never arrived, and without this the only
 * safe behaviour available to them would be to never retry a charge.
 *
 * THREE PROPERTIES, each of which exists because its absence is a double charge:
 *
 * 1. **The same key with the same request replays the ORIGINAL response.** Not a
 *    fresh charge, and not a 409 — the caller gets exactly what the first attempt
 *    returned, so a retry is indistinguishable from success.
 * 2. **The same key with a DIFFERENT request is refused.** A client that retries
 *    with an edited amount must not be answered with the old response (it would
 *    believe the new amount was charged) and must not be charged the new amount
 *    either (the key says "this is the same operation"). The only correct answer
 *    is to refuse.
 * 3. **A key is CLAIMED before the work starts, not after it finishes.** Two
 *    concurrent retries would otherwise both find no stored response and both
 *    charge. The claim is the row itself, inserted with a NULL response; the
 *    primary key makes the second insert fail, which is how the race is detected
 *    rather than hoped about. This mirrors the claim in `stripeEvents.ts`.
 *
 * The key is also passed through to Stripe as its own idempotency key, so even a
 * crash between our claim and our record leaves Stripe holding the dedup.
 */

import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { ValidationError } from './validators';

/** Carries an HTTP status and the offending field, like every other validator here. */
export class IdempotencyError extends ValidationError {}

/**
 * Long enough for a UUID or a ULID with room to spare, short enough that it
 * cannot be used to bloat a primary key index.
 */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/**
 * How long a key is honoured. Stripe's own window is 24 hours; this is longer on
 * purpose, because the thing being prevented is a duplicate charge and a stale
 * row costs nothing but a few bytes.
 */
export const IDEMPOTENCY_RETENTION_DAYS = 7;

const PRUNE_BATCH = 500;

/** The header, or a 400 explaining what is missing. */
export function requireIdempotencyKey(header: string | null | undefined): string {
	const key = (header ?? '').trim();
	if (key.length === 0) {
		throw new IdempotencyError(
			400,
			'Idempotency-Key',
			'An Idempotency-Key header is required on this endpoint.'
		);
	}
	if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
		throw new IdempotencyError(
			400,
			'Idempotency-Key',
			`An Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`
		);
	}
	return key;
}

/**
 * A hash of the request that does not depend on key order.
 *
 * JSON object key order is not meaningful, so `{a:1,b:2}` and `{b:2,a:1}` are the
 * same request and must hash the same — otherwise an ordinary client library that
 * serialises differently on a retry would be refused. ARRAY order IS meaningful
 * and is preserved.
 *
 * Types are encoded, not coerced: `"500"` and `500` hash differently. This is
 * money, and two callers disagreeing about the type of an amount must not be able
 * to collide onto one stored response.
 */
export function canonicalRequestHash(body: unknown): string {
	return createHash('sha256').update(canonicalise(body), 'utf8').digest('hex');
}

function canonicalise(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return `[${value.map(canonicalise).join(',')}]`;
	switch (typeof value) {
		case 'object': {
			const entries = Object.entries(value as Record<string, unknown>)
				.filter(([, v]) => v !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([k, v]) => `${JSON.stringify(k)}:${canonicalise(v)}`);
			return `{${entries.join(',')}}`;
		}
		case 'string':
			return `s${JSON.stringify(value)}`;
		case 'number':
			return `n${value}`;
		case 'boolean':
			return `b${value}`;
		default:
			return 'u';
	}
}

export interface ReplayedResponse {
	statusCode: number;
	body: unknown;
}

export interface IdempotencyClaim {
	/** The original response to return verbatim, or null when the caller should proceed. */
	replay: ReplayedResponse | null;
}

interface KeyRow {
	endpoint: string | null;
	request_hash: string | null;
	response_json: string | null;
	status_code: number | null;
}

/**
 * Take the key, or hand back the original response.
 *
 * Returns `{replay: null}` when the caller owns the operation and must go on to
 * call `completeIdempotencyKey` (or `releaseIdempotencyKey` if it fails before
 * any external side effect).
 */
export function claimIdempotencyKey(
	db: Database.Database,
	apiKeyId: number,
	key: string,
	endpoint: string,
	requestHash: string
): IdempotencyClaim {
	const claim = db.transaction((): IdempotencyClaim => {
		const existing = db
			.prepare(
				'SELECT endpoint, request_hash, response_json, status_code FROM idempotency_keys WHERE api_key_id = ? AND key = ?'
			)
			.get(apiKeyId, key) as KeyRow | undefined;

		if (existing) {
			// Endpoint first: reusing a key across endpoints is a client bug worth
			// naming precisely, and it would otherwise report as a body mismatch.
			if (existing.endpoint !== endpoint) {
				throw new IdempotencyError(
					422,
					'Idempotency-Key',
					'This Idempotency-Key was already used on a different endpoint.'
				);
			}
			if (existing.request_hash !== requestHash) {
				throw new IdempotencyError(
					422,
					'Idempotency-Key',
					'This Idempotency-Key was already used with a different request body.'
				);
			}
			if (existing.response_json === null || existing.status_code === null) {
				// Claimed but not finished. Answering 200 here would report a charge that
				// may not have happened; charging again would duplicate it.
				throw new IdempotencyError(
					409,
					'Idempotency-Key',
					'A request with this Idempotency-Key is still in progress. Retry shortly.'
				);
			}
			return {
				replay: {
					statusCode: existing.status_code,
					body: JSON.parse(existing.response_json)
				}
			};
		}

		db.prepare(
			`INSERT INTO idempotency_keys (api_key_id, key, endpoint, request_hash, response_json, status_code)
			 VALUES (?,?,?,?,NULL,NULL)`
		).run(apiKeyId, key, endpoint, requestHash);
		return { replay: null };
	});

	return claim();
}

/** Record the response this key now answers with, for ever. */
export function completeIdempotencyKey(
	db: Database.Database,
	apiKeyId: number,
	key: string,
	statusCode: number,
	body: unknown
): void {
	const changes = db
		.prepare(
			`UPDATE idempotency_keys SET response_json = ?, status_code = ?
		  WHERE api_key_id = ? AND key = ?`
		)
		.run(JSON.stringify(body), statusCode, apiKeyId, key).changes;

	// A blind UPDATE here is a silent dedup hole: if the row was pruned, or was
	// never claimed, nothing is stored, the caller believes its response is
	// recorded for replay, and the next retry with that key RE-RUNS the charge.
	// Loud is better.
	if (changes !== 1) {
		throw new IdempotencyError(
			500,
			'Idempotency-Key',
			'The idempotency record could not be stored.'
		);
	}
}

/**
 * Release a claim that produced no external side effect, so the caller can retry
 * with the same key.
 *
 * Guarded on `response_json IS NULL`: releasing a COMPLETED claim would delete
 * the record that prevents a double charge, which is the single worst thing this
 * module could do. A validation failure before Stripe is reached is the case this
 * exists for — otherwise one typo would burn the key permanently.
 */
export function releaseIdempotencyKey(db: Database.Database, apiKeyId: number, key: string): void {
	db.prepare(
		'DELETE FROM idempotency_keys WHERE api_key_id = ? AND key = ? AND response_json IS NULL'
	).run(apiKeyId, key);
}

/** Drop keys past the retention window. Bounded, like the audit prune. */
export function pruneIdempotencyKeys(db: Database.Database, now: Date = new Date()): number {
	const cutoff = new Date(now.getTime() - IDEMPOTENCY_RETENTION_DAYS * 86_400_000)
		.toISOString()
		.slice(0, 19)
		.replace('T', ' ');

	const statement = db.prepare(
		`DELETE FROM idempotency_keys
		  WHERE rowid IN (
		        SELECT rowid FROM idempotency_keys WHERE datetime(created_at) < datetime(?) LIMIT ?
		      )`
	);

	let removed = 0;
	for (let batch = 0; batch < 1000; batch++) {
		const changes = statement.run(cutoff, PRUNE_BATCH).changes;
		removed += changes;
		if (changes < PRUNE_BATCH) break;
	}
	return removed;
}
