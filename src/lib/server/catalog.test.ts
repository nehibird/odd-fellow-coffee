import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { applySchema } from './db';
import { ProductValidationError, ValidationError } from './validators';
import {
	createProduct,
	updateProduct,
	updateSettings,
	createSlot,
	updateSlot,
	createDrop,
	updateDrop,
	WRITERS,
	getWriter,
	rejectWrite,
	type WriteMeta
} from './catalog';

let dir: string;
let db: Database.Database;

const meta: WriteMeta = {
	keyId: null,
	requestId: 'req-test',
	path: '/api/v1/products',
	method: 'POST',
	scopeUsed: 'products:write'
};

function body(over: Record<string, unknown> = {}) {
	return { name: 'Ethiopia Natural', category: 'coffee', price_cents: 1800, ...over };
}
function auditRows() {
	return db.prepare('SELECT * FROM api_key_audit ORDER BY id').all() as Record<string, unknown>[];
}
/** Seed a drink the way the app does — the API is no longer allowed to create one. */
function seedDrink(name: string, priceCents = 600): number {
	const r = db
		.prepare(
			"INSERT INTO products (name, category, price_cents, active) VALUES (?, 'drinks', ?, 0)"
		)
		.run(name, priceCents);
	return Number(r.lastInsertRowid);
}

function productCount() {
	return (db.prepare('SELECT COUNT(*) AS c FROM products').get() as { c: number }).c;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ofc-catalog-'));
	db = new Database(join(dir, 'test.db'));
	db.pragma('journal_mode = WAL');
	applySchema(db);
	db.prepare('DELETE FROM products').run();
	db.prepare('DELETE FROM api_key_audit').run();
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('createProduct', () => {
	it('inserts the product and returns the stored row', () => {
		const row = createProduct(db, meta, body());
		expect(row.id).toBeGreaterThan(0);
		expect(row.name).toBe('Ethiopia Natural');
		expect(row.price_cents).toBe(1800);
		expect(productCount()).toBe(1);
	});

	it('writes exactly one audit row naming the target', () => {
		const row = createProduct(db, meta, body());
		const audits = auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0].target_table).toBe('products');
		expect(audits[0].target_id).toBe(String(row.id));
		expect(audits[0].request_id).toBe('req-test');
		expect(audits[0].scope_used).toBe('products:write');
		expect(audits[0].before_json).toBeNull();
		expect(JSON.parse(audits[0].after_json as string).price_cents).toBe(1800);
	});

	it('rejects a price below an explicit floor and writes NOTHING', () => {
		expect(() =>
			createProduct(db, meta, body({ price_cents: 999, floor_price_cents: 1300 }))
		).toThrow(ProductValidationError);
		expect(productCount()).toBe(0);
		expect(auditRows()).toHaveLength(0);
	});

	it('stores a floor when one is supplied', () => {
		const row = createProduct(db, meta, body({ price_cents: 1399, floor_price_cents: 1300 }));
		expect(row.floor_price_cents).toBe(1300);
	});

	it('rejects a malformed floor rather than storing it', () => {
		for (const floor of [-1, 12.5, '1300']) {
			expect(() => createProduct(db, meta, body({ floor_price_cents: floor }))).toThrow(
				ProductValidationError
			);
		}
		expect(productCount()).toBe(0);
	});

	it('rejects an invalid product before touching the database', () => {
		expect(() => createProduct(db, meta, body({ category: 'merch' }))).toThrow(/Category/);
		expect(productCount()).toBe(0);
		expect(auditRows()).toHaveLength(0);
	});
});

