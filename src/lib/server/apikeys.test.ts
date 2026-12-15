import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { applySchema } from './db';
import {
	SCOPES,
	KEY_TOKEN_PREFIX,
	isValidScope,
	normalizeScopes,
	assertSubset,
	mintKey,
	mintDelegatedKey,
	verifyKey,
	hasScope,
	revokeKey,
	rootKeyId,
	delegationDepth,
	MAX_DELEGATION_DEPTH,
	listKeys
} from './apikeys';

let dir: string;
let db: Database.Database;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-keys-'));
	db = new Database(join(dir, 'test.db'));
	applySchema(db);
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

const ALL = [...SCOPES];

describe('scopes', () => {
	it('accepts every declared scope', () => {
		for (const s of SCOPES) expect(isValidScope(s)).toBe(true);
	});

	it('rejects anything not declared', () => {
		expect(isValidScope('products:destroy')).toBe(false);
		expect(isValidScope('')).toBe(false);
		expect(isValidScope('*')).toBe(false);
		expect(isValidScope('PRODUCTS:WRITE')).toBe(false);
	});

	it('includes the off-session charge scope but it is never implied', () => {
		expect(isValidScope('charges:offsession')).toBe(true);
		expect(isValidScope('charges:create')).toBe(true);
		// Holding charges:create must not confer off-session charging.
		const { plaintext } = mintKey(db, { name: 'invoicer', scopes: ['charges:create'] });
		const res = verifyKey(db, plaintext);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(hasScope(res.key, 'charges:create')).toBe(true);
		expect(hasScope(res.key, 'charges:offsession')).toBe(false);
	});

	it('normalizes by deduping and sorting, and rejects unknown scopes', () => {
		expect(normalizeScopes(['products:read', 'products:read'])).toEqual(['products:read']);
		expect(normalizeScopes(['subs:read', 'orders:read'])).toEqual(['orders:read', 'subs:read']);
		expect(() => normalizeScopes(['products:read', 'nope'])).toThrow();
		expect(() => normalizeScopes([])).toThrow();
		expect(() => normalizeScopes('products:read' as unknown)).toThrow();
	});
});

describe('assertSubset — delegation can never escalate', () => {
	it('allows a child asking for a subset', () => {
		expect(() =>
			assertSubset(['products:read', 'products:write'], ['products:read'])
		).not.toThrow();
	});

	it('allows an identical set', () => {
		expect(() => assertSubset(['products:read'], ['products:read'])).not.toThrow();
	});

	it('refuses a child asking for anything the parent lacks', () => {
		expect(() => assertSubset(['products:read'], ['products:write'])).toThrow(/products:write/);
		expect(() => assertSubset(['products:read'], ['products:read', 'charges:create'])).toThrow(
			/charges:create/
		);
	});

	it('refuses escalation to off-session charging specifically', () => {
		expect(() => assertSubset(['charges:create'], ['charges:offsession'])).toThrow();
	});
});

describe('mintKey', () => {
	it('returns a plaintext in the documented shape', () => {
		const { plaintext, prefix } = mintKey(db, { name: 'caleb', scopes: ALL });
		expect(plaintext.startsWith(`${KEY_TOKEN_PREFIX}_`)).toBe(true);
		expect(plaintext.split('_')).toHaveLength(4); // ofc, live, <prefix>, <secret>
		expect(plaintext).toContain(`_${prefix}_`);
	});

	it('NEVER stores the plaintext anywhere in the row', () => {
		const { plaintext, id } = mintKey(db, { name: 'caleb', scopes: ALL });
		const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as Record<
			string,
			unknown
		>;
		const secret = plaintext.split('_')[3];
		for (const value of Object.values(row)) {
			if (typeof value !== 'string') continue;
			expect(value).not.toContain(secret);
			expect(value).not.toBe(plaintext);
		}
	});

	it('produces a distinct prefix and secret every time', () => {
		const a = mintKey(db, { name: 'a', scopes: ALL });
		const b = mintKey(db, { name: 'b', scopes: ALL });
		expect(a.prefix).not.toBe(b.prefix);
		expect(a.plaintext).not.toBe(b.plaintext);
	});

	it('refuses a child whose scopes exceed its parent', () => {
		const parent = mintKey(db, { name: 'parent', scopes: ['products:read'] });
		expect(() =>
			mintKey(db, { name: 'child', scopes: ['products:write'], parentKeyId: parent.id })
		).toThrow();
	});

	it('refuses a blank name', () => {
		expect(() => mintKey(db, { name: '   ', scopes: ALL })).toThrow();
	});
});

