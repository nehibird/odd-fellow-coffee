/**
 * Authentication, authorization, rate limiting and auditing for `/api/v1`.
 *
 * The logic lives here rather than in the route files so vitest can reach it —
 * `vitest.config.ts` only collects `src/lib/server/**`. Routes stay thin.
 *
 * 401 AND 403 ARE DELIBERATELY DISTINCT. 401 means "I do not know you": no
 * credentials, a malformed token, an unknown secret, a revoked or expired key.
 * 403 means "I know exactly who you are and you may not do this". Collapsing them
 * — which is a common shortcut — makes a scope misconfiguration indistinguishable
 * from an auth outage, and it is the difference between "fix the key" and "grant
 * the scope" when Caleb calls.
 *
 * A wrong secret and an unknown prefix both answer `invalid_key`, because
 * `verifyKey` deliberately does not distinguish them either.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { verifyKey, hasScope, isValidScope, rootKeyId, type ApiKey } from './apikeys';
import { createRateLimiter, type RateLimiter } from './ratelimit';

/** Ordinary endpoints. Generous: this is abuse control, not quota. */
export const API_RATE_LIMIT_PER_MIN = 120;
/** Money endpoints. Tight on purpose — no legitimate caller charges 10x a minute. */
export const MONEY_RATE_LIMIT_PER_MIN = 10;

/**
 * Pass this when an endpoint needs a valid key but NO permission (whoami).
 *
 * It is a sentinel rather than `null` because the old signature treated ANY
 * falsy value as "no scope required". A route written as
 * `authorize(db, h, SCOPE_FOR[resource])` whose lookup misses would have
 * performed no authorization at all — a key holding only `products:read` would
 * have passed the guard on a price-write endpoint, silently, with nothing thrown
 * and nothing logged. Anything that is neither this sentinel nor a declared scope
 * is now a programmer error and throws.
 */
export const NO_SCOPE = '\u0000no-scope' as const;

export interface ApiLimiters {
	api: RateLimiter;
	money: RateLimiter;
	/** Coalesces refusal audit rows — see `authorize`. */
	refusalAudit: RateLimiter;
}

/**
 * At most one audit row per key per refusal reason per this many minutes.
 * A revoked key presented 50,000 times should leave evidence, not 50,000 rows and
 * 50,000 write-lock acquisitions.
 */
const REFUSAL_AUDIT_COALESCE_MINUTES = 5;

/** A fresh set of limiters. Tests get their own; production shares one module-level set. */
export function createApiLimiters(): ApiLimiters {
	return {
		api: createRateLimiter({ limit: API_RATE_LIMIT_PER_MIN, windowMs: 60_000 }),
		money: createRateLimiter({ limit: MONEY_RATE_LIMIT_PER_MIN, windowMs: 60_000 }),
		refusalAudit: createRateLimiter({
			limit: 1,
			windowMs: REFUSAL_AUDIT_COALESCE_MINUTES * 60_000
		})
	};
}

const defaultLimiters = createApiLimiters();

export type AuthFailureCode =
	| 'missing_credentials'
	| 'invalid_key'
	| 'revoked_key'
	| 'expired_key'
	| 'insufficient_scope'
	| 'rate_limited';

export type AuthOutcome =
	| { ok: true; key: ApiKey }
	| {
			ok: false;
			status: 401 | 403 | 429;
			code: AuthFailureCode;
			message: string;
			retryAfterSecs?: number;
			/** Present whenever the secret was proven, so a refusal can be attributed. */
			keyId?: number;
	  };

/** Extract the token from an `Authorization: Bearer <token>` header. */
export function parseBearer(header: string | null | undefined): string | null {
	if (typeof header !== 'string') return null;
	const match = header.match(/^\s*Bearer\s+(\S+)\s*$/i);
	return match ? match[1] : null;
}

export interface AuthorizeOptions {
	limiters?: ApiLimiters;
	now?: Date;
	/** Use the tighter money budget. */
	money?: boolean;
	/** Supply both to have refusals recorded in `api_key_audit`. */
	method?: string;
	path?: string;
}

/**
 * Authenticate, rate limit, then authorize.
 *
 * Order matters and is not arbitrary:
 *   1. VERIFY first, because the limiter is keyed on the key's id — there is
 *      nothing to count an unauthenticated request against. An anonymous flood is
 *      the reverse proxy's problem, and crucially it must not be able to drain a
 *      real key's allowance.
 *   2. COUNT before checking the scope, so a key fishing for endpoints it cannot
 *      use still burns its budget. Counting only successes would leave probing
 *      free.
 *   3. SCOPE last, so a 429 preempts a 403 — being over budget is the more
 *      actionable answer.
 */