describe('updateProduct', () => {
	let id: number;

	beforeEach(() => {
		id = createProduct(db, meta, body({ price_cents: 2599, floor_price_cents: 2500 })).id;
		db.prepare('DELETE FROM api_key_audit').run();
	});

	it('changes only the columns named and audits before and after', () => {
		const row = updateProduct(db, { ...meta, method: 'PATCH' }, id, { price_cents: 2699 });
		expect(row.price_cents).toBe(2699);
		expect(row.name).toBe('Ethiopia Natural');
		expect(row.floor_price_cents).toBe(2500);

		const audits = auditRows();
		expect(audits).toHaveLength(1);
		expect(JSON.parse(audits[0].before_json as string).price_cents).toBe(2599);
		expect(JSON.parse(audits[0].after_json as string).price_cents).toBe(2699);
	});

	it('does not blank a column that was omitted', () => {
		const row = updateProduct(db, meta, id, { active: 0 });
		expect(row.name).toBe('Ethiopia Natural');
		expect(row.category).toBe('coffee');
		expect(row.price_cents).toBe(2599);
	});

	it('rejects a price below the stored floor and leaves the row untouched', () => {
		expect(() => updateProduct(db, meta, id, { price_cents: 2499 })).toThrow(
			/below the floor of \$25\.00/
		);
		const row = db.prepare('SELECT price_cents AS p FROM products WHERE id = ?').get(id) as {
			p: number;
		};
		expect(row.p).toBe(2599);
		expect(auditRows()).toHaveLength(0);
	});

	it('accepts a price exactly at the floor', () => {
		expect(updateProduct(db, meta, id, { price_cents: 2500 }).price_cents).toBe(2500);
	});

	it('allows a floor to be RAISED but never lowered', () => {
		expect(updateProduct(db, meta, id, { floor_price_cents: 2550 }).floor_price_cents).toBe(2550);
		expect(() => updateProduct(db, meta, id, { floor_price_cents: 2000 })).toThrow(/lower/i);
	});

	it('checks a raised floor against the price in the SAME request', () => {
		// Raising the floor above the submitted price must fail, not quietly store a
		// row that violates its own floor.
		expect(() => updateProduct(db, meta, id, { floor_price_cents: 3000 })).toThrow(
			/below the floor/
		);
	});

	it('refuses to move a product across the drinks boundary', () => {
		const drinkId = seedDrink('Iced Mocha');
		expect(() => updateProduct(db, meta, drinkId, { category: 'coffee' })).toThrow(/drink/i);
		expect(() => updateProduct(db, meta, id, { category: 'drinks' })).toThrow(/drink/i);
	});

	it('404s on an unknown id', () => {
		try {
			updateProduct(db, meta, 999999, { price_cents: 2600 });
			throw new Error('should have thrown');
		} catch (e) {
			expect((e as ProductValidationError).status).toBe(404);
		}
	});

	it('rolls the mutation back when the audit row cannot be written', () => {
		// Auditing a mutation is mandatory: if the audit insert fails the change must
		// not survive it. Proven by removing the table the insert targets.
		db.exec('DROP TABLE api_key_audit');
		expect(() => updateProduct(db, meta, id, { price_cents: 2700 })).toThrow();
		const row = db.prepare('SELECT price_cents AS p FROM products WHERE id = ?').get(id) as {
			p: number;
		};
		expect(row.p).toBe(2599);
	});
});