describe('verifyKey', () => {
	it('accepts the correct key and returns its scopes', () => {
		const { plaintext } = mintKey(db, { name: 'caleb', scopes: ['products:read', 'subs:read'] });
		const res = verifyKey(db, plaintext);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.key.name).toBe('caleb');
		expect(res.key.scopes).toEqual(['products:read', 'subs:read']);
	});

	it('rejects a malformed token', () => {
		for (const bad of ['', 'nonsense', 'ofc_live', 'ofc_live_abc', 'bearer ofc_live_a_b']) {
			const res = verifyKey(db, bad);
			expect(res.ok).toBe(false);
			if (res.ok) return;
			expect(res.reason).toBe('malformed');
		}
	});

	it('rejects an unknown prefix', () => {
		const res = verifyKey(db, `${KEY_TOKEN_PREFIX}_aaaaaaaa_${'z'.repeat(43)}`);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.reason).toBe('unknown');
	});

	it('rejects a real prefix with the wrong secret, without revealing the prefix exists', () => {
		const { prefix } = mintKey(db, { name: 'caleb', scopes: ALL });
		const res = verifyKey(db, `${KEY_TOKEN_PREFIX}_${prefix}_${'z'.repeat(43)}`);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		// Same reason as a nonexistent prefix: the caller learns nothing either way.
		expect(res.reason).toBe('unknown');
	});

	it('rejects a revoked key', () => {
		const { plaintext, id } = mintKey(db, { name: 'caleb', scopes: ALL });
		revokeKey(db, id);
		const res = verifyKey(db, plaintext);
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.reason).toBe('revoked');
	});

	it('rejects an expired key at the boundary', () => {
		const expiresAt = '2026-12-20T00:00:00.000Z';
		const { plaintext } = mintKey(db, { name: 'temp', scopes: ALL, expiresAt });
		const before = verifyKey(db, plaintext, new Date('2026-12-19T23:59:59.000Z'));
		expect(before.ok).toBe(true);
		const after = verifyKey(db, plaintext, new Date('2026-12-20T00:00:01.000Z'));
		expect(after.ok).toBe(false);
		if (after.ok) return;
		expect(after.reason).toBe('expired');
	});

	it('records last_used_at on a successful verify only', () => {
		const { plaintext, id, prefix } = mintKey(db, { name: 'caleb', scopes: ALL });
		const fresh = db.prepare('SELECT last_used_at FROM api_keys WHERE id = ?').get(id) as {
			last_used_at: string | null;
		};
		expect(fresh.last_used_at).toBeNull();

		verifyKey(
			db,
			`${KEY_TOKEN_PREFIX}_${prefix}_${'z'.repeat(43)}`,
			new Date('2026-12-15T00:00:00.000Z')
		);
		const afterFailure = db.prepare('SELECT last_used_at FROM api_keys WHERE id = ?').get(id) as {
			last_used_at: string | null;
		};
		expect(afterFailure.last_used_at).toBeNull();

		verifyKey(db, plaintext, new Date('2026-12-15T12:00:00.000Z'));
		const afterSuccess = db.prepare('SELECT last_used_at FROM api_keys WHERE id = ?').get(id) as {
			last_used_at: string | null;
		};
		expect(afterSuccess.last_used_at).toBe('2026-12-15T12:00:00.000Z');
	});

	it('does not confuse two keys that share a secret-length prefix boundary', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] });
		const b = mintKey(db, { name: 'b', scopes: ['orders:read'] });
		const ra = verifyKey(db, a.plaintext);
		const rb = verifyKey(db, b.plaintext);
		expect(ra.ok && ra.key.name).toBe('a');
		expect(rb.ok && rb.key.name).toBe('b');
	});
});

