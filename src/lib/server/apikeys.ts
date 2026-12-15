/**
 * API keys for the Operator API.
 *
 * DESIGN NOTES
 *
 * Scopes, not roles. A key carries an explicit list of permissions, and a key may
 * mint a CHILD key whose scopes are a strict subset of its own. That is how Caleb
 * delegates a slice of his access to a third party without handing over his own
 * key and without the delegate ever exceeding him. Revoking a parent cascades to
 * every descendant. Designing this in from the start costs nothing; retrofitting
 * it onto a single all-powerful token is a rewrite.
 *
 * Keys live in the DATABASE, not in environment variables, so one can be issued or
 * revoked without rebuilding the container. (`$env/static/private` is inlined at
 * build time — that is exactly why the shared admin password cannot be rotated
 * without a rebuild, and why this must not work the same way.)
 *
 * HASHING: SHA-256, not bcrypt — deliberately, and this is the one place the plan
 * was overridden.
 *
 *   1. bcrypt's cost factor exists to make brute force expensive against
 *      LOW-entropy secrets, i.e. human-chosen passwords. An API key here is 32
 *      bytes from `randomBytes` — 256 bits. Brute-forcing it is infeasible no
 *      matter how fast the hash is, so the work factor buys nothing.
 *   2. Every single API request verifies a key. bcrypt at its default cost adds
 *      ~100ms per call; that is a latency budget the endpoints cannot afford.
 *   3. bcrypt is a NATIVE module and is not a dependency of the web service (only
 *      of the Express admin). Adding it means node-gyp in the production image.
 *
 * Comparison is `timingSafeEqual`, and the digest is computed BEFORE the database
 * lookup so a wrong key and an unknown key take the same path. A wrong secret and
 * a nonexistent prefix both return `unknown`: the caller learns nothing about
 * whether a prefix is real.
 */
import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import type Database from 'better-sqlite3';

/**
 * Every permission the API recognises. Exact strings, no wildcards and no prefix
 * matching — `products` does not imply `products:write`.
 */
export const SCOPES = [
	'products:read',
	'products:write',
	'orders:read',
	'orders:write',
	'subs:read',
	'subs:write',
	'deliveries:write',
	'reservations:read',
	'reservations:write',
	'slots:read',
	'slots:write',
	'drops:read',
	'drops:write',
	'settings:read',
	'settings:write',
	'charges:create',
	'charges:refund',
	/**
	 * Charging a stored card with nobody present. Never granted by default: it is
	 * the highest chargeback-risk operation in the system and depends on a mandate
	 * captured at checkout. Holding `charges:create` does NOT imply it.
	 */
	'charges:offsession',
	'keys:read',
	'keys:create'
] as const;

export type Scope = (typeof SCOPES)[number];

const SCOPE_SET: ReadonlySet<string> = new Set(SCOPES);

/** `ofc_live_<prefix>_<secret>`. */
export const KEY_TOKEN_PREFIX = 'ofc_live';
const PREFIX_BYTES = 6; // 12 hex characters
const SECRET_BYTES = 32; // 256 bits
const MAX_PREFIX_ATTEMPTS = 5;
const ACTIVE = 'active';
const REVOKED = 'revoked';

/**
 * How stale `last_used_at` may get before a successful verify rewrites it.
 *
 * Without this, EVERY authenticated request takes the SQLite write lock to stamp a
 * timestamp. Two containers share one database file, so a burst of authenticated
 * reads would serialise behind each other's writes for no operational benefit.
 */
const LAST_USED_COALESCE_MINUTES = 5;

/**
 * Compared against on a prefix miss so a miss does the same work as a wrong
 * secret. The response was already identical; this makes the timing claim in the
 * header true rather than merely approximately true.
 */
const DUMMY_DIGEST = createHash('sha256').update('prefix-miss', 'utf8').digest();

export interface ApiKey {
	id: number;
	prefix: string;
	name: string;
	scopes: string[];
	parentKeyId: number | null;
	status: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	createdAt: string | null;
}

export type VerifyFailure = 'malformed' | 'unknown' | 'revoked' | 'expired';

export type VerifyResult =
	| { ok: true; key: ApiKey }
	/**
	 * `keyId` is present for `revoked` and `expired` only — those are reached
	 * ONLY after `timingSafeEqual` has already proven the secret, so naming the
	 * key discloses nothing to a caller who does not hold it. It lets a refusal be
	 * audited and rate-limited against the key that caused it.
	 */
	| { ok: false; reason: VerifyFailure; keyId?: number };

