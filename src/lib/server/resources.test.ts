import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { applySchema } from './db';
import { SCOPES } from './apikeys';
import {
	RESOURCES,
	getResource,
	listRows,
	getRow,
	parseLimit,
	isReadableSettingKey,
	DEFAULT_PAGE_LIMIT,
	MAX_PAGE_LIMIT,
	isWritableSettingKey
} from './resources';

let dir: string;
let db: Database.Database;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-res-'));
	db = new Database(join(dir, 'test.db'));
	applySchema(db);
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('registry integrity — caught before runtime, not at 2am', () => {
	it('every declared scope is a real scope', () => {
		// A typo here would make authorize() throw on first use of that endpoint.
		for (const [name, def] of Object.entries(RESOURCES)) {
			expect(SCOPES, `${name} declares scope ${def.scope}`).toContain(def.scope);
		}
	});

	it('every declared column actually exists on its table', () => {
		// Otherwise the SELECT is built from the registry and fails at request time
		// with a SQL error, on a route nothing unit-tests.
		for (const [name, def] of Object.entries(RESOURCES)) {
			const actual = new Set(
				(db.prepare(`PRAGMA table_info(${def.table})`).all() as { name: string }[]).map(
					(c) => c.name
				)
			);
			expect(actual.size, `${name}: table ${def.table} exists`).toBeGreaterThan(0);
			for (const col of def.columns) {
				expect(actual.has(col), `${name}.${col} exists on ${def.table}`).toBe(true);
			}
			expect(actual.has(def.idColumn), `${name} idColumn ${def.idColumn} exists`).toBe(true);
		}
	});

	it('never exposes a credential or audit table', () => {
		const forbidden = ['api_keys', 'api_key_audit', 'idempotency_keys', 'processed_stripe_events'];
		for (const def of Object.values(RESOURCES)) {
			expect(forbidden).not.toContain(def.table);
		}
	});

	it('does NOT expose stripe_session_id, which is a reservation credential', () => {
		// releaseCapacity and confirmReservation authorise on this value, so handing
		// it to any read-scoped key hands over the ability to act on the reservation.
		for (const [name, def] of Object.entries(RESOURCES)) {
			expect(def.columns, `${name}`).not.toContain('stripe_session_id');
		}
	});

	it('is frozen, so a caller cannot graft a resource on at runtime', () => {
		expect(Object.isFrozen(RESOURCES)).toBe(true);
	});
});