describe('revokeKey — cascade', () => {
	it('revokes descendants to any depth', () => {
		const root = mintKey(db, { name: 'caleb', scopes: ALL });
		const child = mintKey(db, {
			name: 'muse',
			scopes: ['products:read', 'subs:read'],
			parentKeyId: root.id
		});
		const grandchild = mintKey(db, {
			name: 'muse-sub',
			scopes: ['products:read'],
			parentKeyId: child.id
		});

		const revoked = revokeKey(db, root.id);
		expect(revoked).toBe(3);

		for (const k of [root, child, grandchild]) {
			const res = verifyKey(db, k.plaintext);
			expect(res.ok).toBe(false);
			if (res.ok) return;
			expect(res.reason).toBe('revoked');
		}
	});

	it('revoking a child leaves the parent and siblings working', () => {
		const root = mintKey(db, { name: 'caleb', scopes: ALL });
		const childA = mintKey(db, { name: 'a', scopes: ['products:read'], parentKeyId: root.id });
		const childB = mintKey(db, { name: 'b', scopes: ['products:read'], parentKeyId: root.id });

		expect(revokeKey(db, childA.id)).toBe(1);
		expect(verifyKey(db, root.plaintext).ok).toBe(true);
		expect(verifyKey(db, childB.plaintext).ok).toBe(true);
		expect(verifyKey(db, childA.plaintext).ok).toBe(false);
	});

	it('is idempotent and reports nothing on a second call', () => {
		const root = mintKey(db, { name: 'caleb', scopes: ALL });
		expect(revokeKey(db, root.id)).toBe(1);
		expect(revokeKey(db, root.id)).toBe(0);
	});

	it('returns 0 for an id that does not exist', () => {
		expect(revokeKey(db, 9999)).toBe(0);
	});

	it('stamps revoked_at', () => {
		const root = mintKey(db, { name: 'caleb', scopes: ALL });
		revokeKey(db, root.id, new Date('2026-12-15T12:00:00.000Z'));
		const row = db.prepare('SELECT status, revoked_at FROM api_keys WHERE id = ?').get(root.id) as {
			status: string;
			revoked_at: string;
		};
		expect(row.status).toBe('revoked');
		expect(row.revoked_at).toBe('2026-12-15T12:00:00.000Z');
	});
});

describe('hasScope', () => {
	it('is exact-match only — no prefix or wildcard matching', () => {
		const { plaintext } = mintKey(db, { name: 'reader', scopes: ['products:read'] });
		const res = verifyKey(db, plaintext);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(hasScope(res.key, 'products:read')).toBe(true);
		expect(hasScope(res.key, 'products:write')).toBe(false);
		expect(hasScope(res.key, 'products')).toBe(false);
		expect(hasScope(res.key, 'products:read:extra')).toBe(false);
	});
});

describe('listKeys', () => {
	it('never returns the stored hash', () => {
		const { id } = mintKey(db, { name: 'caleb', scopes: ALL });
		const stored = db.prepare('SELECT key_hash FROM api_keys WHERE id = ?').get(id) as {
			key_hash: string;
		};
		expect(stored.key_hash).toMatch(/^[0-9a-f]{64}$/); // sha256 hex, not bcrypt

		const keys = listKeys(db);
		expect(keys).toHaveLength(1);
		expect(Object.keys(keys[0])).not.toContain('key_hash');
		for (const value of Object.values(keys[0] as unknown as Record<string, unknown>)) {
			expect(value).not.toBe(stored.key_hash);
		}
	});

	it('returns newest first', () => {
		mintKey(db, { name: 'older', scopes: ALL, now: new Date('2026-12-01T00:00:00.000Z') });
		mintKey(db, { name: 'newer', scopes: ALL, now: new Date('2026-12-14T00:00:00.000Z') });
		expect(listKeys(db).map((k) => k.name)).toEqual(['newer', 'older']);
	});
});

