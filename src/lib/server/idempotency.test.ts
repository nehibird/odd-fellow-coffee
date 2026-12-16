import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applySchema } from './db';
import { mintKey } from './apikeys';
import {
	canonicalRequestHash,
	claimIdempotencyKey,
	completeIdempotencyKey,
	releaseIdempotencyKey,
	requireIdempotencyKey,
	pruneIdempotencyKeys,
	IdempotencyError,
	IDEMPOTENCY_RETENTION_DAYS,
	MAX_IDEMPOTENCY_KEY_LENGTH
} from './idempotency';

let dir: string;
let db: Database.Database;
let keyId: number;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-idem-'));
	db = new Database(join(dir, 'test.db'));
	db.pragma('journal_mode = WAL');
	applySchema(db);
	db.prepare('DELETE FROM idempotency_keys').run();
	keyId = mintKey(db, { name: 'idem test key', scopes: ['charges:create'] }).id;
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('requireIdempotencyKey', () => {
	it('refuses a request with no Idempotency-Key header', () => {
		expect(() => requireIdempotencyKey(null)).toThrow(IdempotencyError);
		expect(() => requireIdempotencyKey('')).toThrow(IdempotencyError);
		expect(() => requireIdempotencyKey('   ')).toThrow(IdempotencyError);
	});

	it('refuses one long enough to be a denial-of-service in a primary key', () => {
		expect(() => requireIdempotencyKey('x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1))).toThrow(
			IdempotencyError
		);
	});

	it('trims and returns a usable key', () => {
		expect(requireIdempotencyKey('  abc-123  ')).toBe('abc-123');
	});
});

describe('canonicalRequestHash', () => {
	it('is stable across key order, so a reordered body is the SAME request', () => {
		const a = canonicalRequestHash({ amount_cents: 500, customer: 'cus_1' });
		const b = canonicalRequestHash({ customer: 'cus_1', amount_cents: 500 });
		expect(a).toBe(b);
	});

	it('changes when a value changes, so a different amount is a DIFFERENT request', () => {
		const a = canonicalRequestHash({ amount_cents: 500 });
		const b = canonicalRequestHash({ amount_cents: 50000 });
		expect(a).not.toBe(b);
	});

	it('distinguishes the string "500" from the number 500', () => {
		// Money. A client that sends "500" and a client that sends 500 must not be
		// able to collide onto one stored response.
		expect(canonicalRequestHash({ amount_cents: '500' })).not.toBe(
			canonicalRequestHash({ amount_cents: 500 })
		);
	});

	it('is stable for nested objects and arrays', () => {
		const a = canonicalRequestHash({ meta: { b: 1, a: 2 }, items: [1, 2] });
		const b = canonicalRequestHash({ items: [1, 2], meta: { a: 2, b: 1 } });
		expect(a).toBe(b);
	});

	it('does NOT treat a reordered array as the same request', () => {
		expect(canonicalRequestHash({ items: [1, 2] })).not.toBe(
			canonicalRequestHash({ items: [2, 1] })
		);
	});
});

describe('claimIdempotencyKey', () => {
	it('claims a fresh key and reports that the caller should proceed', () => {
		const claim = claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		expect(claim.replay).toBeNull();
		const row = db.prepare('SELECT * FROM idempotency_keys').get() as Record<string, unknown>;
		expect(row.response_json).toBeNull();
		expect(row.status_code).toBeNull();
	});

	it('replays the ORIGINAL response for the same key and the same request', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		completeIdempotencyKey(db, keyId, 'k1', 201, { id: 'in_123', amount_cents: 500 });

		const second = claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		expect(second.replay).toEqual({ statusCode: 201, body: { id: 'in_123', amount_cents: 500 } });
	});

	it('refuses the same key with a DIFFERENT request body', () => {
		// The property that stops a retry with an edited amount from being answered
		// with the original response — or, worse, charging the new amount.
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		completeIdempotencyKey(db, keyId, 'k1', 201, { id: 'in_123' });
		expect(() => claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'DIFFERENT')).toThrow(
			IdempotencyError
		);
	});

	it('refuses the same key on a DIFFERENT endpoint', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		completeIdempotencyKey(db, keyId, 'k1', 201, { id: 'in_123' });
		expect(() => claimIdempotencyKey(db, keyId, 'k1', '/charges/refund', 'hash1')).toThrow(
			IdempotencyError
		);
	});

	it('reports a request still in flight rather than running it twice', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		// No completeIdempotencyKey: the first call has not finished.
		let thrown: unknown;
		try {
			claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toMatchObject({ status: 409 });
	});

	it('scopes keys per API key, so two keys may use the same string', () => {
		const other = mintKey(db, { name: 'other', scopes: ['charges:create'] }).id;
		claimIdempotencyKey(db, keyId, 'shared', '/charges/invoice', 'hash1');
		const claim = claimIdempotencyKey(db, other, 'shared', '/charges/invoice', 'hash1');
		expect(claim.replay).toBeNull();
	});
});

