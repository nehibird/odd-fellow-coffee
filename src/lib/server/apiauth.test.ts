import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { applySchema } from './db';
import { mintKey } from './apikeys';
import {
	parseBearer,
	authorize,
	recordAudit,
	API_RATE_LIMIT_PER_MIN,
	MONEY_RATE_LIMIT_PER_MIN,
	NO_SCOPE,
	createApiLimiters,
	apiSuccess,
	apiFailure,
	newRequestId,
	type ApiLimiters
} from './apiauth';

let dir: string;
let db: Database.Database;
let limiters: ApiLimiters;
const now = new Date('2026-12-16T12:00:00.000Z');

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-apiauth-'));
	db = new Database(join(dir, 'test.db'));
	applySchema(db);
	limiters = createApiLimiters();
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

const mint = (scopes: string[], extra: Record<string, unknown> = {}) =>
	mintKey(db, { name: 'test', scopes, ...extra });

describe('parseBearer', () => {
	it('accepts a well-formed header', () => {
		expect(parseBearer('Bearer abc123')).toBe('abc123');
	});

	it('is case-insensitive on the scheme', () => {
		expect(parseBearer('bearer abc')).toBe('abc');
		expect(parseBearer('BEARER abc')).toBe('abc');
	});

	it('tolerates extra whitespace', () => {
		expect(parseBearer('Bearer    abc  ')).toBe('abc');
	});

	it('rejects anything else', () => {
		for (const bad of [null, '', 'abc', 'Basic abc', 'Bearer', 'Bearer   ', 'Token abc']) {
			expect(parseBearer(bad as string | null)).toBeNull();
		}
	});
});

describe('authorize — 401 vs 403 are distinct', () => {
	it('401 when no header is sent', () => {
		const r = authorize(db, null, 'products:read', { limiters, now });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(401);
		expect(r.code).toBe('missing_credentials');
	});

	it('401 for a malformed token', () => {
		const r = authorize(db, 'Bearer nonsense', 'products:read', { limiters, now });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(401);
	});

	it('401 for an unknown key', () => {
		const r = authorize(db, `Bearer ofc_live_aaaaaaaaaaaa_${'z'.repeat(64)}`, 'products:read', {
			limiters,
			now
		});
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(401);
		expect(r.code).toBe('invalid_key');
	});

	it('200 for a valid key holding the scope', () => {
		const { plaintext } = mint(['products:read']);
		const r = authorize(db, `Bearer ${plaintext}`, 'products:read', { limiters, now });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.key.scopes).toEqual(['products:read']);
	});

	it('403 — not 401 — for a valid key MISSING the scope', () => {
		// The distinction is the point: 401 means "I do not know you", 403 means "I
		// know you and you may not do this". Collapsing them makes a scope bug look
		// like an auth bug.
		const { plaintext } = mint(['products:read']);
		const r = authorize(db, `Bearer ${plaintext}`, 'products:write', { limiters, now });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(403);
		expect(r.code).toBe('insufficient_scope');
		expect(r.message).toContain('products:write');
	});

	it('401 for a revoked key, never 403', () => {
		const { plaintext, id } = mint(['products:read']);
		db.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").run(id);
		const r = authorize(db, `Bearer ${plaintext}`, 'products:read', { limiters, now });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(401);
		expect(r.code).toBe('revoked_key');
	});

	it('401 for an expired key', () => {
		const { plaintext } = mint(['products:read'], { expiresAt: '2026-12-15T00:00:00.000Z' });
		const r = authorize(db, `Bearer ${plaintext}`, 'products:read', { limiters, now });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.status).toBe(401);
		expect(r.code).toBe('expired_key');
	});

	it('authorizes with NO_SCOPE (whoami)', () => {
		const { plaintext } = mint(['products:read']);
		const r = authorize(db, `Bearer ${plaintext}`, NO_SCOPE, { limiters, now });
		expect(r.ok).toBe(true);
	});

	it('THROWS on a scope that is not declared, instead of skipping the check', () => {
		// The fail-open shape this replaces: any falsy scope meant "no authorization
		// required", so a route whose scope lookup missed would have served the
		// request to a key that held nothing relevant, silently.
		const { plaintext } = mint(['products:read']);
		for (const bad of ['', undefined, 'products:destroy', 'PRODUCTS:WRITE']) {
			expect(() =>
				authorize(db, `Bearer ${plaintext}`, bad as unknown as string, { limiters, now })
			).toThrow(/unknown scope/);
		}
	});

	it('never reveals a scope the key does not hold beyond the one requested', () => {
		const { plaintext } = mint(['products:read']);
		const r = authorize(db, `Bearer ${plaintext}`, 'charges:create', { limiters, now });
		// Assert the refusal FIRST. `if (r.ok) return;` on its own makes this test
		// PASS on exactly the regression it exists to catch.
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.message).not.toContain('products:read');
	});
});