describe('failure paths that must not fail silently', () => {
	it('treats a corrupt scopes blob as NO scopes, never as all scopes', () => {
		const { plaintext, id } = mintKey(db, { name: 'caleb', scopes: ALL });
		db.prepare('UPDATE api_keys SET scopes = ? WHERE id = ?').run('{not json', id);
		const res = verifyKey(db, plaintext);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		// Failing closed: every scope check now returns false.
		expect(res.key.scopes).toEqual([]);
		for (const s of SCOPES) expect(hasScope(res.key, s)).toBe(false);
	});

	it('treats a non-array scopes blob as no scopes', () => {
		const { plaintext, id } = mintKey(db, { name: 'caleb', scopes: ALL });
		db.prepare('UPDATE api_keys SET scopes = ? WHERE id = ?').run('"products:write"', id);
		const res = verifyKey(db, plaintext);
		expect(res.ok && res.key.scopes).toEqual([]);
	});

	it('tolerates a null created_at', () => {
		const { id } = mintKey(db, { name: 'caleb', scopes: ALL });
		db.prepare('UPDATE api_keys SET created_at = NULL WHERE id = ?').run(id);
		expect(listKeys(db)[0].createdAt).toBeNull();
	});

	it('refuses a missing name', () => {
		expect(() => mintKey(db, { name: undefined as unknown as string, scopes: ALL })).toThrow(
			/name is required/
		);
	});

	it('refuses a parent that does not exist', () => {
		expect(() => mintKey(db, { name: 'child', scopes: ALL, parentKeyId: 9999 })).toThrow(
			/parent key 9999 not found/
		);
	});

	it('refuses to mint from a revoked parent', () => {
		const parent = mintKey(db, { name: 'parent', scopes: ALL });
		revokeKey(db, parent.id);
		expect(() =>
			mintKey(db, { name: 'child', scopes: ['products:read'], parentKeyId: parent.id })
		).toThrow(/parent key is not active/);
	});

	it('retries on a prefix collision and gives up loudly rather than silently', () => {
		const first = mintKey(db, { name: 'a', scopes: ALL, prefixSource: () => 'fixedprefix1' });
		expect(first.prefix).toBe('fixedprefix1');
		// Every attempt now collides with the row above.
		expect(() =>
			mintKey(db, { name: 'b', scopes: ALL, prefixSource: () => 'fixedprefix1' })
		).toThrow(/could not allocate a unique key prefix/);
	});

	it('rethrows a database error that is not a prefix collision', () => {
		expect(() =>
			mintKey(db, {
				name: 'bad',
				scopes: ALL,
				ownerUserId: {} as unknown as number
			})
		).toThrow();
	});

	it('rejects a non-string token', () => {
		for (const bad of [null, undefined, 42, {}]) {
			const res = verifyKey(db, bad as unknown as string);
			expect(res.ok).toBe(false);
			if (res.ok) return;
			expect(res.reason).toBe('malformed');
		}
	});

	it('rejects a token with an empty prefix or empty secret', () => {
		expect(verifyKey(db, `${KEY_TOKEN_PREFIX}__somesecret`)).toEqual({
			ok: false,
			reason: 'malformed'
		});
		expect(verifyKey(db, `${KEY_TOKEN_PREFIX}_someprefix_`)).toEqual({
			ok: false,
			reason: 'malformed'
		});
	});

	it('will not even store a status the code does not understand', () => {
		const { id } = mintKey(db, { name: 'caleb', scopes: ALL });
		// The CHECK constraint keeps the invariant in the schema, not only in code.
		expect(() =>
			db.prepare('UPDATE api_keys SET status = ? WHERE id = ?').run('suspended', id)
		).toThrow(/CHECK/i);
	});
});

