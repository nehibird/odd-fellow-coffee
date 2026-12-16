import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applySchema } from './db';
import { mintKey, verifyKey, type ApiKey } from './apikeys';
import {
	createDelegatedKey,
	listKeysForCaller,
	revokeKeyForCaller,
	isInCallerSubtree,
	KeyError
} from './keymanagement';
import type { WriteMeta } from './catalog';

let dir: string;
let db: Database.Database;

const OWNER_SCOPES = [
	'products:read',
	'products:write',
	'orders:read',
	'subs:read',
	'subs:write',
	'keys:read',
	'keys:create'
];

function metaFor(caller: ApiKey): WriteMeta {
	return {
		keyId: caller.id,
		requestId: 'req-keys',
		path: '/api/v1/keys',
		method: 'POST',
		scopeUsed: 'keys:create',
		table: 'api_keys'
	};
}

function keyRow(id: number): Record<string, unknown> {
	return db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as Record<string, unknown>;
}

function callerFor(id: number): ApiKey {
	const row = keyRow(id);
	return {
		id: Number(row.id),
		prefix: String(row.prefix),
		name: String(row.name),
		scopes: JSON.parse(String(row.scopes)),
		parentKeyId: row.parent_key_id === null ? null : Number(row.parent_key_id),
		status: String(row.status),
		expiresAt: (row.expires_at as string | null) ?? null,
		lastUsedAt: (row.last_used_at as string | null) ?? null,
		createdAt: (row.created_at as string | null) ?? null
	};
}

function auditText(): string {
	const rows = db.prepare('SELECT * FROM api_key_audit').all() as Array<Record<string, unknown>>;
	return JSON.stringify(rows);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-keys-'));
	db = new Database(join(dir, 'test.db'));
	db.pragma('journal_mode = WAL');
	applySchema(db);
	db.prepare('DELETE FROM api_key_audit').run();
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('createDelegatedKey', () => {
	function owner(): ApiKey {
		return callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
	}

	it('mints a child with a subset of the caller scopes and returns the plaintext once', () => {
		const caller = owner();
		const result = createDelegatedKey(db, metaFor(caller), caller, {
			name: 'the muse',
			scopes: ['products:read', 'orders:read']
		});
		expect(result.plaintext.startsWith('ofc_live_')).toBe(true);
		// Stored sorted, so they compare and read predictably.
		expect(result.key.scopes).toEqual(['orders:read', 'products:read']);
		expect(result.key.parent_key_id).toBe(caller.id);
		// The response carries no hash, ever.
		expect(JSON.stringify(result.key)).not.toContain('key_hash');
	});

	it('mints a key that actually works', () => {
		const caller = owner();
		const result = createDelegatedKey(db, metaFor(caller), caller, {
			name: 'the muse',
			scopes: ['products:read']
		});
		const verified = verifyKey(db, result.plaintext);
		expect(verified.ok).toBe(true);
	});

	it('NEVER writes the plaintext into the audit log', () => {
		// The single most important property in this file: the secret exists in one
		// response and nowhere else, for ever.
		const caller = owner();
		const result = createDelegatedKey(db, metaFor(caller), caller, {
			name: 'the muse',
			scopes: ['products:read']
		});
		const audit = auditText();
		expect(audit).not.toContain(result.plaintext);
		// Not even the secret half on its own.
		const secret = result.plaintext.split('_').slice(3).join('_');
		expect(secret.length).toBeGreaterThan(20);
		expect(audit).not.toContain(secret);
		// The prefix IS recorded — that is the whole point of a lookup prefix.
		expect(audit).toContain(result.key.prefix);
	});

	it('refuses scopes the caller does not itself hold', () => {
		const caller = owner();
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'too much',
				scopes: ['products:read', 'charges:create']
			})
		).toThrow(KeyError);
	});

	it('refuses charges:offsession even from a caller holding charges:create', () => {
		const caller = callerFor(
			mintKey(db, { name: 'charger', scopes: ['charges:create', 'keys:create'] }).id
		);
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'offsession please',
				scopes: ['charges:offsession']
			})
		).toThrow(KeyError);
	});

	it('refuses an empty scope list', () => {
		const caller = owner();
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, { name: 'nothing', scopes: [] })
		).toThrow(KeyError);
	});

	it('refuses an unknown scope', () => {
		const caller = owner();
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, { name: 'bad', scopes: ['products:delete'] })
		).toThrow(KeyError);
	});

	it('requires a name', () => {
		const caller = owner();
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, { scopes: ['products:read'] })
		).toThrow(KeyError);
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, { name: '   ', scopes: ['products:read'] })
		).toThrow(KeyError);
	});

	it('REFUSES a body that tries to nominate its own parent', () => {
		// Silently ignoring it would be worse: the caller would believe it had minted
		// a root key and would hand out something that does not do what they think.
		const caller = owner();
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'root please',
				scopes: ['products:read'],
				parent_key_id: null
			})
		).toThrow(KeyError);
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'root please',
				scopes: ['products:read'],
				created_by_key_id: 1
			})
		).toThrow(KeyError);
	});

	it('clamps a child expiry to the parent lifetime', () => {
		const parentId = mintKey(db, {
			name: 'contractor',
			scopes: OWNER_SCOPES,
			expiresAt: '2027-01-01T00:00:00.000Z'
		}).id;
		const caller = callerFor(parentId);
		const result = createDelegatedKey(db, metaFor(caller), caller, {
			name: 'laundered',
			scopes: ['products:read'],
			expires_at: '2030-01-01T00:00:00.000Z'
		});
		// A 30-day grant must not become a standing one by way of a child.
		expect(result.key.expires_at).toBe('2027-01-01T00:00:00.000Z');
	});

	it('refuses an unparseable expiry rather than minting a permanent key', () => {
		const caller = owner();
		expect(() =>
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'never',
				scopes: ['products:read'],
				expires_at: 'never'
			})
		).toThrow(KeyError);
	});

	it('writes one audit row naming the new key', () => {
		const caller = owner();
		const result = createDelegatedKey(db, metaFor(caller), caller, {
			name: 'the muse',
			scopes: ['products:read']
		});
		const rows = db.prepare('SELECT * FROM api_key_audit').all() as Array<Record<string, unknown>>;
		expect(rows).toHaveLength(1);
		expect(rows[0].target_table).toBe('api_keys');
		expect(String(rows[0].target_id)).toBe(String(result.key.id));
	});
});

