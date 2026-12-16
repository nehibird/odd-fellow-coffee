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
	isUnguardedApiV1Response,
	unguardedApiV1Refusal,
	pruneAuditLog,
	withScope,
	isAnonymousApiV1Write,
	apiError,
	AUDIT_RETENTION_DAYS,
	type ApiLimiters,
	parseJsonBody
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

describe('structural guard — a route that forgets authorize() must not serve', () => {
	const res = (status: number, headers: Record<string, string> = {}) =>
		new Response(null, { status, headers });

	it('flags an /api/v1 response that never went through the envelope', () => {
		// The gap this closes: route files are outside the vitest collection and
		// nothing in the type system requires a handler to call authorize(). A PR3
		// route that simply forgets it would be UNAUTHENTICATED and no gate notices.
		expect(isUnguardedApiV1Response('/api/v1/products', res(200))).toBe(true);
		expect(isUnguardedApiV1Response('/api/v1/orders/12', res(200))).toBe(true);
	});

	it('passes a response that carries the envelope request id', () => {
		expect(isUnguardedApiV1Response('/api/v1/products', res(200, { 'x-request-id': 'abc' }))).toBe(
			false
		);
		expect(isUnguardedApiV1Response('/api/v1/products', res(401, { 'x-request-id': 'abc' }))).toBe(
			false
		);
	});

	it('ignores routes outside /api/v1', () => {
		for (const p of ['/', '/shop', '/api/products', '/api/admin/orders', '/api/v1x/products'])
			expect(isUnguardedApiV1Response(p, res(200))).toBe(false);
	});

	it('does not flag a router 404 or 405, which never reached a handler', () => {
		// Those are "no such endpoint", not "an endpoint served without auth".
		expect(isUnguardedApiV1Response('/api/v1/nope', res(404))).toBe(false);
		expect(isUnguardedApiV1Response('/api/v1/products', res(405))).toBe(false);
	});

	it('flags a 500 as well — a handler that threw before authorizing still leaks shape', () => {
		expect(isUnguardedApiV1Response('/api/v1/products', res(500))).toBe(true);
	});

	it('produces a refusal that says nothing about the resource', () => {
		const refusal = unguardedApiV1Refusal('req-9');
		expect(refusal.status).toBe(500);
		expect(refusal.headers.get('x-request-id')).toBe('req-9');
		expect(refusal.headers.get('cache-control')).toBe('no-store');
	});

	it('the refusal body is the standard envelope', async () => {
		const body = await unguardedApiV1Refusal('req-9').json();
		expect(body).toEqual({
			ok: false,
			data: null,
			error: {
				code: 'guard_missing',
				message: 'This endpoint is misconfigured and was not served.'
			}
		});
	});
});

describe('audit retention', () => {
	/**
	 * Seeds through recordAudit so the row carries the format PRODUCTION writes —
	 * `CURRENT_TIMESTAMP`, i.e. `YYYY-MM-DD HH:MM:SS` with a SPACE — then back-dates
	 * it in that same format. The previous tests inserted ISO strings with a `T`,
	 * a shape nothing in production produces, so they passed while the prune was
	 * deleting rows up to a day inside the window.
	 */
	const seedAudit = (keyId: number, path: string, backdateTo?: string) => {
		recordAudit(db, { keyId, method: 'GET', path, statusCode: 200 });
		if (backdateTo) {
			db.prepare('UPDATE api_key_audit SET ts = ? WHERE path = ?').run(backdateTo, path);
		}
	};

	it('uses the timestamp format the database actually stores', () => {
		const { id } = mint(['products:read']);
		recordAudit(db, { keyId: id, method: 'GET', path: '/fmt', statusCode: 200 });
		const row = db.prepare("SELECT ts FROM api_key_audit WHERE path = '/fmt'").get() as {
			ts: string;
		};
		// Space at position 10, not 'T'. This is the assumption the prune depends on.
		expect(row.ts).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	});

	it('does NOT delete a row that is inside the window on the cutoff day', () => {
		// The exact regression: ' ' (0x20) < 'T' (0x54), so under a plain string
		// comparison every row from the cutoff DAY sorted below an ISO cutoff
		// whatever its time, and rows half a day inside the window were deleted.
		const { id } = mint(['products:read']);
		const now = new Date('2026-12-16T00:00:00.000Z');
		const cutoffDay = new Date(now.getTime() - AUDIT_RETENTION_DAYS * 86_400_000);
		const insideByHours = new Date(cutoffDay.getTime() + 12 * 3600_000)
			.toISOString()
			.slice(0, 19)
			.replace('T', ' ');

		seedAudit(id, '/inside', insideByHours);
		expect(pruneAuditLog(db, AUDIT_RETENTION_DAYS, now)).toBe(0);
		expect((db.prepare('SELECT COUNT(*) AS c FROM api_key_audit').get() as { c: number }).c).toBe(
			1
		);
	});

	it('deletes rows genuinely past the window and keeps the rest', () => {
		const { id } = mint(['products:read']);
		seedAudit(id, '/old', '2026-01-01 00:00:00');
		seedAudit(id, '/recent', '2026-12-14 00:00:00');

		const removed = pruneAuditLog(db, AUDIT_RETENTION_DAYS, new Date('2026-12-16T00:00:00.000Z'));
		expect(removed).toBe(1);
		const left = db.prepare('SELECT path FROM api_key_audit').all() as { path: string }[];
		expect(left.map((r) => r.path)).toEqual(['/recent']);
	});

	it('also handles an ISO-shaped row, in case one was ever written that way', () => {
		const { id } = mint(['products:read']);
		seedAudit(id, '/iso', '2026-01-01T00:00:00.000Z');
		expect(pruneAuditLog(db, AUDIT_RETENTION_DAYS, new Date('2026-12-16T00:00:00.000Z'))).toBe(1);
	});

	it('is driven by the window it is given, not a hardcoded one', () => {
		const { id } = mint(['products:read']);
		seedAudit(id, '/x', '2026-12-10 00:00:00');
		expect(pruneAuditLog(db, 1, new Date('2026-12-16T00:00:00.000Z'))).toBe(1);
	});

	it('removes a backlog larger than one batch', () => {
		// Batched to avoid holding the shared write lock; the loop must still finish
		// the job rather than stopping after the first 500.
		const { id } = mint(['products:read']);
		const insert = db.prepare(
			'INSERT INTO api_key_audit (key_id, ts, method, path, status_code) VALUES (?,?,?,?,?)'
		);
		for (let i = 0; i < 1200; i++) insert.run(id, '2026-01-01 00:00:00', 'GET', `/b${i}`, 200);
		expect(pruneAuditLog(db, AUDIT_RETENTION_DAYS, new Date('2026-12-16T00:00:00.000Z'))).toBe(
			1200
		);
		expect((db.prepare('SELECT COUNT(*) AS c FROM api_key_audit').get() as { c: number }).c).toBe(
			0
		);
	});
});