describe('authorize — rate limiting', () => {
	it('refuses the request after the limit with 429', () => {
		const { plaintext } = mint(['products:read']);
		const header = `Bearer ${plaintext}`;
		for (let i = 0; i < API_RATE_LIMIT_PER_MIN; i++) {
			expect(authorize(db, header, 'products:read', { limiters, now }).ok).toBe(true);
		}
		const over = authorize(db, header, 'products:read', { limiters, now });
		expect(over.ok).toBe(false);
		if (over.ok) return;
		expect(over.status).toBe(429);
		expect(over.retryAfterSecs).toBeGreaterThan(0);
	});

	it('counts a SCOPE FAILURE too, so probing is not unlimited', () => {
		// A key fishing for endpoints it cannot use must still burn its budget.
		const { plaintext } = mint(['products:read']);
		const header = `Bearer ${plaintext}`;
		for (let i = 0; i < API_RATE_LIMIT_PER_MIN; i++) {
			const r = authorize(db, header, 'products:write', { limiters, now });
			expect(r.ok).toBe(false);
			if (r.ok) return;
			expect(r.status).toBe(403);
		}
		const over = authorize(db, header, 'products:write', { limiters, now });
		expect(over.ok).toBe(false);
		if (over.ok) return;
		expect(over.status).toBe(429);
	});

	it('limits per key, not globally', () => {
		const a = mint(['products:read']);
		const b = mint(['products:read']);
		for (let i = 0; i < API_RATE_LIMIT_PER_MIN; i++) {
			authorize(db, `Bearer ${a.plaintext}`, 'products:read', { limiters, now });
		}
		expect(authorize(db, `Bearer ${a.plaintext}`, 'products:read', { limiters, now }).ok).toBe(
			false
		);
		expect(authorize(db, `Bearer ${b.plaintext}`, 'products:read', { limiters, now }).ok).toBe(
			true
		);
	});

	it('applies EXACTLY the money budget to money endpoints', () => {
		// This asserted `allowed < API_RATE_LIMIT_PER_MIN` (< 120) while looping only
		// 40 times, so the maximum achievable value already satisfied it. Dropping the
		// money limiter entirely left it green. It now pins the actual number.
		const { plaintext } = mint(['charges:create']);
		const header = `Bearer ${plaintext}`;
		let allowed = 0;
		for (let i = 0; i < 40; i++) {
			if (authorize(db, header, 'charges:create', { limiters, now, money: true }).ok) allowed++;
		}
		expect(allowed).toBe(MONEY_RATE_LIMIT_PER_MIN);
	});

	it('shares ONE money budget across a whole delegation tree', () => {
		// Otherwise a key holding keys:create beside charges:create mints N children,
		// each a legitimate strict subset of itself, and collects N times the charge
		// allowance — defeating the only limit on card-not-present charges.
		const root = mint(['charges:create', 'keys:create']);
		const child = mintKey(db, {
			name: 'child',
			scopes: ['charges:create'],
			parentKeyId: root.id
		});
		const grandchild = mintKey(db, {
			name: 'grandchild',
			scopes: ['charges:create'],
			parentKeyId: child.id
		});

		let allowed = 0;
		for (let i = 0; i < 30; i++) {
			for (const k of [root, child, grandchild]) {
				if (
					authorize(db, `Bearer ${k.plaintext}`, 'charges:create', { limiters, now, money: true })
						.ok
				)
					allowed++;
			}
		}
		expect(allowed).toBe(MONEY_RATE_LIMIT_PER_MIN);
	});

	it('does not consume budget for a request that never authenticated', () => {
		// Nothing to key an unauthenticated flood on — that belongs upstream. What
		// matters is that it cannot drain a real key's allowance.
		const { plaintext } = mint(['products:read']);
		for (let i = 0; i < 300; i++)
			authorize(db, 'Bearer garbage', 'products:read', { limiters, now });
		expect(authorize(db, `Bearer ${plaintext}`, 'products:read', { limiters, now }).ok).toBe(true);
	});
});