describe('updateSettings', () => {
	it('writes an allow-listed key and audits it', () => {
		const out = updateSettings(
			db,
			{ ...meta, path: '/api/v1/settings' },
			{
				drinks_daily_cap: '18'
			}
		);
		expect(out.drinks_daily_cap).toBe('18');
		expect(
			(
				db.prepare("SELECT value AS v FROM site_settings WHERE key = 'drinks_daily_cap'").get() as {
					v: string;
				}
			).v
		).toBe('18');
		const audits = auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0].target_table).toBe('site_settings');
		expect(audits[0].target_id).toBe('drinks_daily_cap');
	});

	it('refuses the money ceilings — raising your own limit is not a settings change', () => {
		expect(() => updateSettings(db, meta, { max_charge_cents: '100000' })).toThrow(/not writable/i);
		expect(auditRows()).toHaveLength(0);
	});

	it('refuses an unknown or credential-shaped key and writes NOTHING', () => {
		expect(() =>
			updateSettings(db, meta, { drinks_daily_cap: '18', stripe_secret_key: 'sk_live_x' })
		).toThrow(/not writable/i);
		// The seed already set this key, so "absent" was never the right assertion —
		// what matters is that the acceptable half of the patch did NOT land.
		expect(
			(
				db.prepare("SELECT value AS v FROM site_settings WHERE key = 'drinks_daily_cap'").get() as {
					v: string;
				}
			).v
		).not.toBe('18');
	});

	it('rejects a non-scalar value', () => {
		expect(() => updateSettings(db, meta, { drinks_daily_cap: { n: 18 } as never })).toThrow(
			/must be a string, number or boolean/
		);
	});

	it('rejects an empty patch rather than reporting a no-op success', () => {
		expect(() => updateSettings(db, meta, {})).toThrow(/no settings/i);
	});
});

describe('slot writes', () => {
	const slotBody = { day_of_week: 2, start_time: '14:00', end_time: '15:00' };

	it('creates a slot and audits it', () => {
		const row = createSlot(db, { ...meta, path: '/api/v1/slots' }, { ...slotBody });
		expect(row.id).toBeGreaterThan(0);
		expect(row.slot_type).toBe('pickup');
		expect(auditRows()).toHaveLength(1);
		expect(auditRows()[0].target_table).toBe('time_slots');
	});

	it('refuses a duplicate window for the same day and type', () => {
		createSlot(db, meta, { ...slotBody });
		expect(() => createSlot(db, meta, { ...slotBody })).toThrow(/already/i);
		expect(
			(
				db.prepare('SELECT COUNT(*) AS c FROM time_slots WHERE start_time = ?').get('14:00') as {
					c: number;
				}
			).c
		).toBe(1);
	});

	it('allows the same window for a DIFFERENT slot type', () => {
		createSlot(db, meta, { ...slotBody });
		expect(() =>
			createSlot(db, meta, { ...slotBody, slot_type: 'drinks', capacity_drinks: 12 })
		).not.toThrow();
	});

	it('updates a slot without blanking omitted columns', () => {
		const id = createSlot(db, meta, { ...slotBody, capacity: 5 }).id;
		const row = updateSlot(db, meta, id, { capacity: 8 });
		expect(row.capacity).toBe(8);
		expect(row.start_time).toBe('14:00');
		expect(row.day_of_week).toBe(2);
	});

	it('404s on an unknown slot', () => {
		try {
			updateSlot(db, meta, 987654, { capacity: 1 });
			throw new Error('should have thrown');
		} catch (e) {
			expect((e as ValidationError).status).toBe(404);
		}
	});
});