describe('apiError — the general envelope', () => {
	it('carries status, code, message and the standard headers', async () => {
		const res = apiError(404, 'unknown_resource', 'No such resource.', 'req-404');
		expect(res.status).toBe(404);
		expect(res.headers.get('x-request-id')).toBe('req-404');
		expect(res.headers.get('cache-control')).toBe('no-store');
		expect(res.headers.get('vary')).toBe('Authorization');
		expect(await res.json()).toEqual({
			ok: false,
			data: null,
			error: { code: 'unknown_resource', message: 'No such resource.' }
		});
	});

	it('always sets x-request-id, which is what the structural guard looks for', () => {
		// An error response without it would be refused by the hook as unguarded.
		const res = apiError(422, 'bad_input', 'nope', 'req-1');
		expect(isUnguardedApiV1Response('/api/v1/products', res)).toBe(false);
	});

	it('merges extra headers without losing the defaults', () => {
		const res = apiError(429, 'rate_limited', 'slow', 'req-2', { 'retry-after': '30' });
		expect(res.headers.get('retry-after')).toBe('30');
		expect(res.headers.get('cache-control')).toBe('no-store');
	});
});

describe('withScope — authorization is structurally PRIOR to the handler', () => {
	const req = (headers: Record<string, string> = {}) =>
		new Request('https://x/api/v1/products', { method: 'PATCH', headers });

	it('does not run the handler at all when the key is missing', async () => {
		// The gap this closes: the hooks guard runs AFTER resolve(), so it withholds
		// the RESPONSE but the mutation has already landed. Here the handler is
		// unreachable without authorization — there is nothing to withhold.
		let ran = false;
		const res = await withScope(
			{ request: req(), url: new URL('https://x/api/v1/products'), db },
			'products:write',
			async () => {
				ran = true;
				return new Response('should never happen');
			},
			{ limiters, now }
		);
		expect(ran).toBe(false);
		expect(res.status).toBe(401);
	});

	it('does not run the handler when the key lacks the scope', async () => {
		const { plaintext } = mint(['products:read']);
		let ran = false;
		const res = await withScope(
			{
				request: req({ authorization: `Bearer ${plaintext}` }),
				url: new URL('https://x/api/v1/products'),
				db
			},
			'products:write',
			async () => {
				ran = true;
				return new Response('should never happen');
			},
			{ limiters, now }
		);
		expect(ran).toBe(false);
		expect(res.status).toBe(403);
	});

	it('runs the handler with the verified key once authorized', async () => {
		const { plaintext, id } = mint(['products:write']);
		const res = await withScope(
			{
				request: req({ authorization: `Bearer ${plaintext}` }),
				url: new URL('https://x/api/v1/products'),
				db
			},
			'products:write',
			async ({ key, requestId }) => {
				expect(key.id).toBe(id);
				expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
				return apiSuccess({ done: true }, requestId);
			},
			{ limiters, now }
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, data: { done: true } });
	});

	it('turns a handler throw into an envelope, never a raw stack', async () => {
		const { plaintext } = mint(['products:write']);
		const res = await withScope(
			{
				request: req({ authorization: `Bearer ${plaintext}` }),
				url: new URL('https://x/api/v1/products'),
				db
			},
			'products:write',
			async () => {
				throw new Error('SQLITE_CONSTRAINT: products.price_cents something secret');
			},
			{ limiters, now }
		);
		expect(res.status).toBe(500);
		const body = await res.json();
		expect(body.error.code).toBe('internal_error');
		// The message must not carry the exception text.
		expect(JSON.stringify(body)).not.toContain('SQLITE_CONSTRAINT');
		expect(res.headers.get('x-request-id')).toBeTruthy();
	});

	it('still refuses an undeclared scope loudly rather than running the handler', async () => {
		const { plaintext } = mint(['products:write']);
		let ran = false;
		await expect(
			withScope(
				{
					request: req({ authorization: `Bearer ${plaintext}` }),
					url: new URL('https://x/api/v1/products'),
					db
				},
				'products:destroy',
				async () => {
					ran = true;
					return new Response('no');
				},
				{ limiters, now }
			)
		).rejects.toThrow(/unknown scope/);
		expect(ran).toBe(false);
	});
});