describe('listKeysForCaller', () => {
	it('returns the caller and its descendants', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		const child = createDelegatedKey(db, metaFor(root), root, {
			name: 'child',
			scopes: ['products:read', 'keys:create']
		});
		const childCaller = callerFor(child.key.id);
		const grandchild = createDelegatedKey(db, metaFor(childCaller), childCaller, {
			name: 'grandchild',
			scopes: ['products:read']
		});

		const ids = listKeysForCaller(db, root).items.map((k) => k.id);
		expect(ids).toContain(root.id);
		expect(ids).toContain(child.key.id);
		expect(ids).toContain(grandchild.key.id);
	});

	it('does NOT reveal the caller parent or siblings', () => {
		// A delegate enumerating the owner's keys learns every scope in the system —
		// a map of what to attack. It sees only what it is responsible for.
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		const childA = createDelegatedKey(db, metaFor(root), root, {
			name: 'A',
			scopes: ['products:read', 'keys:read']
		});
		const childB = createDelegatedKey(db, metaFor(root), root, {
			name: 'B',
			scopes: ['subs:write']
		});

		const visible = listKeysForCaller(db, callerFor(childA.key.id)).items.map((k) => k.id);
		expect(visible).toEqual([childA.key.id]);
		expect(visible).not.toContain(root.id);
		expect(visible).not.toContain(childB.key.id);
	});

	it('never includes the hash', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		expect(JSON.stringify(listKeysForCaller(db, root).items)).not.toContain('key_hash');
	});
});