describe('getResource', () => {
	it('resolves a known resource', () => {
		expect(getResource('products')?.table).toBe('products');
		expect(getResource('slots')?.table).toBe('time_slots');
	});

	it('returns null for an unknown one', () => {
		for (const bad of ['api_keys', 'nope', '', null, undefined])
			expect(getResource(bad as string)).toBeNull();
	});

	it('is not fooled by inherited object properties', () => {
		// `RESOURCES['constructor']` would otherwise return a function.
		for (const proto of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
			expect(getResource(proto)).toBeNull();
	});
});

describe('parseLimit', () => {
	it('defaults when absent or unparseable', () => {
		for (const raw of [null, undefined, '', 'abc', '0', '-5', '1.5', 'NaN', 'Infinity'])
			expect(parseLimit(raw as string)).toBe(DEFAULT_PAGE_LIMIT);
	});

	it('honours a sane value', () => {
		expect(parseLimit('10')).toBe(10);
		expect(parseLimit('1')).toBe(1);
	});

	it('clamps so one request cannot pull a whole table', () => {
		expect(parseLimit('1000')).toBe(MAX_PAGE_LIMIT);
		expect(parseLimit('99999999')).toBe(MAX_PAGE_LIMIT);
	});
});

describe('listRows — keyset pagination', () => {
	const seedProducts = (n: number) => {
		const stmt = db.prepare(
			"INSERT INTO products (name, category, description, price_cents) VALUES (?, 'coffee', '', 100)"
		);
		for (let i = 1; i <= n; i++) stmt.run(`p${String(i).padStart(3, '0')}`);
	};

	it('returns only the allow-listed columns', () => {
		seedProducts(1);
		const { rows } = listRows(db, RESOURCES.products, { limit: 1 });
		expect(Object.keys(rows[0]).sort()).toEqual([...RESOURCES.products.columns].sort());
	});

	it('pages forward without repeating or skipping a row', () => {
		db.exec('DELETE FROM products');
		seedProducts(25);
		const seen: unknown[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < 10; page++) {
			const res: ReturnType<typeof listRows> = listRows(db, RESOURCES.products, {
				limit: 10,
				after: cursor
			});
			seen.push(...res.rows.map((r) => r.id));
			cursor = res.nextCursor;
			if (!cursor) break;
		}
		expect(seen).toHaveLength(25);
		expect(new Set(seen).size).toBe(25);
	});

	it('reports no cursor on the last page', () => {
		db.exec('DELETE FROM products');
		seedProducts(3);
		expect(listRows(db, RESOURCES.products, { limit: 10 }).nextCursor).toBeNull();
	});

	it('reports a cursor when more remain', () => {
		db.exec('DELETE FROM products');
		seedProducts(3);
		const res = listRows(db, RESOURCES.products, { limit: 2 });
		expect(res.rows).toHaveLength(2);
		expect(res.nextCursor).not.toBeNull();
	});

	it('is stable when rows are inserted mid-pagination, unlike OFFSET', () => {
		db.exec('DELETE FROM products');
		seedProducts(10);
		const first = listRows(db, RESOURCES.products, { limit: 5 });
		seedProducts(5); // concurrent writes
		const second = listRows(db, RESOURCES.products, { limit: 5, after: first.nextCursor });
		const overlap = second.rows.filter((r) => first.rows.some((f) => f.id === r.id));
		expect(overlap).toHaveLength(0);
	});

	it('compares an INTEGER cursor numerically, not as text', () => {
		// Text comparison puts '10' before '9', so a text cursor at '9' would return
		// NOTHING above it and silently drop every later row. Ids are pinned
		// explicitly here because applySchema seeds products and AUTOINCREMENT does
		// not reset on DELETE — an earlier version of this test assumed 1..12 and was
		// asserting against ids that did not exist.
		db.exec('DELETE FROM products');
		const stmt = db.prepare(
			"INSERT INTO products (id, name, category, description, price_cents) VALUES (?, ?, 'coffee', '', 100)"
		);
		for (const id of [8, 9, 10, 11, 12]) stmt.run(id, `p${id}`);

		const after9 = listRows(db, RESOURCES.products, { limit: 50, after: '9' });
		expect(after9.rows.map((r) => r.id)).toEqual([10, 11, 12]);

		// And the property that would break under text comparison: '10' is a valid
		// cursor that must yield 11 and 12, not nothing.
		const after10 = listRows(db, RESOURCES.products, { limit: 50, after: '10' });
		expect(after10.rows.map((r) => r.id)).toEqual([11, 12]);
	});

	it('returns nothing for an unparseable cursor rather than restarting at page one', () => {
		// Restarting would make a paging client loop over the same rows forever.
		db.exec('DELETE FROM products');
		seedProducts(5);
		expect(listRows(db, RESOURCES.products, { limit: 10, after: 'banana' }).rows).toEqual([]);
	});

	it('paginates a TEXT-keyed resource', () => {
		db.exec('DELETE FROM site_settings');
		for (const k of ['aaa', 'bbb', 'ccc', 'ddd'])
			db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?)').run(k, 'v');
		const first = listRows(db, RESOURCES.settings, { limit: 2 });
		expect(first.rows.map((r) => r.key)).toEqual(['aaa', 'bbb']);
		const second = listRows(db, RESOURCES.settings, { limit: 2, after: first.nextCursor });
		expect(second.rows.map((r) => r.key)).toEqual(['ccc', 'ddd']);
		expect(second.nextCursor).toBeNull();
	});
});

describe('getRow', () => {
	it('fetches by id with only the allow-listed columns', () => {
		const info = db
			.prepare(
				"INSERT INTO products (name, category, description, price_cents) VALUES ('x','coffee','',100)"
			)
			.run();
		const row = getRow(db, RESOURCES.products, String(info.lastInsertRowid));
		expect(row?.name).toBe('x');
		expect(Object.keys(row as object).sort()).toEqual([...RESOURCES.products.columns].sort());
	});

	it('returns null for a missing id', () => {
		expect(getRow(db, RESOURCES.products, '999999')).toBeNull();
	});

	it('returns null for a non-integer id on an integer-keyed resource', () => {
		for (const bad of ['abc', '1.5', '', '1; DROP TABLE products'])
			expect(getRow(db, RESOURCES.products, bad)).toBeNull();
	});

	it('leaves the table intact when given an injection-shaped id', () => {
		db.prepare(
			"INSERT INTO products (name, category, description, price_cents) VALUES ('keep','coffee','',100)"
		).run();
		getRow(db, RESOURCES.products, '1; DROP TABLE products--');
		expect(
			(db.prepare('SELECT COUNT(*) AS c FROM products').get() as { c: number }).c
		).toBeGreaterThan(0);
	});
});