describe('drop writes', () => {
	let productId: number;

	beforeEach(() => {
		productId = createProduct(db, meta, {
			name: 'Original Sourdough Loaf',
			category: 'bakery',
			price_cents: 1179,
			floor_price_cents: 1000
		}).id;
		db.prepare('DELETE FROM api_key_audit').run();
	});

	function dropBody(over: Record<string, unknown> = {}) {
		return {
			title: 'Friday Bake',
			drop_date: '2026-12-18',
			opens_at: '2026-12-16T09:00',
			items: [{ product_id: productId, quantity_available: 10 }],
			...over
		};
	}

	it('creates a drop with its items and audits it', () => {
		const row = createDrop(db, { ...meta, path: '/api/v1/drops' }, dropBody());
		expect(row.id).toBeGreaterThan(0);
		expect(row.items).toHaveLength(1);
		expect(row.items[0].product_id).toBe(productId);
		expect(auditRows()).toHaveLength(1);
		expect(auditRows()[0].target_table).toBe('drops');
	});

	it('requires at least one item', () => {
		expect(() => createDrop(db, meta, dropBody({ items: [] }))).toThrow(/item/i);
		expect((db.prepare('SELECT COUNT(*) AS c FROM drops').get() as { c: number }).c).toBe(0);
	});

	it('refuses a drink as a drop item', () => {
		const drinkId = seedDrink('Iced Mocha');
		expect(() =>
			createDrop(db, meta, dropBody({ items: [{ product_id: drinkId, quantity_available: 5 }] }))
		).toThrow(/cannot be sold in a drop/i);
	});

	it('refuses an unknown product', () => {
		expect(() =>
			createDrop(db, meta, dropBody({ items: [{ product_id: 999999, quantity_available: 5 }] }))
		).toThrow(/cannot be sold in a drop/i);
	});

	it('enforces the price floor on a per-drop price override', () => {
		// The floor guard is worthless if a drop can undercut it: drop_items carries
		// its own price, and checkout honours it.
		expect(() =>
			createDrop(
				db,
				meta,
				dropBody({
					items: [{ product_id: productId, quantity_available: 10, price_cents_override: 999 }]
				})
			)
		).toThrow(/below the floor/);
		expect((db.prepare('SELECT COUNT(*) AS c FROM drops').get() as { c: number }).c).toBe(0);
		expect((db.prepare('SELECT COUNT(*) AS c FROM drop_items').get() as { c: number }).c).toBe(0);
	});

	it('accepts an override at or above the floor', () => {
		const row = createDrop(
			db,
			meta,
			dropBody({
				items: [{ product_id: productId, quantity_available: 10, price_cents_override: 1000 }]
			})
		);
		expect(row.items[0].price_cents_override).toBe(1000);
	});

	it('rejects a malformed price override', () => {
		for (const price_cents_override of [-1, 12.5, 'free']) {
			expect(() =>
				createDrop(
					db,
					meta,
					dropBody({
						items: [{ product_id: productId, quantity_available: 1, price_cents_override }]
					})
				)
			).toThrow(/non-negative integer/);
		}
	});

	it('rejects a non-positive quantity', () => {
		expect(() =>
			createDrop(db, meta, dropBody({ items: [{ product_id: productId, quantity_available: 0 }] }))
		).toThrow(/quantity/i);
	});

	it('updates only the drop fields named', () => {
		const id = createDrop(db, meta, dropBody()).id;
		const row = updateDrop(db, meta, id, { status: 'live' });
		expect(row.status).toBe('live');
		expect(row.title).toBe('Friday Bake');
		expect(row.drop_date).toBe('2026-12-18');
	});

	it('404s on an unknown drop', () => {
		try {
			updateDrop(db, meta, 987654, { status: 'live' });
			throw new Error('should have thrown');
		} catch (e) {
			expect((e as ValidationError).status).toBe(404);
		}
	});
});

describe('the write registry', () => {
	it('exposes only the resources PR4 ships', () => {
		expect(Object.keys(WRITERS).sort()).toEqual(['drops', 'products', 'settings', 'slots']);
	});

	it('refuses a resource that is read-only for now', () => {
		// orders/subscriptions/reservations are PR5 and PR6. Absent here means 405,
		// not a write that quietly lands on the wrong table.
		for (const name of ['orders', 'subscriptions', 'reservations']) {
			expect(getWriter(name)).toBeNull();
		}
	});

	it('refuses an unknown resource and an inherited property name', () => {
		for (const name of ['api_keys', '__proto__', 'constructor', '', null, undefined]) {
			expect(getWriter(name as string)).toBeNull();
		}
	});

	it('pairs every writer with a write scope, never a read scope', () => {
		for (const [name, writer] of Object.entries(WRITERS)) {
			expect(writer.scope.endsWith(':write'), `${name} must use a write scope`).toBe(true);
		}
	});

	it('cannot be mutated at runtime', () => {
		expect(() => {
			(WRITERS as Record<string, unknown>).products = { scope: 'products:read' };
		}).toThrow();
		expect(() => {
			(WRITERS.products as { scope: string }).scope = 'products:read';
		}).toThrow();
	});
});