describe('releaseIdempotencyKey', () => {
	it('frees a claim so a failed attempt can be retried', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		releaseIdempotencyKey(db, keyId, 'k1');
		const claim = claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		expect(claim.replay).toBeNull();
	});

	it('never frees a COMPLETED claim, because that would permit a double charge', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		completeIdempotencyKey(db, keyId, 'k1', 201, { id: 'in_123' });
		releaseIdempotencyKey(db, keyId, 'k1');
		const claim = claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		expect(claim.replay).toEqual({ statusCode: 201, body: { id: 'in_123' } });
	});
});

describe('pruneIdempotencyKeys', () => {
	it('removes rows older than the retention window and keeps newer ones', () => {
		const stale = new Date(Date.now() - (IDEMPOTENCY_RETENTION_DAYS + 1) * 86_400_000);
		const fresh = new Date(Date.now() - 60_000);
		// Seeded in the format production writes (CURRENT_TIMESTAMP is
		// 'YYYY-MM-DD HH:MM:SS'), not as an ISO string — a prune test that seeds the
		// wrong format is a test that cannot fail.
		const fmt = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
		const ins = db.prepare(
			'INSERT INTO idempotency_keys (api_key_id, key, endpoint, request_hash, response_json, status_code, created_at) VALUES (?,?,?,?,?,?,?)'
		);
		ins.run(keyId, 'old', '/charges/invoice', 'h', '{}', 201, fmt(stale));
		ins.run(keyId, 'new', '/charges/invoice', 'h', '{}', 201, fmt(fresh));

		const removed = pruneIdempotencyKeys(db);
		expect(removed).toBe(1);
		const left = db.prepare('SELECT key FROM idempotency_keys').all() as { key: string }[];
		expect(left.map((r) => r.key)).toEqual(['new']);
	});
});

describe('canonicalRequestHash on the remaining value types', () => {
	it('distinguishes true from false and from the strings', () => {
		const t = canonicalRequestHash({ off_session: true });
		const f = canonicalRequestHash({ off_session: false });
		const s = canonicalRequestHash({ off_session: 'true' });
		expect(new Set([t, f, s]).size).toBe(3);
	});

	it('does not let an undefined value change the request', () => {
		expect(canonicalRequestHash({ a: 1, b: undefined })).toBe(canonicalRequestHash({ a: 1 }));
	});

	it('hashes a value it has no encoding for without throwing', () => {
		// A function or symbol cannot arrive from JSON.parse, but the body is
		// `unknown` and a caller inside the process could pass one.
		expect(() => canonicalRequestHash({ fn: () => 1 })).not.toThrow();
	});

	it('distinguishes null from the string "null" and from absence', () => {
		const n = canonicalRequestHash({ a: null });
		const s = canonicalRequestHash({ a: 'null' });
		const absent = canonicalRequestHash({});
		expect(new Set([n, s, absent]).size).toBe(3);
	});
});

describe('completeIdempotencyKey refuses to report a store that did not happen', () => {
	it('throws when the claim row is gone', () => {
		// A blind UPDATE here is a silent dedup hole: nothing is stored, the caller
		// believes its response is recorded for replay, and the next retry with that
		// key RE-RUNS the charge.
		expect(() => completeIdempotencyKey(db, keyId, 'never-claimed', 200, { ok: true })).toThrow(
			IdempotencyError
		);
	});

	it('throws when the key belongs to a different API key', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		const other = mintKey(db, { name: 'other', scopes: ['charges:create'] }).id;
		expect(() => completeIdempotencyKey(db, other, 'k1', 200, { ok: true })).toThrow(
			IdempotencyError
		);
	});

	it('succeeds on a real claim', () => {
		claimIdempotencyKey(db, keyId, 'k1', '/charges/invoice', 'hash1');
		expect(() => completeIdempotencyKey(db, keyId, 'k1', 200, { ok: true })).not.toThrow();
	});
});