describe('isReadableSettingKey — an allow-list, not a deny-list', () => {
	it('allows the known operational settings', () => {
		for (const k of [
			'owner_notification_email',
			'pickup_address',
			'pickup_times',
			'delivery_times',
			'drinks_enabled',
			'drinks_daily_cap',
			'drinks_cutoff_hour',
			'drinks_pickup_location',
			'drinks_order_days',
			'bread_lead_days',
			'bread_delivery_days'
		])
			expect(isReadableSettingKey(k)).toBe(true);
	});

	it('withholds the credential shapes the old regex missed', () => {
		// Each of these passed the previous /secret|token|password|api_key/ deny-list.
		for (const k of [
			'smtp_pass',
			'smtp_user',
			'stripe_sk',
			'twilio_sid',
			'webhook_auth',
			'signing_salt',
			'password_hash',
			'sentry_dsn',
			'webhook_url'
		])
			expect(isReadableSettingKey(k)).toBe(false);
	});

	it('withholds anything simply unrecognised, which is the point', () => {
		for (const k of ['', 'whatever', 'new_setting_nobody_listed', 'DRINKS_ENABLED'])
			expect(isReadableSettingKey(k)).toBe(false);
	});
});

describe('cursor strictness — the page-one loop', () => {
	const seed = (n: number) => {
		db.exec('DELETE FROM products');
		const stmt = db.prepare(
			"INSERT INTO products (id, name, category, description, price_cents) VALUES (?, ?, 'coffee', '', 100)"
		);
		for (let i = 1; i <= n; i++) stmt.run(i, `p${i}`);
	};

	it('refuses a whitespace, zero or negative cursor instead of restarting', () => {
		// Number(' ') is 0 and Number.isFinite(0) is true, so these previously built
		// `WHERE id > 0` and returned page one with a fresh cursor — the exact forever
		// loop the guard was written to prevent.
		seed(5);
		for (const bad of [' ', '%20', '0', '-1', '1.5', 'banana', '\t']) {
			const res = listRows(db, RESOURCES.products, { limit: 10, after: bad });
			expect(res.rows, `cursor ${JSON.stringify(bad)}`).toEqual([]);
			expect(res.nextCursor).toBeNull();
		}
	});

	it('still accepts a genuine cursor with surrounding whitespace', () => {
		seed(5);
		expect(
			listRows(db, RESOURCES.products, { limit: 10, after: ' 3 ' }).rows.map((r) => r.id)
		).toEqual([4, 5]);
	});
});

describe('the registry is frozen DEEPLY', () => {
	it('cannot have a table swapped at runtime', () => {
		// Shallow Object.freeze left this mutable, while `table` and `columns` are
		// interpolated straight into SQL — the whole safety argument rests on them
		// actually being constants.
		expect(() => {
			(RESOURCES.products as { table: string }).table = 'api_keys';
		}).toThrow();
		expect(RESOURCES.products.table).toBe('products');
	});

	it('cannot have a column appended at runtime', () => {
		expect(() => {
			(RESOURCES.orders.columns as string[]).push('stripe_session_id');
		}).toThrow();
		expect(RESOURCES.orders.columns).not.toContain('stripe_session_id');
	});
});

describe('isWritableSettingKey', () => {
	it('allows an operational setting', () => {
		expect(isWritableSettingKey('drinks_daily_cap')).toBe(true);
		expect(isWritableSettingKey('pickup_address')).toBe(true);
	});

	it('refuses the money ceilings even though they are readable', () => {
		// Otherwise a key with settings:write raises its own limit, then spends past it.
		for (const key of ['max_charge_cents', 'max_24h_cents']) {
			expect(isReadableSettingKey(key)).toBe(true);
			expect(isWritableSettingKey(key)).toBe(false);
		}
	});

	it('refuses anything not on the allow-list', () => {
		for (const key of ['stripe_secret_key', 'smtp_pass', '__proto__', '']) {
			expect(isWritableSettingKey(key)).toBe(false);
		}
	});
});

describe('the money ceilings are readable but never writable', () => {
	it('covers every ceiling, including the refund one', () => {
		for (const key of ['max_charge_cents', 'max_24h_cents', 'max_24h_refund_cents']) {
			expect(isReadableSettingKey(key)).toBe(true);
			// A key holding settings:write must never be able to raise its own limit
			// and then spend past it.
			expect(isWritableSettingKey(key)).toBe(false);
		}
	});

	it('still allows an ordinary setting to be written', () => {
		expect(isWritableSettingKey('drinks_daily_cap')).toBe(true);
	});
});