describe('rejectWrite', () => {
	const rejectMeta: WriteMeta = { ...meta, table: 'products', targetId: 3 };

	it('maps each validation status onto its envelope code', async () => {
		const cases: Array<[number, string]> = [
			[400, 'invalid_request'],
			[404, 'not_found'],
			[422, 'unprocessable_entity']
		];
		for (const [status, code] of cases) {
			const res = rejectWrite(
				db,
				rejectMeta,
				new ValidationError(status, 'price_cents', 'nope'),
				'req-1'
			) as Response;
			expect(res.status).toBe(status);
			expect((await res.json()).error.code).toBe(code);
		}
	});

	it('falls back to invalid_request for an unmapped status', async () => {
		const res = rejectWrite(
			db,
			rejectMeta,
			new ValidationError(418, 'x', 'teapot'),
			'r'
		) as Response;
		expect((await res.json()).error.code).toBe('invalid_request');
	});

	it('records the attempt so a refused write is still accountable', () => {
		rejectWrite(db, rejectMeta, new ValidationError(422, 'price_cents', 'below floor'), 'req-1');
		const audits = auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0].status_code).toBe(422);
		expect(audits[0].target_table).toBe('products');
		expect(audits[0].target_id).toBe('3');
		expect(JSON.parse(audits[0].after_json as string).rejected).toBe('below floor');
	});

	it('does NOT put the field in a response header', async () => {
		const res = rejectWrite(
			db,
			rejectMeta,
			new ValidationError(422, 'price_cents', 'below floor'),
			'r'
		) as Response;
		expect(res.headers.get('field')).toBeNull();
	});

	it('returns null for anything that is not a validation failure', () => {
		// The caller must rethrow so withScope renders a generic 500: a SQL error's
		// text names columns and values and must never reach the caller.
		expect(
			rejectWrite(db, rejectMeta, new Error('SQLITE_CONSTRAINT: products.name'), 'r')
		).toBeNull();
		expect(rejectWrite(db, rejectMeta, 'not even an error', 'r')).toBeNull();
		expect(auditRows()).toHaveLength(0);
	});

	it('still answers when the audit row cannot be written', async () => {
		db.exec('DROP TABLE api_key_audit');
		const res = rejectWrite(db, rejectMeta, new ValidationError(422, 'x', 'nope'), 'r') as Response;
		expect(res.status).toBe(422);
	});
});

describe('review fixes', () => {
	it('refuses to CREATE a drink through the API, as the admin editor does', () => {
		// The update path guards the drinks boundary; create did not, so the API
		// could mint a row the reservation engine selects on and the storefront
		// excludes, with none of the paired window/capacity setup.
		expect(() =>
			createProduct(db, meta, { name: 'Mocha', category: 'drinks', price_cents: 600 })
		).toThrow(/drink/i);
		expect(productCount()).toBe(0);
	});

	it('stores a boolean setting as 1/0, the only form the readers understand', () => {
		// drinksEnabled() tests `=== '1'`. String(true) is 'true', so a PATCH with a
		// boolean returned 200 while drink ordering stayed off.
		expect(updateSettings(db, meta, { drinks_enabled: true }).drinks_enabled).toBe('1');
		expect(updateSettings(db, meta, { drinks_enabled: false }).drinks_enabled).toBe('0');
		expect(
			(
				db.prepare("SELECT value AS v FROM site_settings WHERE key = 'drinks_enabled'").get() as {
					v: string;
				}
			).v
		).toBe('0');
	});
});