/**
 * A scope that is neither the sentinel nor a declared scope is a bug in the
 * caller, not a request to skip authorization. Throwing is correct: a 500 is
 * vastly preferable to silently serving an unauthorized mutation. This also
 * catches a typo'd scope string, which would otherwise fail closed invisibly.
 */
export function assertKnownScope(scope: string): void {
	if (scope !== NO_SCOPE && !isValidScope(scope)) {
		throw new Error(`authorize() called with an unknown scope: ${JSON.stringify(scope)}`);
	}
}

export function authorize(
	db: Database.Database,
	authHeader: string | null | undefined,
	requiredScope: string,
	opts: AuthorizeOptions = {}
): AuthOutcome {
	const limiters = opts.limiters ?? defaultLimiters;
	const now = opts.now ?? new Date();

	// A scope that is neither the sentinel nor a declared scope is a bug in the
	// caller, not a request to skip authorization. Throwing is correct: a 500 is
	// vastly preferable to silently serving an unauthorized mutation. This also
	// catches a typo'd scope string, which would otherwise fail closed invisibly.
	assertKnownScope(requiredScope);

	/** Record a refusal once per key per reason per coalescing window. */
	const auditRefusal = (keyId: number, code: AuthFailureCode, status: number) => {
		if (!opts.method || !opts.path) return;
		if (!limiters.refusalAudit.hit(`${keyId}:${code}`, now).allowed) return;
		recordAudit(db, {
			keyId,
			method: opts.method,
			path: opts.path,
			scopeUsed: requiredScope === NO_SCOPE ? null : requiredScope,
			statusCode: status,
			after: { refused: code, coalesced_window_minutes: REFUSAL_AUDIT_COALESCE_MINUTES }
		});
	};

	const token = parseBearer(authHeader);
	if (!token) {
		return {
			ok: false,
			status: 401,
			code: 'missing_credentials',
			message: 'Authorization: Bearer <key> is required.'
		};
	}

	const verified = verifyKey(db, token, now);
	if (!verified.ok) {
		// Refusals where the secret WAS proven are attributable and worth recording:
		// a leaked key that keeps being used after revocation should leave evidence,
		// which was the whole argument for keeping 401 and 403 distinct.
		if (verified.reason === 'revoked') {
			if (verified.keyId) auditRefusal(verified.keyId, 'revoked_key', 401);
			return {
				ok: false,
				status: 401,
				code: 'revoked_key',
				message: 'This key was revoked.',
				keyId: verified.keyId
			};
		}
		if (verified.reason === 'expired') {
			if (verified.keyId) auditRefusal(verified.keyId, 'expired_key', 401);
			return {
				ok: false,
				status: 401,
				code: 'expired_key',
				message: 'This key has expired.',
				keyId: verified.keyId
			};
		}
		// 'malformed' and 'unknown' are answered identically: a caller learns nothing
		// about whether a prefix exists. Neither is audited — there is no key to
		// attribute it to, and an anonymous flood must not be able to grow the table.
		return { ok: false, status: 401, code: 'invalid_key', message: 'Invalid API key.' };
	}

	// The money bucket is keyed on the ROOT ancestor, not this key. A key holding
	// `keys:create` beside `charges:create` could otherwise mint N children — each a
	// legitimate strict subset of itself — and collect N times the charge allowance,
	// defeating the one limit protecting card-not-present charges with a feature
	// this same plan is building.
	const limiter = opts.money ? limiters.money : limiters.api;
	const bucket = opts.money ? String(rootKeyId(db, verified.key.id)) : String(verified.key.id);
	const limit = limiter.hit(bucket, now);
	if (!limit.allowed) {
		auditRefusal(verified.key.id, 'rate_limited', 429);
		return {
			ok: false,
			status: 429,
			code: 'rate_limited',
			message: 'Rate limit exceeded.',
			retryAfterSecs: limit.retryAfterSecs,
			keyId: verified.key.id
		};
	}

	if (requiredScope !== NO_SCOPE && !hasScope(verified.key, requiredScope)) {
		auditRefusal(verified.key.id, 'insufficient_scope', 403);
		// Names ONLY the scope that was required. Listing what the key does hold
		// would turn an error message into a capability disclosure.
		return {
			ok: false,
			status: 403,
			code: 'insufficient_scope',
			message: `This key does not have the required scope: ${requiredScope}`,
			keyId: verified.key.id
		};
	}

	return { ok: true, key: verified.key };
}