describe('recordAudit', () => {
	it('writes one row with the key, route and request id', () => {
		const { id } = mint(['products:write']);
		recordAudit(db, {
			keyId: id,
			method: 'PATCH',
			path: '/api/v1/products/12',
			scopeUsed: 'products:write',
			targetTable: 'products',
			targetId: '12',
			requestId: 'req-abc',
			statusCode: 200,
			before: { price_cents: 1399 },
			after: { price_cents: 1499 }
		});
		const row = db.prepare('SELECT * FROM api_key_audit').get() as Record<string, unknown>;
		expect(row.key_id).toBe(id);
		expect(row.method).toBe('PATCH');
		expect(row.path).toBe('/api/v1/products/12');
		expect(row.request_id).toBe('req-abc');
		expect(row.status_code).toBe(200);
		expect(JSON.parse(String(row.before_json))).toEqual({ price_cents: 1399 });
		expect(JSON.parse(String(row.after_json))).toEqual({ price_cents: 1499 });
	});

	it('stores null rather than "undefined" when there is no before/after', () => {
		const { id } = mint(['products:read']);
		recordAudit(db, { keyId: id, method: 'GET', path: '/api/v1/products', statusCode: 200 });
		const row = db.prepare('SELECT before_json, after_json FROM api_key_audit').get() as {
			before_json: string | null;
			after_json: string | null;
		};
		expect(row.before_json).toBeNull();
		expect(row.after_json).toBeNull();
	});

	it('never throws on an unserialisable payload — auditing must not break the request', () => {
		const { id } = mint(['products:write']);
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() =>
			recordAudit(db, { keyId: id, method: 'PATCH', path: '/x', statusCode: 200, after: cyclic })
		).not.toThrow();
		expect((db.prepare('SELECT COUNT(*) AS c FROM api_key_audit').get() as { c: number }).c).toBe(
			1
		);
	});
});

describe('response envelope', () => {
	it('apiSuccess wraps data and echoes the request id', async () => {
		const res = apiSuccess({ hello: 'world' }, 'req-1');
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toBe('application/json');
		expect(res.headers.get('x-request-id')).toBe('req-1');
		expect(await res.json()).toEqual({ ok: true, data: { hello: 'world' }, error: null });
	});

	it('apiSuccess honours a custom status', () => {
		expect(apiSuccess({ id: 1 }, 'req-2', 201).status).toBe(201);
	});

	it('apiFailure carries a machine-readable code and leaks nothing else', async () => {
		const res = apiFailure(
			{ ok: false, status: 403, code: 'insufficient_scope', message: 'nope' },
			'req-3'
		);
		expect(res.status).toBe(403);
		expect(res.headers.get('x-request-id')).toBe('req-3');
		expect(res.headers.get('retry-after')).toBeNull();
		expect(await res.json()).toEqual({
			ok: false,
			data: null,
			error: { code: 'insufficient_scope', message: 'nope' }
		});
	});

	it('apiFailure sets Retry-After only on a 429', () => {
		const limited = apiFailure(
			{ ok: false, status: 429, code: 'rate_limited', message: 'slow down', retryAfterSecs: 42 },
			'r'
		);
		expect(limited.headers.get('retry-after')).toBe('42');

		const unauth = apiFailure({ ok: false, status: 401, code: 'invalid_key', message: 'bad' }, 'r');
		expect(unauth.headers.get('retry-after')).toBeNull();
	});

	it('apiFailure advertises Bearer auth on a 401 only', () => {
		const unauth = apiFailure({ ok: false, status: 401, code: 'invalid_key', message: 'x' }, 'r');
		expect(unauth.headers.get('www-authenticate')).toContain('Bearer');

		const forbidden = apiFailure(
			{ ok: false, status: 403, code: 'insufficient_scope', message: 'x' },
			'r'
		);
		expect(forbidden.headers.get('www-authenticate')).toBeNull();
	});

	it('newRequestId returns distinct ids', () => {
		const a = newRequestId();
		const b = newRequestId();
		expect(a).not.toBe(b);
		expect(a).toMatch(/^[0-9a-f-]{36}$/);
	});
});