export interface MintOptions {
	name: string;
	scopes: readonly string[];
	parentKeyId?: number | null;
	ownerUserId?: number | null;
	createdByKeyId?: number | null;
	expiresAt?: string | null;
	now?: Date;
	/**
	 * Source of the lookup prefix. Exists so the UNIQUE-collision retry below can
	 * be tested: a retry loop that has never been executed is precisely where a
	 * silent failure hides. Production always uses the default.
	 */
	prefixSource?: () => string;
}

export function isValidScope(scope: unknown): scope is Scope {
	return typeof scope === 'string' && SCOPE_SET.has(scope);
}

/**
 * Validate, dedupe and sort a scope list. Sorted so stored scopes compare and
 * read predictably; an empty list is refused because a key that can do nothing is
 * a configuration mistake, not a useful credential.
 */
export function normalizeScopes(input: unknown): string[] {
	if (!Array.isArray(input)) throw new Error('scopes must be an array');
	const invalid = input.filter((s) => !isValidScope(s));
	if (invalid.length > 0) {
		throw new Error(`unknown scope(s): ${invalid.map((s) => JSON.stringify(s)).join(', ')}`);
	}
	const unique = [...new Set(input as string[])].sort();
	if (unique.length === 0) throw new Error('at least one scope is required');
	return unique;
}

/**
 * Throw unless every child scope is held by the parent.
 *
 * The single rule that makes delegation safe: a delegate can only ever be given a
 * subset of what the delegator holds, so no chain of sub-keys can escalate.
 */
export function assertSubset(
	parentScopes: readonly string[],
	childScopes: readonly string[]
): void {
	const held = new Set(parentScopes);
	const excess = childScopes.filter((s) => !held.has(s));
	if (excess.length > 0) {
		throw new Error(`scopes exceed parent key: ${excess.join(', ')}`);
	}
}

function hashSecret(secret: string): Buffer {
	return createHash('sha256').update(secret, 'utf8').digest();
}

function rowToKey(row: Record<string, unknown>): ApiKey {
	let scopes: string[] = [];
	try {
		const parsed = JSON.parse(String(row.scopes ?? '[]'));
		if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === 'string');
	} catch {
		// A corrupt scopes blob must not grant anything. An empty list fails every
		// scope check, which is the safe direction to fail in.
		scopes = [];
	}
	return {
		id: Number(row.id),
		prefix: String(row.prefix),
		name: String(row.name),
		scopes,
		parentKeyId: row.parent_key_id === null ? null : Number(row.parent_key_id),
		status: String(row.status),
		expiresAt: (row.expires_at as string | null) ?? null,
		lastUsedAt: (row.last_used_at as string | null) ?? null,
		createdAt: (row.created_at as string | null) ?? null
	};
}

/**
 * Create a key and return its plaintext ONCE. The plaintext is never stored and
 * cannot be recovered; only its SHA-256 digest is persisted.
 */