describe('isAnonymousApiV1Write — the pre-resolve floor', () => {
	it('flags a mutating /api/v1 request with no credentials', () => {
		for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'patch'])
			expect(isAnonymousApiV1Write('/api/v1/products', m, null)).toBe(true);
	});

	it('does not flag one that carries a bearer token', () => {
		expect(isAnonymousApiV1Write('/api/v1/products', 'PATCH', 'Bearer abc')).toBe(false);
	});

	it('does not flag a malformed scheme as credentialled', () => {
		// A Basic header is not credentials for this API; it must still be refused.
		expect(isAnonymousApiV1Write('/api/v1/products', 'PATCH', 'Basic abc')).toBe(true);
	});

	it('leaves reads to withScope and the backstop', () => {
		for (const m of ['GET', 'HEAD', 'OPTIONS'])
			expect(isAnonymousApiV1Write('/api/v1/products', m, null)).toBe(false);
	});

	it('ignores everything outside /api/v1', () => {
		for (const p of ['/api/checkout', '/api/admin/products', '/api/v1x/products', '/'])
			expect(isAnonymousApiV1Write(p, 'POST', null)).toBe(false);
	});
});

describe('parseJsonBody', () => {
	function req(body: string): Request {
		return new Request('http://x/api/v1/products', { method: 'POST', body });
	}

	it('returns the object for a JSON object body', async () => {
		expect(await parseJsonBody(req('{"name":"House Blend"}'))).toEqual({ name: 'House Blend' });
	});

	it('returns null for malformed JSON', async () => {
		expect(await parseJsonBody(req('{nope'))).toBeNull();
	});

	it('returns null for a body that is not an object', async () => {
		for (const body of ['"a string"', '42', 'null', '[1,2]']) {
			expect(await parseJsonBody(req(body))).toBeNull();
		}
	});
});

describe('withScope and a transient database failure', () => {
	it('answers 503, not "misconfigured", when the key lookup throws', async () => {
		// authorize() runs a real query. web and admin share the SQLite file, so
		// SQLITE_BUSY past the busy_timeout is expected. Letting it escape made the
		// hooks backstop rewrite it to guard_missing / "endpoint is misconfigured" —
		// a retryable lock conflict diagnosed as a permanent config fault.
		const broken = {
			prepare() {
				throw new Error('SQLITE_BUSY: database is locked');
			}
		} as unknown as Database.Database;

		let ran = false;
		const res = await withScope(
			{
				request: new Request('http://x/api/v1/products', {
					method: 'POST',
					headers: { authorization: 'Bearer ofc_live_aaaaaaaaaaaa_' + 'b'.repeat(64) }
				}),
				url: new URL('http://x/api/v1/products'),
				db: broken
			},
			'products:write',
			() => {
				ran = true;
				return new Response('nope');
			}
		);

		expect(ran).toBe(false);
		expect(res.status).toBe(503);
		const payload = await res.json();
		expect(payload.error.code).toBe('temporarily_unavailable');
		// The driver's text names the database file; it must not be returned.
		expect(JSON.stringify(payload)).not.toMatch(/SQLITE_BUSY/);
		expect(res.headers.get('x-request-id')).toBeTruthy();
	});

	it('still throws loudly for an undeclared scope, which is a programmer error', async () => {
		await expect(
			withScope(
				{
					request: new Request('http://x/api/v1/products', { method: 'POST' }),
					url: new URL('http://x/api/v1/products'),
					db: {} as unknown as Database.Database
				},
				'products:destroy',
				() => new Response('nope')
			)
		).rejects.toThrow(/unknown scope/);
	});
});