describe('recordAudit never breaks the request it is auditing', () => {
	it('swallows a database failure instead of throwing', () => {
		// An audit write that throws would turn a successful mutation into a 500 and
		// could make the caller retry a change that already landed.
		const closedDir = mkdtempSync(join(tmpdir(), 'ofc-audit-closed-'));
		const closed = new Database(join(closedDir, 'x.db'));
		applySchema(closed);
		closed.close();
		expect(() =>
			recordAudit(closed, { keyId: 1, method: 'GET', path: '/x', statusCode: 200 })
		).not.toThrow();
		rmSync(closedDir, { recursive: true, force: true });
	});
});

describe('refusals are audited, but boundedly', () => {
	const opts = () => ({ limiters, now, method: 'GET', path: '/api/v1/whoami' });
	const auditCount = () =>
		(db.prepare('SELECT COUNT(*) AS c FROM api_key_audit').get() as { c: number }).c;

	it('records a revoked key being replayed', () => {
		// The scenario the 401/403 split exists for: a leaked key is revoked and the
		// holder keeps using it. Without a row, nobody can tell afterwards.
		const { plaintext, id } = mint(['products:read']);
		db.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").run(id);

		expect(authorize(db, `Bearer ${plaintext}`, 'products:read', opts()).ok).toBe(false);
		expect(auditCount()).toBe(1);
		const row = db.prepare('SELECT key_id, status_code, after_json FROM api_key_audit').get() as {
			key_id: number;
			status_code: number;
			after_json: string;
		};
		expect(row.key_id).toBe(id);
		expect(row.status_code).toBe(401);
		expect(JSON.parse(row.after_json).refused).toBe('revoked_key');
	});

	it('COALESCES a replayed refusal instead of writing a row per attempt', () => {
		// 50,000 replays of a revoked key must leave evidence, not 50,000 rows and
		// 50,000 write-lock acquisitions on a database shared with the admin app.
		const { plaintext, id } = mint(['products:read']);
		db.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").run(id);
		for (let i = 0; i < 500; i++) authorize(db, `Bearer ${plaintext}`, 'products:read', opts());
		expect(auditCount()).toBe(1);
	});

	it('records a scope refusal', () => {
		const { plaintext } = mint(['products:read']);
		expect(authorize(db, `Bearer ${plaintext}`, 'products:write', opts()).ok).toBe(false);
		const row = db
			.prepare('SELECT status_code, scope_used, after_json FROM api_key_audit')
			.get() as {
			status_code: number;
			scope_used: string;
			after_json: string;
		};
		expect(row.status_code).toBe(403);
		expect(row.scope_used).toBe('products:write');
		expect(JSON.parse(row.after_json).refused).toBe('insufficient_scope');
	});

	it('does NOT audit an anonymous or unknown-key refusal', () => {
		// There is no key to attribute it to, and an unauthenticated flood must not be
		// able to grow the table.
		for (let i = 0; i < 50; i++) {
			authorize(db, null, 'products:read', opts());
			authorize(db, 'Bearer garbage', 'products:read', opts());
			authorize(db, `Bearer ofc_live_aaaaaaaaaaaa_${'z'.repeat(64)}`, 'products:read', opts());
		}
		expect(auditCount()).toBe(0);
	});

	it('writes nothing when the route does not supply method and path', () => {
		const { plaintext, id } = mint(['products:read']);
		db.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?").run(id);
		authorize(db, `Bearer ${plaintext}`, 'products:read', { limiters, now });
		expect(auditCount()).toBe(0);
	});

	it('attributes the refusal to the key, since the secret was proven', () => {
		const { plaintext, id } = mint(['products:read']);
		const r = authorize(db, `Bearer ${plaintext}`, 'products:write', opts());
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.keyId).toBe(id);
	});
});

describe('caching', () => {
	it('forbids storing a per-key response and varies on Authorization', () => {
		const ok = apiSuccess({ a: 1 }, 'r');
		expect(ok.headers.get('cache-control')).toBe('no-store');
		expect(ok.headers.get('vary')).toBe('Authorization');

		const bad = apiFailure(
			{ ok: false, status: 403, code: 'insufficient_scope', message: 'x' },
			'r'
		);
		expect(bad.headers.get('cache-control')).toBe('no-store');
		expect(bad.headers.get('vary')).toBe('Authorization');
	});
});