describe('revokeKeyForCaller', () => {
	function tree() {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		const child = createDelegatedKey(db, metaFor(root), root, {
			name: 'child',
			scopes: ['products:read', 'keys:create']
		});
		const childCaller = callerFor(child.key.id);
		const grandchild = createDelegatedKey(db, metaFor(childCaller), childCaller, {
			name: 'grandchild',
			scopes: ['products:read']
		});
		return { root, child: child.key, grandchild: grandchild.key };
	}

	it('revokes a descendant and cascades to ITS descendants', () => {
		const { root, child, grandchild } = tree();
		const result = revokeKeyForCaller(db, metaFor(root), root, child.id);
		expect(result.revoked).toBe(2);
		expect(keyRow(child.id).status).toBe('revoked');
		expect(keyRow(grandchild.id).status).toBe('revoked');
		// And the root itself is untouched.
		expect(keyRow(root.id).status).toBe('active');
	});

	it('lets a key revoke itself, taking its whole subtree with it', () => {
		const { child, grandchild } = tree();
		const childCaller = callerFor(child.id);
		const result = revokeKeyForCaller(db, metaFor(childCaller), childCaller, child.id);
		expect(result.revoked).toBe(2);
		expect(keyRow(grandchild.id).status).toBe('revoked');
	});

	it('refuses to revoke the caller PARENT, and 404s rather than confirming it exists', () => {
		const { root, child } = tree();
		const childCaller = callerFor(child.id);
		let thrown: unknown;
		try {
			revokeKeyForCaller(db, metaFor(childCaller), childCaller, root.id);
		} catch (err) {
			thrown = err;
		}
		// 404, not 403: confirming that key id 1 exists is itself information.
		expect(thrown).toMatchObject({ status: 404 });
		expect(keyRow(root.id).status).toBe('active');
	});

	it('refuses to revoke a SIBLING', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		const a = createDelegatedKey(db, metaFor(root), root, {
			name: 'A',
			scopes: ['products:read', 'keys:create']
		});
		const b = createDelegatedKey(db, metaFor(root), root, { name: 'B', scopes: ['products:read'] });
		expect(() =>
			revokeKeyForCaller(db, metaFor(callerFor(a.key.id)), callerFor(a.key.id), b.key.id)
		).toThrow(KeyError);
		expect(keyRow(b.key.id).status).toBe('active');
	});

	it('404s on a key that does not exist', () => {
		const { root } = tree();
		expect(() => revokeKeyForCaller(db, metaFor(root), root, 999999)).toThrow(KeyError);
	});

	it('is idempotent: revoking an already-revoked key reports zero changes, not an error', () => {
		const { root, child } = tree();
		revokeKeyForCaller(db, metaFor(root), root, child.id);
		const again = revokeKeyForCaller(db, metaFor(root), root, child.id);
		expect(again.revoked).toBe(0);
	});

	it('writes an audit row for the revocation', () => {
		const { root, child } = tree();
		db.prepare('DELETE FROM api_key_audit').run();
		revokeKeyForCaller(db, metaFor(root), root, child.id);
		const rows = db.prepare('SELECT * FROM api_key_audit').all() as Array<Record<string, unknown>>;
		expect(rows).toHaveLength(1);
		expect(String(rows[0].target_id)).toBe(String(child.id));
	});
});

describe('isInCallerSubtree', () => {
	/**
	 * THE PREVIOUS VERSION OF THIS TEST PROVED NOTHING, and it was the test written
	 * specifically to prove the cycle trap had been handled.
	 *
	 * It built `a -> b -> a` and then asserted `isInCallerSubtree(db, 999999, a)`.
	 * Key 999999 does not exist, so the very first lookup returned undefined and the
	 * function answered `false` without ever visiting a or b. The cycle guard had no
	 * covering test at all — the test passed with every guard deleted.
	 *
	 * A cycled key has to be on the side being walked, and the key being searched
	 * for has to be one the walk will never reach.
	 */
	it('terminates on a parent cycle instead of spinning for ever', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] }).id;
		const b = mintKey(db, { name: 'b', scopes: ['products:read'] }).id;
		const outsider = mintKey(db, { name: 'outsider', scopes: ['products:read'] }).id;
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(b, a);
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(a, b);

		// The recursion has to enter that loop and come back out.
		expect(isInCallerSubtree(db, a, outsider)).toBe(false);
		expect(isInCallerSubtree(db, outsider, a)).toBe(false);
		// And the cycle members ARE descendants of one another, which is the correct
		// reading of the data as it stands.
		expect(isInCallerSubtree(db, a, b)).toBe(true);
		expect(isInCallerSubtree(db, b, a)).toBe(true);
	});

	it('lists a cycled subtree without hanging either', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] }).id;
		const b = mintKey(db, { name: 'b', scopes: ['products:read'] }).id;
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(b, a);
		db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(a, b);
		const ids = listKeysForCaller(db, callerFor(a)).items.map((k) => k.id);
		expect([...ids].sort()).toEqual([a, b].sort());
	});

	it('is true for the key itself', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] }).id;
		expect(isInCallerSubtree(db, a, a)).toBe(true);
	});

	it('is false for a key that does not exist', () => {
		const a = mintKey(db, { name: 'a', scopes: ['products:read'] }).id;
		expect(isInCallerSubtree(db, 999999, a)).toBe(false);
	});
});