describe('expiry must fail CLOSED', () => {
	it('refuses an unparseable expiry at mint time', () => {
		for (const bad of ['never', '', '30d', '2026-13-01', 'tomorrow']) {
			expect(() => mintKey(db, { name: 'temp', scopes: ALL, expiresAt: bad })).toThrow(
				/not a parseable date/
			);
		}
	});

	it('treats an unparseable STORED expiry as expired, not as permanent', () => {
		// The trap: `new Date('never').getTime()` is NaN and `NaN <= now` is false, so
		// the obvious comparison reports "not expired" and hands out a permanent key.
		const { plaintext, id } = mintKey(db, { name: 'temp', scopes: ALL });
		db.prepare('UPDATE api_keys SET expires_at = ? WHERE id = ?').run('never', id);
		const res = verifyKey(db, plaintext, new Date('2099-01-01T00:00:00.000Z'));
		expect(res.ok).toBe(false);
		if (res.ok) return;
		expect(res.reason).toBe('expired');
	});

	it('still accepts a valid expiry in the future', () => {
		const { plaintext } = mintKey(db, {
			name: 'temp',
			scopes: ALL,
			expiresAt: '2027-01-01T00:00:00.000Z'
		});
		expect(verifyKey(db, plaintext, new Date('2026-12-15T00:00:00.000Z')).ok).toBe(true);
	});
});

describe('delegation cannot escalate scope, lifetime or attribution', () => {
	it('refuses attribution without parentage, which the cascade could not reach', () => {
		const root = mintKey(db, { name: 'root', scopes: ALL });
		expect(() =>
			mintKey(db, { name: 'orphan', scopes: ['products:read'], createdByKeyId: root.id })
		).toThrow(/requires parentKeyId/);
	});

	it('mintDelegatedKey derives parent and attribution from the caller, not from input', () => {
		const root = mintKey(db, { name: 'caleb', scopes: ALL });
		const caller = verifyKey(db, root.plaintext);
		expect(caller.ok).toBe(true);
		if (!caller.ok) return;

		const child = mintDelegatedKey(db, caller.key, {
			name: 'muse',
			scopes: ['products:read']
		});
		const row = db
			.prepare('SELECT parent_key_id, created_by_key_id FROM api_keys WHERE id = ?')
			.get(child.id) as { parent_key_id: number; created_by_key_id: number };
		expect(row.parent_key_id).toBe(root.id);
		expect(row.created_by_key_id).toBe(root.id);
	});

	it('mintDelegatedKey refuses scopes the caller does not hold', () => {
		const limited = mintKey(db, { name: 'limited', scopes: ['products:read'] });
		const caller = verifyKey(db, limited.plaintext);
		if (!caller.ok) return;
		expect(() =>
			mintDelegatedKey(db, caller.key, { name: 'escalated', scopes: ['charges:offsession'] })
		).toThrow(/exceed parent/);
	});

	it('a delegated key is reachable by the cascade, unlike an attributed orphan', () => {
		const root = mintKey(db, { name: 'caleb', scopes: ALL });
		const caller = verifyKey(db, root.plaintext);
		if (!caller.ok) return;
		const child = mintDelegatedKey(db, caller.key, { name: 'muse', scopes: ['products:read'] });

		expect(revokeKey(db, root.id)).toBe(2);
		const res = verifyKey(db, child.plaintext);
		expect(res.ok).toBe(false);
	});

	it('refuses to mint from an expired parent', () => {
		const parent = mintKey(db, {
			name: 'contractor',
			scopes: ALL,
			expiresAt: '2026-12-20T00:00:00.000Z'
		});
		expect(() =>
			mintKey(db, {
				name: 'child',
				scopes: ['products:read'],
				parentKeyId: parent.id,
				now: new Date('2026-12-21T00:00:00.000Z')
			})
		).toThrow(/parent key has expired/);
	});

	it('clamps a child expiry to the parent, so a temporary grant cannot be laundered', () => {
		const parent = mintKey(db, {
			name: 'contractor',
			scopes: ALL,
			expiresAt: '2026-12-20T00:00:00.000Z'
		});
		// Child asks for no expiry at all -> inherits the parent's.
		const noExpiry = mintKey(db, {
			name: 'child-forever',
			scopes: ['products:read'],
			parentKeyId: parent.id,
			now: new Date('2026-12-16T00:00:00.000Z')
		});
		// Child asks for a LONGER expiry -> clamped down.
		const longer = mintKey(db, {
			name: 'child-longer',
			scopes: ['products:read'],
			parentKeyId: parent.id,
			expiresAt: '2099-01-01T00:00:00.000Z',
			now: new Date('2026-12-16T00:00:00.000Z')
		});
		// Child asks for a SHORTER expiry -> kept.
		const shorter = mintKey(db, {
			name: 'child-shorter',
			scopes: ['products:read'],
			parentKeyId: parent.id,
			expiresAt: '2026-12-18T00:00:00.000Z',
			now: new Date('2026-12-16T00:00:00.000Z')
		});

		const expiryOf = (id: number) =>
			(
				db.prepare('SELECT expires_at FROM api_keys WHERE id = ?').get(id) as {
					expires_at: string;
				}
			).expires_at;

		expect(expiryOf(noExpiry.id)).toBe('2026-12-20T00:00:00.000Z');
		expect(expiryOf(longer.id)).toBe('2026-12-20T00:00:00.000Z');
		expect(expiryOf(shorter.id)).toBe('2026-12-18T00:00:00.000Z');

		// And the laundered key really is dead after the parent's expiry.
		expect(verifyKey(db, longer.plaintext, new Date('2026-12-21T00:00:00.000Z')).ok).toBe(false);
	});
});