export interface AuditEntry {
	keyId: number | null;
	method: string;
	path: string;
	scopeUsed?: string | null;
	targetTable?: string | null;
	targetId?: string | number | null;
	requestId?: string | null;
	statusCode?: number | null;
	before?: unknown;
	after?: unknown;
}

/** JSON that cannot throw. Auditing must never be the reason a request fails. */
function safeJson(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	try {
		return JSON.stringify(value);
	} catch {
		return JSON.stringify({ unserialisable: true });
	}
}

/**
 * Write one audit row.
 *
 * Deliberately swallows its own failures. An audit write that throws would turn a
 * successful price change into a 500 and, worse, could make the caller retry a
 * mutation that already landed.
 */
/**
 * Insert one audit row, propagating any failure.
 *
 * For a MUTATION this is what callers want: run it inside the same
 * `db.transaction()` as the change so either both land or neither does. See
 * `catalog.ts`. `recordAudit` is the swallowing wrapper for read paths, where a
 * lost audit row must not turn a served request into a 500.
 */
export function insertAuditRow(db: Database.Database, entry: AuditEntry): void {
	db.prepare(
		`INSERT INTO api_key_audit
			   (key_id, method, path, scope_used, target_table, target_id, request_id, status_code, before_json, after_json)
			 VALUES (?,?,?,?,?,?,?,?,?,?)`
	).run(
		entry.keyId ?? null,
		entry.method,
		entry.path,
		entry.scopeUsed ?? null,
		entry.targetTable ?? null,
		entry.targetId === undefined || entry.targetId === null ? null : String(entry.targetId),
		entry.requestId ?? null,
		entry.statusCode ?? null,
		safeJson(entry.before),
		safeJson(entry.after)
	);
}

export function recordAudit(db: Database.Database, entry: AuditEntry): void {
	try {
		insertAuditRow(db, entry);
	} catch (err) {
		// Loud on purpose. The row is gone, so "who changed this price" is now
		// unanswerable from the table — the log line is the only remaining copy, and
		// it is serialised so it can be replayed. For MUTATIONS, PR4 onward should
		// write the audit row inside the same transaction as the change, so either
		// both land or neither does and there is nothing to swallow.
		console.error(
			'api_key_audit write FAILED — entry lost, recoverable only from this line:',
			safeJson(entry),
			err
		);
	}
}

export function newRequestId(): string {
	return randomUUID();
}

/** `{ ok, data, error }` envelope, per the project's API response convention. */
export function apiSuccess(data: unknown, requestId: string, status = 200): Response {
	return new Response(JSON.stringify({ ok: true, data, error: null }), {
		status,
		headers: {
			'content-type': 'application/json',
			'x-request-id': requestId,
			// Every response here is per-key. RFC 9111's Authorization heuristic keeps
			// SHARED caches out, but says nothing about private ones, and there is a
			// CDN in front of this origin with page rules that can change.
			'cache-control': 'no-store',
			vary: 'Authorization'
		}
	});
}

/**
 * Error envelope for any status. Carries a machine-readable `code` and a human
 * message, and never a SQL fragment, a stack trace or anything else from an
 * exception. Always sets `x-request-id`, which is also what the structural guard
 * in `hooks.server.ts` looks for.
 */
export function apiError(
	status: number,
	code: string,
	message: string,
	requestId: string,
	extraHeaders: Record<string, string> = {}
): Response {
	return new Response(JSON.stringify({ ok: false, data: null, error: { code, message } }), {
		status,
		headers: {
			'content-type': 'application/json',
			'x-request-id': requestId,
			'cache-control': 'no-store',
			vary: 'Authorization',
			...extraHeaders
		}
	});
}

/**
 * Error envelope. Carries a machine-readable `code` and a human message, and
 * never a SQL fragment, a stack trace or anything else from an exception.
 */
export function apiFailure(
	outcome: Extract<AuthOutcome, { ok: false }>,
	requestId: string
): Response {
	const headers: Record<string, string> = {
		'content-type': 'application/json',
		'x-request-id': requestId,
		'cache-control': 'no-store',
		vary: 'Authorization'
	};
	if (outcome.status === 429 && outcome.retryAfterSecs) {
		headers['retry-after'] = String(outcome.retryAfterSecs);
	}
	if (outcome.status === 401) {
		headers['www-authenticate'] = 'Bearer realm="odd-fellow-api"';
	}
	return new Response(
		JSON.stringify({
			ok: false,
			data: null,
			error: { code: outcome.code, message: outcome.message }
		}),
		{ status: outcome.status, headers }
	);
}

export const API_V1_PREFIX = '/api/v1';