describe('views never leak the hash, whatever the row looks like', () => {
	it('lists a key whose scopes blob is corrupt as holding NOTHING', () => {
		// A corrupt blob must not throw a 500 at a reader, and must certainly not be
		// treated as "all scopes". rowToKey in apikeys.ts fails the same way.
		const id = mintKey(db, { name: 'corrupt', scopes: ['products:read'] }).id;
		// Read the caller BEFORE corrupting the row: the test helper parses scopes and
		// would throw first, which would have been the harness failing, not the code.
		const caller = callerFor(id);
		db.prepare('UPDATE api_keys SET scopes = ? WHERE id = ?').run('{not json', id);
		const listed = listKeysForCaller(db, caller).items;
		expect(listed[0].scopes).toEqual([]);
	});

	it('returns nulls as nulls rather than the string "null"', () => {
		const id = mintKey(db, { name: 'plain', scopes: ['products:read'] }).id;
		const view = listKeysForCaller(db, callerFor(id)).items[0];
		expect(view.expires_at).toBeNull();
		expect(view.last_used_at).toBeNull();
		expect(view.parent_key_id).toBeNull();
	});

	it('never includes key_hash in a revoke response either', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		const child = createDelegatedKey(db, metaFor(root), root, {
			name: 'child',
			scopes: ['products:read']
		});
		const result = revokeKeyForCaller(db, metaFor(root), root, child.key.id);
		expect(JSON.stringify(result)).not.toContain('key_hash');
		expect(result.key?.status).toBe('revoked');
	});

	it('refuses to mint from a REVOKED caller', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		db.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").run(root.id);
		expect(() =>
			createDelegatedKey(db, metaFor(root), root, { name: 'child', scopes: ['products:read'] })
		).toThrow(KeyError);
	});

	it('refuses a scopes value that is not an array at all', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		expect(() =>
			createDelegatedKey(db, metaFor(root), root, { name: 'child', scopes: 'products:read' })
		).toThrow(KeyError);
	});

	it('refuses an over-long key name', () => {
		const root = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		expect(() =>
			createDelegatedKey(db, metaFor(root), root, {
				name: 'x'.repeat(101),
				scopes: ['products:read']
			})
		).toThrow(KeyError);
	});
});

describe('membership, listing and the revoke cascade agree at any depth', () => {
	/**
	 * The first version had a BOUNDED walk for membership and an UNBOUNDED CTE for
	 * listing, so past 64 links `GET /api/v1/keys` listed a descendant that `DELETE`
	 * then called "No such key" — about a key the same API had just returned. Both
	 * now use one shared fragment, and `revokeKey`'s cascade already used that same
	 * shape, so all three cannot drift apart.
	 *
	 * mintKey refuses to CREATE a chain this deep, so it is built in SQL: the case
	 * exists for corrupt or hand-edited data, which is what cannot arrive through
	 * the API.
	 */
	it('a 70-link chain is listed, matched and revoked consistently', () => {
		let parent: number | null = null;
		let deepest = 0;
		const ids: number[] = [];
		for (let i = 0; i < 70; i++) {
			const id = mintKey(db, { name: `link-${i}`, scopes: ['products:read'] }).id;
			if (parent !== null) {
				db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(parent, id);
			}
			parent = id;
			deepest = id;
			ids.push(id);
		}
		const rootId = ids[0];
		const rootCaller = callerFor(rootId);

		const listed = listKeysForCaller(db, rootCaller, { limit: 100 }).items.map((k) => k.id);
		expect(listed).toContain(deepest);
		expect(isInCallerSubtree(db, deepest, rootId)).toBe(true);

		const result = revokeKeyForCaller(db, metaFor(rootCaller), rootCaller, rootId);
		expect(result.revoked).toBe(70);
		expect(keyRow(deepest).status).toBe('revoked');
	});
});