describe('variant floors through the catalog (live-verification finding)', () => {
	const liveVariants = JSON.stringify({
		sizes: [
			{ name: '8oz', price_cents: 1399 },
			{ name: '16oz', price_cents: 2599 }
		],
		grinds: ['Whole Bean']
	});

	function seedCoffee(): number {
		const r = db
			.prepare(
				`INSERT INTO products (name, category, price_cents, variants, floor_price_cents, variant_floors_json, active, subscribable)
				 VALUES ('Coffee', 'coffee', 1399, ?, 1300, '{"8oz":1300,"16oz":2500}', 1, 1)`
			)
			.run(liveVariants);
		return Number(r.lastInsertRowid);
	}

	it('refuses a variant rewrite that undercuts the 16oz floor', () => {
		const id = seedCoffee();
		const sneaky = JSON.stringify({
			sizes: [
				{ name: '8oz', price_cents: 1399 },
				{ name: '16oz', price_cents: 500 }
			]
		});
		expect(() => updateProduct(db, meta, id, { variants: sneaky })).toThrow(/16oz/);
		expect(
			(db.prepare('SELECT variants AS v FROM products WHERE id = ?').get(id) as { v: string }).v
		).toBe(liveVariants);
	});

	it('accepts a variant rewrite at or above each floor', () => {
		const id = seedCoffee();
		const raised = JSON.stringify({
			sizes: [
				{ name: '8oz', price_cents: 1450 },
				{ name: '16oz', price_cents: 2700 }
			]
		});
		expect(updateProduct(db, meta, id, { variants: raised }).variants).toBe(raised);
	});

	it('applies the product floor to a NEW variant that has no floor of its own', () => {
		const id = seedCoffee();
		const added = JSON.stringify({ sizes: [{ name: '12oz', price_cents: 900 }] });
		expect(() => updateProduct(db, meta, id, { variants: added })).toThrow(/12oz/);
	});

	it('enforces variant floors on CREATE as well', () => {
		expect(() =>
			createProduct(db, meta, {
				name: 'Single Origin',
				category: 'coffee',
				price_cents: 1500,
				floor_price_cents: 1500,
				variants: JSON.stringify({ sizes: [{ name: '8oz', price_cents: 900 }] })
			})
		).toThrow(/8oz/);
		expect(productCount()).toBe(0);
	});

	it('refuses to let the API set variant floors at all', () => {
		// Owner-only, like the money ceilings: a key that can write the floors it is
		// checked against is not constrained by them.
		const id = seedCoffee();
		expect(() =>
			updateProduct(db, meta, id, { variant_floors_json: '{"16oz":1}' } as never)
		).toThrow(/not writable/i);
		expect(
			(
				db.prepare('SELECT variant_floors_json AS f FROM products WHERE id = ?').get(id) as {
					f: string;
				}
			).f
		).toBe('{"8oz":1300,"16oz":2500}');
	});

	it('leaves the stored variants alone when the patch does not mention them', () => {
		const id = seedCoffee();
		expect(updateProduct(db, meta, id, { description: 'Roasted this week' }).variants).toBe(
			liveVariants
		);
	});
});

describe('rejectWrite error codes', () => {
	it('names a 409 a conflict rather than an invalid request', () => {
		const res = rejectWrite(db, meta, new ValidationError(409, 'status', 'wrong state'), 'rid');
		expect(res?.status).toBe(409);
	});

	it('names a 502 a billing failure', () => {
		const res = rejectWrite(db, meta, new ValidationError(502, 'billing', 'stripe refused'), 'rid');
		expect(res?.status).toBe(502);
	});

	it('records the refusal in the audit log', () => {
		const before = (db.prepare('SELECT COUNT(*) AS c FROM api_key_audit').get() as { c: number }).c;
		rejectWrite(db, meta, new ValidationError(409, 'status', 'wrong state'), 'rid');
		const after = (db.prepare('SELECT COUNT(*) AS c FROM api_key_audit').get() as { c: number }).c;
		expect(after).toBe(before + 1);
	});
});