export function mintKey(
	db: Database.Database,
	opts: MintOptions
): { plaintext: string; prefix: string; id: number } {
	const name = (opts.name ?? '').trim();
	if (!name) throw new Error('name is required');

	// An expiry that cannot be parsed must be refused here, because downstream
	// `new Date('never').getTime()` is NaN and `NaN <= now` is false — which would
	// silently mint a PERMANENT key while the row and the UI both claim it expires.
	if (opts.expiresAt != null && Number.isNaN(Date.parse(opts.expiresAt))) {
		throw new Error(`expiresAt is not a parseable date: ${JSON.stringify(opts.expiresAt)}`);
	}

	// #3: the revoke cascade walks parent_key_id only, so a key attributed to a
	// creator it is not parented to would survive that creator's revocation — the
	// audit trail would name an issuer whose revocation cannot reach it.
	if (opts.createdByKeyId != null && opts.parentKeyId == null) {
		throw new Error('createdByKeyId requires parentKeyId');
	}

	const scopes = normalizeScopes([...opts.scopes]);

	const mintedAt = opts.now ?? new Date();
	let expiresAt = opts.expiresAt ?? null;

	if (opts.parentKeyId != null) {
		const parent = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(opts.parentKeyId) as
			| Record<string, unknown>
			| undefined;
		if (!parent) throw new Error(`parent key ${opts.parentKeyId} not found`);
		const parentKey = rowToKey(parent);
		if (parentKey.status !== ACTIVE) throw new Error('parent key is not active');

		// Delegation bounds LIFETIME as well as scope. Without this a 30-day
		// contractor key holding `keys:create` could mint itself a permanent child
		// with the same scopes — laundering a temporary grant into a standing one.
		const parentExpiry = parentKey.expiresAt ? Date.parse(parentKey.expiresAt) : null;
		if (parentExpiry !== null) {
			if (Number.isNaN(parentExpiry) || parentExpiry <= mintedAt.getTime()) {
				throw new Error('parent key has expired');
			}
			const childExpiry = expiresAt ? Date.parse(expiresAt) : null;
			if (childExpiry === null || childExpiry > parentExpiry) {
				expiresAt = parentKey.expiresAt;
			}
		}

		// Refuse a chain deeper than the walk can resolve. Allowing one would make
		// rootKeyId return a non-root ancestor, splitting the money bucket.
		// `>=`, not `>`: the walk runs at most MAX_DELEGATION_DEPTH iterations, so the
		// deepest chain it can fully resolve to a null parent is MAX - 1. Permitting
		// exactly MAX would leave the deepest key resolving to a non-root again.
		const parentDepth = delegationDepth(db, parentKey.id);
		if (parentDepth + 1 >= MAX_DELEGATION_DEPTH) {
			throw new Error(`delegation chain would exceed the maximum depth of ${MAX_DELEGATION_DEPTH}`);
		}

		assertSubset(parentKey.scopes, scopes);
	}

	const createdAt = mintedAt.toISOString();
	const secret = randomBytes(SECRET_BYTES).toString('hex');
	const keyHash = hashSecret(secret).toString('hex');

	// `prefix` is UNIQUE. A collision is astronomically unlikely at 6 bytes but a
	// silent failure here would be a key nobody can use, so retry rather than hope.
	const nextPrefix = opts.prefixSource ?? (() => randomBytes(PREFIX_BYTES).toString('hex'));
	for (let attempt = 0; attempt < MAX_PREFIX_ATTEMPTS; attempt++) {
		const prefix = nextPrefix();
		try {
			const result = db
				.prepare(
					`INSERT INTO api_keys
					   (prefix, key_hash, name, owner_user_id, parent_key_id, scopes, status, expires_at, created_at, created_by_key_id)
					 VALUES (?,?,?,?,?,?,?,?,?,?)`
				)
				.run(
					prefix,
					keyHash,
					name,
					opts.ownerUserId ?? null,
					opts.parentKeyId ?? null,
					JSON.stringify(scopes),
					ACTIVE,
					expiresAt,
					createdAt,
					opts.createdByKeyId ?? null
				);
			return {
				plaintext: `${KEY_TOKEN_PREFIX}_${prefix}_${secret}`,
				prefix,
				id: Number(result.lastInsertRowid)
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (!message.includes('UNIQUE')) throw err;
		}
	}
	throw new Error('could not allocate a unique key prefix');
}

/** Split `ofc_live_<prefix>_<secret>`, or null if it is not that shape. */
function parseToken(presented: string): { prefix: string; secret: string } | null {
	if (typeof presented !== 'string') return null;
	const parts = presented.split('_');
	if (parts.length !== 4) return null;
	const [ofc, live, prefix, secret] = parts;
	if (`${ofc}_${live}` !== KEY_TOKEN_PREFIX) return null;
	if (!prefix || !secret) return null;
	return { prefix, secret };
}

/**
 * Verify a presented key.
 *
 * Checks run in this order on purpose: the secret is proven FIRST, so a caller who
 * does not hold the key cannot learn whether a prefix exists, whether it was
 * revoked, or when it expires. Only once the secret matches does the result
 * distinguish `revoked` from `expired`.
 */
export function verifyKey(
	db: Database.Database,
	presented: string,
	now: Date = new Date()
): VerifyResult {
	const parsed = parseToken(presented);
	if (!parsed) return { ok: false, reason: 'malformed' };

	// Computed before the lookup so the work is identical for a real and an unknown
	// prefix.
	const presentedDigest = hashSecret(parsed.secret);

	const row = db.prepare('SELECT * FROM api_keys WHERE prefix = ?').get(parsed.prefix) as
		| Record<string, unknown>
		| undefined;
	if (!row) {
		// Do the comparison work anyway so a miss and a wrong secret look alike.
		void timingSafeEqual(presentedDigest, DUMMY_DIGEST);
		return { ok: false, reason: 'unknown' };
	}

	const storedDigest = Buffer.from(String(row.key_hash), 'hex');
	if (
		storedDigest.length !== presentedDigest.length ||
		!timingSafeEqual(storedDigest, presentedDigest)
	) {
		// Same answer as a nonexistent prefix.
		return { ok: false, reason: 'unknown' };
	}

	const key = rowToKey(row);
	if (key.status !== ACTIVE) return { ok: false, reason: 'revoked', keyId: key.id };

	if (key.expiresAt) {
		const expiresMs = Date.parse(key.expiresAt);
		// Fail CLOSED on an unparseable expiry. `NaN <= now` is false, so the obvious
		// comparison treats a garbage expiry as "not expired" and hands out a
		// permanent key. Mint-time validation blocks the usual routes in, but a row
		// edited by hand or written by the Express admin must not slip through.
		if (Number.isNaN(expiresMs) || expiresMs <= now.getTime()) {
			return { ok: false, reason: 'expired', keyId: key.id };
		}
	}

	// Coalesce the write: only stamp when the recorded value is missing, stale or
	// unreadable. Every authenticated request would otherwise take the write lock.
	const lastUsedMs = key.lastUsedAt ? Date.parse(key.lastUsedAt) : null;
	const isStale =
		lastUsedMs === null ||
		Number.isNaN(lastUsedMs) ||
		now.getTime() - lastUsedMs >= LAST_USED_COALESCE_MINUTES * 60_000;
	if (!isStale) return { ok: true, key };

	const usedAt = now.toISOString();
	db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(usedAt, key.id);
	return { ok: true, key: { ...key, lastUsedAt: usedAt } };
}

/** Exact-match scope check. No wildcards, no prefix matching. */
export function hasScope(key: ApiKey, scope: string): boolean {
	return key.scopes.includes(scope);
}

/**
 * Revoke a key and every key descended from it, returning how many rows changed.
 *
 * The cascade is the other half of the delegation contract: taking back a key must
 * take back everything minted from it, or a revoked operator keeps access through
 * a sub-key.
 */
export function revokeKey(db: Database.Database, id: number, now: Date = new Date()): number {
	// ONE statement on purpose.
	//
	// As a SELECT followed by an UPDATE it could straddle another process's commit —
	// `web` and `admin` share this database file — leaving a key minted under a
	// descendant mid-revoke with a revoked parent but `status='active'` forever,
	// since verifyKey does not walk the ancestor chain. Folding the CTE into the
	// UPDATE also removes the SQLite variable limit that a long delegation chain
	// would hit, where the revoke threw having revoked NOTHING: a revoke path that
	// failed open.
	const result = db
		.prepare(
			`UPDATE api_keys
			    SET status = ?, revoked_at = ?
			  WHERE status != ?
			    AND id IN (
			          WITH RECURSIVE descendants(id) AS (
			            SELECT id FROM api_keys WHERE id = ?
			            UNION
			            SELECT k.id FROM api_keys k JOIN descendants d ON k.parent_key_id = d.id
			          )
			          SELECT id FROM descendants
			        )`
		)
		.run(REVOKED, now.toISOString(), REVOKED, id);
	return result.changes;
}

/**
 * Mint a key on behalf of a VERIFIED caller.
 *
 * This is the only sanctioned way to create a delegated key, and the reason is
 * that `mintKey`'s ceiling check is opt-in: it runs inside `if (parentKeyId != null)`,
 * so an endpoint that took `parent_key_id` from a request body could be told to omit
 * it and would mint an unparented ROOT key with any scopes at all. `listKeys`
 * returns every key's id, parent and scopes, so a caller could also nominate its own
 * parent's id and claim the parent's full scope set — exceeding itself.
 *
 * Here the parent, the attribution and the scope ceiling are all derived from the
 * caller, never from input, so there is nothing for a request body to nominate.
 */
export function mintDelegatedKey(
	db: Database.Database,
	caller: ApiKey,
	opts: Omit<MintOptions, 'parentKeyId' | 'createdByKeyId' | 'ownerUserId'>
): { plaintext: string; prefix: string; id: number } {
	return mintKey(db, {
		...opts,
		parentKeyId: caller.id,
		createdByKeyId: caller.id
	});
}

/**
 * Hard ceiling on how far a delegation chain is walked.
 *
 * Generous — a real chain is two or three deep — and exists so corrupt data can
 * never cost more than a bounded number of cheap indexed lookups.
 */
export const MAX_DELEGATION_DEPTH = 64;

/**
 * The oldest ancestor of a key, or the key itself if it has no parent.
 *
 * Needed because a per-key money budget is multiplied by delegation: a key
 * holding `keys:create` alongside `charges:create` can mint N children, each a
 * legitimate strict subset of itself, and collect N times the charge allowance.
 * Keying the money bucket on the root closes that, so a delegation tree shares
 * one budget however deep it goes.
 *
 * ⚠️ THIS WAS A RECURSIVE CTE AND IT HUNG FOREVER ON A PARENT CYCLE.
 *
 * The original carried a comment claiming "UNION (not UNION ALL) terminates on a
 * cycle". That is true of `revokeKey`, whose CTE projects ONLY `id`, so revisiting
 * a row is a duplicate and is dropped. It was false here, because this one also
 * projected `depth` — which increments every iteration, making each revisit of the
 * same id a DISTINCT row that `UNION` has no reason to discard. The recursion ran
 * without bound.
 *
 * That mattered well beyond a hung test: `authorize` calls this on EVERY
 * money-scoped request to find the rate-limit bucket, so a cycle in
 * `parent_key_id` would wedge a request thread indefinitely. A cycle is corrupt
 * data rather than something a caller can create, but "cannot normally happen" is
 * not a termination argument.
 *
 * Now an explicit walk with a visited set: provably terminating, bounded, and the
 * cycle case is a branch a test can actually reach. The queries are indexed
 * single-row lookups and a real chain is two or three deep.
 */
/**
 * How many hops from this key up to its root. 0 for a key with no parent.
 *
 * Exists so `mintKey` can REFUSE a chain deeper than `MAX_DELEGATION_DEPTH`, which
 * is what makes `rootKeyId`'s ceiling unreachable in practice. Without that
 * refusal the ceiling itself became an escape hatch: a 65-deep chain made
 * `rootKeyId` return a NON-root ancestor, so two such chains under two different
 * first-generation children produced two distinct money buckets and twice the
 * charge allowance — the exact multiplication keying on the root exists to stop.
 */
export function delegationDepth(db: Database.Database, id: number): number {
	const seen = new Set<number>();
	let current = id;
	let depth = 0;
	while (depth <= MAX_DELEGATION_DEPTH) {
		if (seen.has(current)) return depth;
		seen.add(current);
		const row = db.prepare('SELECT parent_key_id FROM api_keys WHERE id = ?').get(current) as
			| { parent_key_id: number | null }
			| undefined;
		if (!row || row.parent_key_id === null || row.parent_key_id === undefined) return depth;
		current = Number(row.parent_key_id);
		depth++;
	}
	return depth;
}

export function rootKeyId(db: Database.Database, id: number): number {
	const seen = new Set<number>();
	let current = id;

	for (let step = 0; step < MAX_DELEGATION_DEPTH; step++) {
		if (seen.has(current)) return current; // cycle: stop here rather than spin
		seen.add(current);

		const row = db.prepare('SELECT parent_key_id FROM api_keys WHERE id = ?').get(current) as
			| { parent_key_id: number | null }
			| undefined;
		// No such key, or no parent: this is the root.
		if (!row || row.parent_key_id === null || row.parent_key_id === undefined) return current;

		current = Number(row.parent_key_id);
	}

	// Chain longer than the ceiling. Returning the deepest ancestor reached is
	// correct enough for a rate-limit bucket and is bounded by construction.
	return current;
}

/** All keys, for the management endpoint. Never includes the hash. */
export function listKeys(db: Database.Database): ApiKey[] {
	const rows = db
		.prepare('SELECT * FROM api_keys ORDER BY created_at DESC, id DESC')
		.all() as Record<string, unknown>[];
	return rows.map(rowToKey);
}