/**
 * Statuses the SvelteKit router produces WITHOUT ever entering a handler.
 * A missing endpoint is "no such thing here", not "something served unguarded".
 */
const ROUTER_STATUSES = new Set([404, 405]);

/**
 * Did an `/api/v1` response bypass the guard?
 *
 * WHY A STRUCTURAL CHECK EXISTS AT ALL. Nothing in the type system or the test
 * setup requires a route handler to call `authorize`. `vitest.config.ts` collects
 * only `src/lib/server/**`, so route files are untested, and a new endpoint that
 * simply forgets the call is UNAUTHENTICATED with every gate still green. That is
 * not a hypothetical: this whole API is a series of PRs each adding routes.
 *
 * The signal is `x-request-id`, which `apiSuccess` and `apiFailure` always set and
 * nothing else does. A response without it did not come from the envelope, so it
 * did not come from a handler that went through `authorize`.
 *
 * This is a backstop, not the primary control — it catches the mistake rather than
 * preventing it. A route returning a non-envelope body on purpose (a file
 * download, say) would have to be excluded here deliberately.
 */
export function isUnguardedApiV1Response(
	pathname: string,
	response: { status: number; headers: Headers }
): boolean {
	const inScope = pathname === API_V1_PREFIX || pathname.startsWith(`${API_V1_PREFIX}/`);
	if (!inScope) return false;
	if (ROUTER_STATUSES.has(response.status)) return false;
	return !response.headers.has('x-request-id');
}

/**
 * What to serve instead. Fails CLOSED: a misconfigured endpoint returns nothing
 * about the resource it was supposed to guard, and says only that it is
 * misconfigured — a caller learns no more than that.
 */
export function unguardedApiV1Refusal(requestId: string): Response {
	return new Response(
		JSON.stringify({
			ok: false,
			data: null,
			error: {
				code: 'guard_missing',
				message: 'This endpoint is misconfigured and was not served.'
			}
		}),
		{
			status: 500,
			headers: {
				'content-type': 'application/json',
				'x-request-id': requestId,
				'cache-control': 'no-store',
				vary: 'Authorization'
			}
		}
	);
}

/**
 * How long audit rows are kept.
 *
 * Six months: long enough to answer "who changed this price" across a season of
 * trading and a tax quarter, short enough that an append-only table on a SQLite
 * file shared with the storefront does not grow without bound. The table had no
 * retention policy at all when it was introduced, which is a slow leak rather
 * than a bug — so the window is decided here rather than left to whoever notices
 * the file size first.
 */
export const AUDIT_RETENTION_DAYS = 180;

/**
 * Delete audit rows older than the retention window. Returns how many went.
 *
 * Note this deletes HISTORY, deliberately and on a schedule — it is not the
 * "never delete production rows" case, which is about live business records.
 */
/** Rows removed per statement, so one sweep cannot hold the write lock for long. */
const AUDIT_PRUNE_BATCH = 500;

/**
 * Delete audit rows older than the retention window. Returns how many went.
 *
 * TWO THINGS WERE WRONG HERE AND BOTH ARE WORTH NAMING.
 *
 * 1. FORMAT MISMATCH, which deleted up to a day too much. `api_key_audit.ts` is
 *    `DATETIME DEFAULT CURRENT_TIMESTAMP` and `recordAudit` never sets it, so real
 *    rows read `2026-12-15 23:10:34` — a SPACE at position 10. The cutoff was
 *    `toISOString()`, which has a `T` there. `' ' (0x20) < 'T' (0x54)`, so under a
 *    plain string comparison every row from the cutoff DAY sorted below the cutoff
 *    whatever its time, and rows well inside the window were deleted. The tests
 *    missed it because they inserted ISO-shaped timestamps, a format nothing in
 *    production writes — a check that could not fail. `datetime()` normalises both
 *    shapes, and the cutoff is rendered in the column's own format.
 *
 * 2. UNBOUNDED DELETE. One statement over a 180-day backlog holds the SQLite write
 *    lock while `web` and `admin` share the file; past better-sqlite3's 5s
 *    busy_timeout, concurrent checkout and reservation writes start failing with
 *    SQLITE_BUSY. Batched so the lock is released between chunks.
 *
 * This deletes HISTORY deliberately and on a schedule. It is not the "never delete
 * production rows" case, which is about live business records.
 */