describe('cascade revoke is a single statement', () => {
	it('revokes a tree far wider than the SQLite variable limit would allow', () => {
		// As a SELECT-then-UPDATE with one placeholder per id, a large tree threw
		// "too many SQL variables" having revoked NOTHING — a revoke that failed open.
		// WIDTH is what produced the placeholder count; depth is now capped at mint,
		// so a 1,200-deep chain can no longer be built and the test uses 1,200
		// siblings under one root instead, which is both legal and the real shape.
		const root = mintKey(db, { name: 'root', scopes: ['products:read'] });
		const total = 1200;
		for (let i = 0; i < total; i++) {
			mintKey(db, { name: `k${i}`, scopes: ['products:read'], parentKeyId: root.id });
		}
		expect(revokeKey(db, root.id)).toBe(total + 1);
		const active = db
			.prepare("SELECT COUNT(*) AS c FROM api_keys WHERE status = 'active'")
			.get() as { c: number };
		expect(active.c).toBe(0);
	});

	it('terminates on a parent cycle instead of looping forever', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] });
		const b = mintKey(db, { name: 'b', scopes: ['products:read'], parentKeyId: a.id });
		// Force a→b→a. UNION (not UNION ALL) stops the recursion revisiting a row.
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(b.id, a.id);
		expect(revokeKey(db, a.id)).toBe(2);
	});
});

describe('last_used_at writes are coalesced', () => {
	it('does not rewrite the timestamp on every request', () => {
		const { plaintext, id } = mintKey(db, { name: 'caleb', scopes: ALL });
		const first = new Date('2026-12-15T12:00:00.000Z');
		verifyKey(db, plaintext, first);

		const readStamp = () =>
			(
				db.prepare('SELECT last_used_at FROM api_keys WHERE id = ?').get(id) as {
					last_used_at: string | null;
				}
			).last_used_at;
		expect(readStamp()).toBe(first.toISOString());

		// Inside the coalesce window: untouched, so a burst of authenticated reads
		// does not serialise on the write lock.
		verifyKey(db, plaintext, new Date('2026-12-15T12:04:00.000Z'));
		expect(readStamp()).toBe(first.toISOString());

		// Past the window: refreshed.
		const later = new Date('2026-12-15T12:06:00.000Z');
		verifyKey(db, plaintext, later);
		expect(readStamp()).toBe(later.toISOString());
	});

	it('refreshes an unreadable stored timestamp rather than ignoring it forever', () => {
		const { plaintext, id } = mintKey(db, { name: 'caleb', scopes: ALL });
		db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run('garbage', id);
		const now = new Date('2026-12-15T12:00:00.000Z');
		verifyKey(db, plaintext, now);
		const row = db.prepare('SELECT last_used_at FROM api_keys WHERE id = ?').get(id) as {
			last_used_at: string;
		};
		expect(row.last_used_at).toBe(now.toISOString());
	});
});