describe('guards added after the review', () => {
	function owner(): ApiKey {
		return callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
	}

	it('refuses an expiry that is already in the past', () => {
		// It used to return 201 with a plaintext that verifyKey rejects as expired on
		// its very first use — a credential born dead, with nothing in the response to
		// say so.
		const caller = owner();
		expect(() =>
			createDelegatedKey(
				db,
				metaFor(caller),
				caller,
				{ name: 'dead', scopes: ['products:read'], expires_at: '2020-01-01T00:00:00.000Z' },
				{ now: new Date('2026-12-16T12:00:00.000Z') }
			)
		).toThrow(KeyError);
	});

	it('accepts an expiry in the future', () => {
		const caller = owner();
		const result = createDelegatedKey(
			db,
			metaFor(caller),
			caller,
			{ name: 'alive', scopes: ['products:read'], expires_at: '2027-06-01T00:00:00.000Z' },
			{ now: new Date('2026-12-16T12:00:00.000Z') }
		);
		expect(result.key.expires_at).toBe('2027-06-01T00:00:00.000Z');
	});

	it('caps the scopes array so a refusal cannot be used to flood the audit table', () => {
		// The refusal MESSAGE is written verbatim into api_key_audit.after_json, so an
		// uncapped array let a caller push most of a 512KB body into the audit table
		// per request, 120 times a minute.
		const caller = owner();
		const flood = Array.from({ length: 500 }, (_, i) => `bogus:${'x'.repeat(200)}${i}`);
		let thrown: unknown;
		try {
			createDelegatedKey(db, metaFor(caller), caller, { name: 'flood', scopes: flood });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toMatchObject({ status: 422, field: 'scopes' });
		// And the message itself stays short.
		expect((thrown as Error).message.length).toBeLessThan(600);
	});

	it('names only the first few invalid scopes, truncated', () => {
		const caller = owner();
		const bogus = ['a:'.repeat(100), 'b:bad', 'c:bad', 'd:bad', 'e:bad', 'f:bad', 'g:bad'];
		let thrown: unknown;
		try {
			createDelegatedKey(db, metaFor(caller), caller, { name: 'bogus', scopes: bogus });
		} catch (err) {
			thrown = err;
		}
		expect((thrown as Error).message).toContain('and 2 more');
	});

	it('audits the create as 201, which is what the caller actually receives', () => {
		const caller = owner();
		createDelegatedKey(db, metaFor(caller), caller, { name: 'child', scopes: ['products:read'] });
		const row = db
			.prepare('SELECT status_code FROM api_key_audit ORDER BY id DESC LIMIT 1')
			.get() as {
			status_code: number;
		};
		expect(row.status_code).toBe(201);
	});

	it('blames parent_key_id, not scopes, when the depth cap is what refused', () => {
		// The message was always accurate; the FIELD said "scopes", which is the field
		// an automated client branches on, so it sent the caller to fix the wrong thing.
		let parent: number | null = null;
		let deepest = 0;
		for (let i = 0; i < 64; i++) {
			const id = mintKey(db, { name: `d-${i}`, scopes: ['products:read', 'keys:create'] }).id;
			if (parent !== null) {
				db.prepare('UPDATE api_keys SET parent_key_id = ? WHERE id = ?').run(parent, id);
			}
			parent = id;
			deepest = id;
		}
		const caller = callerFor(deepest);
		let thrown: unknown;
		try {
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'too deep',
				scopes: ['products:read']
			});
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toMatchObject({ status: 422, field: 'parent_key_id' });
	});

	it('blames parent_key_id when the parent is revoked', () => {
		const caller = owner();
		db.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").run(caller.id);
		let thrown: unknown;
		try {
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'orphan',
				scopes: ['products:read']
			});
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toMatchObject({ field: 'parent_key_id' });
	});

	it('pages the subtree and hands back a usable cursor', () => {
		const root = owner();
		for (let i = 0; i < 7; i++) {
			createDelegatedKey(db, metaFor(root), root, { name: `c-${i}`, scopes: ['products:read'] });
		}
		const first = listKeysForCaller(db, root, { limit: 3 });
		expect(first.items).toHaveLength(3);
		expect(first.nextCursor).not.toBeNull();

		const second = listKeysForCaller(db, root, { limit: 3, after: first.nextCursor });
		expect(second.items).toHaveLength(3);
		// Keyset, so no overlap between pages.
		const firstIds = first.items.map((k) => k.id);
		expect(second.items.every((k) => !firstIds.includes(k.id))).toBe(true);

		const third = listKeysForCaller(db, root, { limit: 3, after: second.nextCursor });
		expect(third.items).toHaveLength(2); // 1 root + 7 children = 8 total
		expect(third.nextCursor).toBeNull();
	});

	it('ignores a nonsense cursor rather than failing the read', () => {
		const root = owner();
		createDelegatedKey(db, metaFor(root), root, { name: 'c', scopes: ['products:read'] });
		const page = listKeysForCaller(db, root, { after: 'not-a-number' });
		expect(page.items.length).toBeGreaterThan(0);
	});
});

describe('a refusal names the field the caller can actually act on', () => {
	it('blames SCOPES when the scope ceiling is what refused, not the parent', () => {
		// assertSubset throws "scopes exceed parent key: …", which contains the words
		// "parent key". A plain substring ladder labelled the most common refusal of
		// all — asking for more than you hold — as a problem with the parent key.
		const caller = callerFor(mintKey(db, { name: 'owner', scopes: OWNER_SCOPES }).id);
		let thrown: unknown;
		try {
			createDelegatedKey(db, metaFor(caller), caller, {
				name: 'greedy',
				scopes: ['charges:create']
			});
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toMatchObject({ status: 422, field: 'scopes' });
		expect((thrown as Error).message).toContain('scopes exceed');
	});
});