export function pruneAuditLog(
	db: Database.Database,
	olderThanDays: number = AUDIT_RETENTION_DAYS,
	now: Date = new Date()
): number {
	const cutoffDate = new Date(now.getTime() - olderThanDays * 86_400_000);
	// 'YYYY-MM-DD HH:MM:SS' — the shape CURRENT_TIMESTAMP writes.
	const cutoff = cutoffDate.toISOString().slice(0, 19).replace('T', ' ');

	const statement = db.prepare(
		`DELETE FROM api_key_audit
		  WHERE rowid IN (
		        SELECT rowid FROM api_key_audit WHERE datetime(ts) < datetime(?) LIMIT ?
		      )`
	);

	let removed = 0;
	// Bounded so a pathological table cannot spin here inside a request handler.
	for (let batch = 0; batch < 1000; batch++) {
		const changes = statement.run(cutoff, AUDIT_PRUNE_BATCH).changes;
		removed += changes;
		if (changes < AUDIT_PRUNE_BATCH) break;
	}
	return removed;
}

export interface WriteContext {
	key: ApiKey;
	db: Database.Database;
	requestId: string;
}

export interface ScopedEvent {
	request: Request;
	url: URL;
	db: Database.Database;
}

/**
 * Run a handler ONLY after authorization has succeeded.
 *
 * This is the primary control the structural guard in `hooks.server.ts` is not.
 * That guard runs after `resolve()`, so for a mutation it withholds the RESPONSE
 * while the write has already landed — fine for reads, useless for writes. Here
 * the handler is literally unreachable until `authorize` returns ok, so there is
 * nothing to withhold and nothing to undo.
 *
 * EVERY write route must go through this. A route that calls `authorize` by hand
 * is one refactor away from someone moving the check below the mutation; a route
 * that forgets it entirely is caught by the hooks backstop only after the damage.
 *
 * A handler throw becomes a generic 500 envelope. The exception text is logged
 * with the request id and never returned — a SQL constraint message names columns
 * and values, which is exactly what an error body should not carry.
 */
export async function withScope(
	event: ScopedEvent,
	scope: string,
	handler: (ctx: WriteContext) => Promise<Response> | Response,
	opts: AuthorizeOptions = {}
): Promise<Response> {
	const requestId = newRequestId();

	// An undeclared scope is a programmer error and must surface as a framework
	// 500, never as a handled failure — checked FIRST, before anything touches the
	// database, so it cannot be confused with the case below.
	assertKnownScope(scope);

	let auth: AuthOutcome;
	try {
		auth = authorize(event.db, event.request.headers.get('authorization'), scope, {
			...opts,
			method: event.request.method,
			path: event.url.pathname
		});
	} catch (err) {
		// authorize runs a real query, and `web` and `admin` share the SQLite file, so
		// SQLITE_BUSY past the busy_timeout is an expected transient. Letting it
		// escape made the hooks backstop rewrite it to "this endpoint is
		// misconfigured" — a retryable lock conflict diagnosed as a permanent fault.
		console.error(`/api/v1 authorize failed [${requestId}] ${event.url.pathname}:`, err);
		return apiError(
			503,
			'temporarily_unavailable',
			'The service is briefly unavailable. Retry in a moment.',
			requestId,
			{ 'retry-after': '2' }
		);
	}

	if (!auth.ok) return apiFailure(auth, requestId);

	try {
		return await handler({ key: auth.key, db: event.db, requestId });
	} catch (err) {
		console.error(`/api/v1 handler failed [${requestId}] ${event.url.pathname}:`, err);
		return apiError(500, 'internal_error', 'The request could not be completed.', requestId);
	}
}

/**
 * Pre-resolve check for mutating `/api/v1` requests: refuse one that carries no
 * credentials at all before any handler runs.
 *
 * Cheap, and it means an entirely anonymous write never reaches application code.
 * It cannot check SCOPE — the hook does not know which the route needs — so it is
 * a floor, not the control. `withScope` is the control.
 */
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isAnonymousApiV1Write(
	pathname: string,
	method: string,
	authHeader: string | null
): boolean {
	const inScope = pathname === API_V1_PREFIX || pathname.startsWith(`${API_V1_PREFIX}/`);
	if (!inScope) return false;
	if (!MUTATING_METHODS.has(method.toUpperCase())) return false;
	return parseBearer(authHeader) === null;
}

/**
 * Parse a JSON request body, returning null for anything that is not a JSON
 * object: malformed JSON, a bare string or number, an array, or `null`.
 *
 * Writes take named columns, so an array or a scalar is never a valid body, and
 * letting one through would reach the validators as `body.name === undefined`
 * and surface as a confusing field error instead of "that is not a JSON object".
 */
export async function parseJsonBody(request: Request): Promise<Record<string, unknown> | null> {
	let raw: unknown;
	try {
		raw = await request.json();
	} catch {
		return null;
	}
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
	return raw as Record<string, unknown>;
}