describe('rootKeyId', () => {
	it('returns the key itself when it has no parent', () => {
		const root = mintKey(db, { name: 'root', scopes: ALL });
		expect(rootKeyId(db, root.id)).toBe(root.id);
	});

	it('walks a chain to its oldest ancestor', () => {
		const root = mintKey(db, { name: 'root', scopes: ALL });
		const child = mintKey(db, { name: 'c', scopes: ['products:read'], parentKeyId: root.id });
		const grandchild = mintKey(db, { name: 'g', scopes: ['products:read'], parentKeyId: child.id });
		expect(rootKeyId(db, grandchild.id)).toBe(root.id);
		expect(rootKeyId(db, child.id)).toBe(root.id);
	});

	it('returns the id unchanged for a key that does not exist', () => {
		// The money bucket must still get a usable key rather than undefined.
		expect(rootKeyId(db, 999999)).toBe(999999);
	});

	it('terminates on a parent cycle', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] });
		const b = mintKey(db, { name: 'b', scopes: ['products:read'], parentKeyId: a.id });
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(b.id, a.id);
		expect([a.id, b.id]).toContain(rootKeyId(db, b.id));
	});
});

describe('rootKeyId terminates — the hang this replaces', () => {
	it('does not spin on a two-key cycle', () => {
		// As a recursive CTE projecting `depth`, this hung FOREVER: every revisit of
		// the same id was a distinct row, so UNION never discarded it. It wedged a
		// vitest run for ten minutes with no output, and `authorize` calls this on
		// every money-scoped request.
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] });
		const b = mintKey(db, { name: 'b', scopes: ['products:read'], parentKeyId: a.id });
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(b.id, a.id);
		expect([a.id, b.id]).toContain(rootKeyId(db, b.id));
	});

	it('does not spin on a self-referencing key', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] });
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(a.id, a.id);
		expect(rootKeyId(db, a.id)).toBe(a.id);
	});

	it('does not spin on a longer cycle', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] });
		const b = mintKey(db, { name: 'b', scopes: ['products:read'], parentKeyId: a.id });
		const c = mintKey(db, { name: 'c', scopes: ['products:read'], parentKeyId: b.id });
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(c.id, a.id);
		expect([a.id, b.id, c.id]).toContain(rootKeyId(db, c.id));
	});

	it('REFUSES to mint deeper than the ceiling, so the walk never meets it', () => {
		// The ceiling used to be an escape hatch: a 65-deep chain made rootKeyId
		// return a NON-root ancestor, so two such chains under two different
		// first-generation children produced two money buckets and twice the charge
		// allowance — the exact multiplication keying on the root exists to stop.
		let parentId = mintKey(db, { name: 'root', scopes: ['products:read'] }).id;
		const rootId = parentId;
		// Deepest permitted chain is MAX - 1 hops, which the walk can fully resolve.
		for (let i = 0; i < MAX_DELEGATION_DEPTH - 1; i++) {
			parentId = mintKey(db, {
				name: `deep${i}`,
				scopes: ['products:read'],
				parentKeyId: parentId
			}).id;
		}
		expect(delegationDepth(db, parentId)).toBe(MAX_DELEGATION_DEPTH - 1);
		// At the ceiling the whole chain still resolves to the TRUE root — which is
		// the property that keeps the money bucket single.
		expect(rootKeyId(db, parentId)).toBe(rootId);

		// One deeper is refused.
		expect(() =>
			mintKey(db, { name: 'too-deep', scopes: ['products:read'], parentKeyId: parentId })
		).toThrow(/maximum depth/);
	});

	it('reports delegation depth', () => {
		const root = mintKey(db, { name: 'root', scopes: ALL });
		const child = mintKey(db, { name: 'c', scopes: ['products:read'], parentKeyId: root.id });
		const grandchild = mintKey(db, { name: 'g', scopes: ['products:read'], parentKeyId: child.id });
		expect(delegationDepth(db, root.id)).toBe(0);
		expect(delegationDepth(db, child.id)).toBe(1);
		expect(delegationDepth(db, grandchild.id)).toBe(2);
	});
});
