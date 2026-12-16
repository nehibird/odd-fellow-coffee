import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { applySchema, backfillPriceFloors, PRICE_FLOORS_BY_NAME } from './db';
import {
	ValidationError,
	parseVariantPrices,
	assertVariantPricesAtOrAboveFloor,
	ProductValidationError,
	validateProduct,
	assertPriceAtOrAboveFloor,
	mergeProductPatch,
	MAX_NAME_LENGTH,
	MAX_DESCRIPTION_LENGTH,
	MAX_PRICE_CENTS,
	validateSlot,
	validateDrop
} from './validators';

function base() {
	return { name: 'House Blend', category: 'coffee', price_cents: 1400 };
}

function body(over: Record<string, unknown> = {}) {
	return { name: 'House Blend', category: 'coffee', price_cents: 1400, ...over };
}

describe('validateProduct', () => {
	it('accepts a well-formed product and trims strings', () => {
		const v = validateProduct(body({ name: '  House Blend  ', description: '  nice  ' }));
		expect(v.name).toBe('House Blend');
		expect(v.description).toBe('nice');
		expect(v.price_cents).toBe(1400);
		expect(v.active).toBe(1);
		expect(v.subscribable).toBe(0);
		expect(v.variants).toBeNull();
		expect(v.image).toBeNull();
	});

	it('defaults active to 1 but honours an explicit false', () => {
		expect(validateProduct(body({ active: false })).active).toBe(0);
		expect(validateProduct(body({ subscribable: true })).subscribable).toBe(1);
	});

	it('rejects a missing or blank name', () => {
		for (const name of [undefined, '', '   ', 42]) {
			expect(() => validateProduct(body({ name }))).toThrow(ProductValidationError);
		}
	});

	it('rejects an over-long name and description', () => {
		expect(() => validateProduct(body({ name: 'x'.repeat(MAX_NAME_LENGTH + 1) }))).toThrow(
			/characters or less/
		);
		expect(() =>
			validateProduct(body({ description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1) }))
		).toThrow(/characters or less/);
	});

	it('rejects an unknown category', () => {
		expect(() => validateProduct(body({ category: 'merch' }))).toThrow(/Category must be one of/);
	});

	it('rejects a non-integer, negative or absurd price', () => {
		for (const price_cents of [undefined, '1400', 14.5, -1, MAX_PRICE_CENTS + 1]) {
			expect(() => validateProduct(body({ price_cents }))).toThrow(ProductValidationError);
		}
	});

	it('rejects malformed variants JSON but accepts an object or a JSON string', () => {
		expect(() => validateProduct(body({ variants: '{nope' }))).toThrow(/valid JSON/);
		expect(() => validateProduct(body({ variants: '"a string"' }))).toThrow(/valid JSON/);
		expect(validateProduct(body({ variants: '{"sizes":["8oz"]}' })).variants).toBe(
			'{"sizes":["8oz"]}'
		);
		expect(validateProduct(body({ variants: { sizes: ['8oz'] } })).variants).toBe(
			'{"sizes":["8oz"]}'
		);
	});

	it('requires a numeric id only when asked', () => {
		expect(validateProduct(body()).id).toBeUndefined();
		expect(() => validateProduct(body(), { requireId: true })).toThrow(/id/i);
		expect(validateProduct(body({ id: 7 }), { requireId: true }).id).toBe(7);
	});

	it('carries a 400 status and the offending field', () => {
		try {
			validateProduct(body({ price_cents: -1 }));
			throw new Error('should have thrown');
		} catch (e) {
			expect(e).toBeInstanceOf(ProductValidationError);
			expect((e as ProductValidationError).status).toBe(400);
			expect((e as ProductValidationError).field).toBe('price_cents');
		}
	});
});

describe('assertPriceAtOrAboveFloor', () => {
	it('rejects a price below the floor with 422', () => {
		try {
			assertPriceAtOrAboveFloor(2499, 2500);
			throw new Error('should have thrown');
		} catch (e) {
			expect(e).toBeInstanceOf(ProductValidationError);
			expect((e as ProductValidationError).status).toBe(422);
			expect((e as ProductValidationError).field).toBe('price_cents');
			expect((e as Error).message).toMatch(/25\.00/);
		}
	});

	it('accepts a price exactly at the floor', () => {
		expect(() => assertPriceAtOrAboveFloor(2500, 2500)).not.toThrow();
	});

	it('accepts any price when no floor is set', () => {
		for (const floor of [null, undefined, 0]) {
			expect(() => assertPriceAtOrAboveFloor(1, floor)).not.toThrow();
		}
	});

	it('ignores a corrupt floor rather than blocking every write', () => {
		for (const floor of [-500, 12.5, Number.NaN]) {
			expect(() => assertPriceAtOrAboveFloor(1, floor as number)).not.toThrow();
		}
	});
});

describe('mergeProductPatch', () => {
	const existing = {
		id: 3,
		name: 'Coffee - 16oz Bag',
		category: 'coffee',
		description: 'Our signature roast',
		price_cents: 2599,
		variants: '{"sizes":["16oz"]}',
		subscribable: 1,
		active: 1,
		image: 'coffee-bag.svg'
	};

	it('changes only the keys present in the patch', () => {
		const merged = mergeProductPatch(existing, { price_cents: 2699 });
		expect(merged.price_cents).toBe(2699);
		expect(merged.name).toBe('Coffee - 16oz Bag');
		expect(merged.description).toBe('Our signature roast');
		expect(merged.variants).toBe('{"sizes":["16oz"]}');
		expect(merged.subscribable).toBe(1);
		expect(merged.image).toBe('coffee-bag.svg');
	});

	it('does not blank a column that was omitted', () => {
		const merged = mergeProductPatch(existing, {});
		expect(merged).toMatchObject(existing);
	});

	it('allows an explicit null to clear a nullable column', () => {
		expect(mergeProductPatch(existing, { image: null }).image).toBeNull();
	});

	it('ignores keys that are not product columns', () => {
		const merged = mergeProductPatch(existing, { floor_price_cents: 1, nope: 'x' } as never);
		expect((merged as Record<string, unknown>).nope).toBeUndefined();
		expect((merged as Record<string, unknown>).floor_price_cents).toBeUndefined();
	});

	it('round-trips through validateProduct so a patch is validated as a whole', () => {
		const merged = mergeProductPatch(existing, { price_cents: 2699 });
		const v = validateProduct({ ...merged, id: existing.id }, { requireId: true });
		expect(v.price_cents).toBe(2699);
		expect(v.name).toBe('Coffee - 16oz Bag');
	});
});

describe('price floor backfill', () => {
	let dir: string;
	let db: Database.Database;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'ofc-floors-'));
		db = new Database(join(dir, 'test.db'));
		db.pragma('journal_mode = WAL');
		applySchema(db);
		db.prepare('DELETE FROM products').run();
	});

	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function insert(name: string, price: number, floor: number | null = null) {
		db.prepare(
			'INSERT INTO products (name, category, price_cents, floor_price_cents) VALUES (?, ?, ?, ?)'
		).run(name, 'coffee', price, floor);
	}
	function floorOf(name: string): number | null {
		return (
			db.prepare('SELECT floor_price_cents AS f FROM products WHERE name = ?').get(name) as {
				f: number | null;
			}
		).f;
	}

	it('sets the owner-stated floor on each known product', () => {
		for (const name of Object.keys(PRICE_FLOORS_BY_NAME)) insert(name, 9999);
		backfillPriceFloors(db);
		expect(floorOf('Coffee - 8oz Bag')).toBe(1300);
		expect(floorOf('Coffee - 16oz Bag')).toBe(2500);
		expect(floorOf('Original Sourdough Loaf')).toBe(1000);
		expect(floorOf('Triple Chocolate Sourdough Loaf')).toBe(1500);
	});

	it('backfills per-variant floors for the products that price inside variants', () => {
		insert('Coffee', 1399);
		backfillPriceFloors(db);
		const stored = (
			db.prepare("SELECT variant_floors_json AS f FROM products WHERE name = 'Coffee'").get() as {
				f: string | null;
			}
		).f;
		expect(JSON.parse(stored as string)).toEqual({ '8oz': 1300, '16oz': 2500 });
	});

	it('never overwrites variant floors an operator has already set', () => {
		db.prepare(
			"INSERT INTO products (name, category, price_cents, variant_floors_json) VALUES ('Coffee', 'coffee', 1399, '{\"16oz\":2700}')"
		).run();
		backfillPriceFloors(db);
		expect(
			(
				db.prepare("SELECT variant_floors_json AS f FROM products WHERE name = 'Coffee'").get() as {
					f: string;
				}
			).f
		).toBe('{"16oz":2700}');
	});

	it('leaves an unknown product unconstrained', () => {
		insert('Quiche of the Day', 750);
		backfillPriceFloors(db);
		expect(floorOf('Quiche of the Day')).toBeNull();
	});

	it('never overwrites a floor an operator has already set', () => {
		insert('Coffee - 16oz Bag', 2599, 2700);
		backfillPriceFloors(db);
		expect(floorOf('Coffee - 16oz Bag')).toBe(2700);
	});

	it('is idempotent', () => {
		insert('Coffee - 8oz Bag', 1399);
		backfillPriceFloors(db);
		backfillPriceFloors(db);
		expect(floorOf('Coffee - 8oz Bag')).toBe(1300);
	});

	it('does not touch price_cents', () => {
		insert('Coffee - 16oz Bag', 2599);
		backfillPriceFloors(db);
		// Keyed on NAME, not a guessed id: `DELETE FROM products` does not reset
		// AUTOINCREMENT, so the row's id is whatever the seed left behind.
		expect(
			(
				db
					.prepare("SELECT price_cents AS p FROM products WHERE name = 'Coffee - 16oz Bag'")
					.get() as { p: number }
			).p
		).toBe(2599);
	});
});

describe('validateSlot', () => {
	function slot(over: Record<string, unknown> = {}) {
		return { day_of_week: 1, start_time: '07:00', end_time: '08:00', ...over };
	}

	it('normalises a pickup slot', () => {
		const v = validateSlot(slot());
		expect(v).toEqual({
			day_of_week: 1,
			start_time: '07:00',
			end_time: '08:00',
			capacity: 0,
			capacity_drinks: null,
			slot_type: 'pickup',
			active: 1
		});
	});

	it('rejects a day outside 0-6', () => {
		for (const day_of_week of [-1, 7, 1.5, 'Monday']) {
			expect(() => validateSlot(slot({ day_of_week }))).toThrow(ValidationError);
		}
	});

	it('rejects a malformed or inverted time range', () => {
		expect(() => validateSlot(slot({ start_time: '7:00' }))).toThrow(/HH:MM/);
		expect(() => validateSlot(slot({ end_time: '24:00' }))).toThrow(/HH:MM/);
		expect(() => validateSlot(slot({ start_time: '09:00', end_time: '08:00' }))).toThrow(
			/before the end/
		);
		expect(() => validateSlot(slot({ start_time: '08:00', end_time: '08:00' }))).toThrow(
			/before the end/
		);
	});

	it('requires a positive drink capacity on a drinks window', () => {
		// A drinks slot with no drink capacity is permanently sold out: the capacity
		// engine reads NULL as zero and fails closed.
		expect(() => validateSlot(slot({ slot_type: 'drinks' }))).toThrow(/drink capacity/);
		expect(() => validateSlot(slot({ slot_type: 'drinks', capacity_drinks: 0 }))).toThrow(
			/drink capacity/
		);
		expect(validateSlot(slot({ slot_type: 'drinks', capacity_drinks: 12 })).capacity_drinks).toBe(
			12
		);
	});

	it('rejects an unknown slot type and a negative capacity', () => {
		expect(() => validateSlot(slot({ slot_type: 'brunch' }))).toThrow(/Slot type/);
		expect(() => validateSlot(slot({ capacity: -1 }))).toThrow(/whole number/);
	});

	it('treats an integer 0 for active as inactive, not as "unset"', () => {
		// GET returns active as 0/1, so a client that round-trips a slot sends 0.
		// Reading that as active would reactivate a window taken offline on purpose.
		expect(validateSlot(slot({ active: 0 })).active).toBe(0);
		expect(validateSlot(slot({ active: false })).active).toBe(0);
		expect(validateSlot(slot({ active: undefined })).active).toBe(1);
	});
});

describe('validateDrop', () => {
	function drop(over: Record<string, unknown> = {}) {
		return { title: 'Friday Bake', drop_date: '2026-12-18', opens_at: '2026-12-16T09:00', ...over };
	}

	it('accepts a well-formed drop and nulls the optional fields', () => {
		const v = validateDrop(drop());
		expect(v.title).toBe('Friday Bake');
		expect(v.drop_date).toBe('2026-12-18');
		expect(v.closes_at).toBeNull();
		expect(v.pickup_start).toBeNull();
		expect(v.status).toBe('scheduled');
	});

	it('requires a title, a date and an opening time', () => {
		expect(() => validateDrop(drop({ title: '  ' }))).toThrow(/title/i);
		expect(() => validateDrop(drop({ drop_date: undefined }))).toThrow(/date/i);
		expect(() => validateDrop(drop({ opens_at: '' }))).toThrow(/opens/i);
	});

	it('rejects an over-long title', () => {
		expect(() => validateDrop(drop({ title: 'x'.repeat(101) }))).toThrow(/characters or less/);
	});

	it('rejects a drop_date that is not a real calendar date', () => {
		for (const drop_date of ['2026-13-01', '2026-02-30', '18-12-2026', '2026-12-1']) {
			expect(() => validateDrop(drop({ drop_date }))).toThrow(ValidationError);
		}
	});

	it('rejects an unknown status', () => {
		expect(() => validateDrop(drop({ status: 'cancelled' }))).toThrow(/status/i);
		expect(validateDrop(drop({ status: 'live' })).status).toBe('live');
	});

	it('rejects a closing time at or before the opening time', () => {
		expect(() =>
			validateDrop(drop({ opens_at: '2026-12-16T09:00', closes_at: '2026-12-16T09:00' }))
		).toThrow(/close/i);
	});
});

describe('validateProduct active semantics (review HIGH)', () => {
	// SQLite returns `active` as the INTEGER 0, and `0 !== false` is true. The old
	// `body.active !== false ? 1 : 0` therefore turned every PATCH of an inactive
	// product into a reactivation — including the two drinks that ship inactive on
	// purpose — and made `{active: 0}` a silent no-op.
	it('treats an integer 0 as inactive', () => {
		expect(validateProduct({ ...base(), active: 0 }).active).toBe(0);
	});

	it('treats false as inactive and an absent value as active', () => {
		expect(validateProduct({ ...base(), active: false }).active).toBe(0);
		expect(validateProduct(base()).active).toBe(1);
	});

	it('round-trips an inactive product through a patch without reactivating it', () => {
		const existing = { ...base(), id: 5, active: 0, description: '', variants: null, image: null };
		const merged = mergeProductPatch(existing, { price_cents: 650 });
		expect(validateProduct({ ...merged, id: 5 }, { requireId: true }).active).toBe(0);
	});
});

describe('image validation (review LOW)', () => {
	it('rejects a non-string image instead of binding it raw', () => {
		// `{}` reached better-sqlite3 and threw inside the transaction, which
		// rejectWrite does not recognise, so a bad field surfaced as a 500.
		for (const image of [42, {}, []]) {
			expect(() => validateProduct({ ...base(), image })).toThrow(ValidationError);
		}
	});

	it('accepts a string or an empty value', () => {
		expect(validateProduct({ ...base(), image: 'coffee-bag.svg' }).image).toBe('coffee-bag.svg');
		expect(validateProduct({ ...base(), image: '' }).image).toBeNull();
		expect(validateProduct({ ...base(), image: null }).image).toBeNull();
	});

	it('caps the image path length', () => {
		expect(() => validateProduct({ ...base(), image: 'x'.repeat(256) })).toThrow(
			/characters or less/
		);
	});
});

describe('drop timestamp shape (review MEDIUM)', () => {
	function drop2(over: Record<string, unknown> = {}) {
		return { title: 'Friday Bake', drop_date: '2026-12-18', opens_at: '2026-12-16T09:00', ...over };
	}

	it('rejects a space-separated timestamp', () => {
		// The public drops query compares opens_at <= new Date().toISOString(), and
		// ' ' (0x20) sorts below 'T' (0x54) — so a space-separated opens_at publishes
		// the drop to the storefront IMMEDIATELY. Same trap as the audit prune.
		expect(() => validateDrop(drop2({ opens_at: '2026-12-16 09:00' }))).toThrow(/YYYY-MM-DDTHH:MM/);
		expect(() => validateDrop(drop2({ closes_at: '2026-12-16 23:00' }))).toThrow(
			/YYYY-MM-DDTHH:MM/
		);
	});

	it('rejects free text that would make a drop never appear', () => {
		for (const opens_at of ['tomorrow 9am', '2026-12-16', '12/16/2026 09:00', '2026-13-01T09:00']) {
			expect(() => validateDrop(drop2({ opens_at }))).toThrow(ValidationError);
		}
	});

	it('accepts the shapes the admin editor and ISO both produce', () => {
		for (const opens_at of [
			'2026-12-16T09:00',
			'2026-12-16T09:00:00',
			'2026-12-16T09:00:00.000Z',
			'2026-12-16T09:00Z'
		]) {
			expect(validateDrop(drop2({ opens_at })).opens_at).toBe(opens_at);
		}
	});

	it('validates the pickup window shapes too', () => {
		expect(() => validateDrop(drop2({ pickup_start: 'whenever' }))).toThrow(ValidationError);
		expect(validateDrop(drop2({ pickup_start: '2026-12-18T16:00' })).pickup_start).toBe(
			'2026-12-18T16:00'
		);
	});
});

describe('variant price floors — the third door', () => {
	// The live catalog sells ONE coffee product whose real prices live inside the
	// variants JSON (8oz 1399, 16oz 2599). A floor checked only on
	// products.price_cents is bypassed by rewriting variants, exactly as
	// price_cents_override bypassed it from the drop side.
	const liveVariants = JSON.stringify({
		sizes: [
			{ name: '8oz', price_cents: 1399 },
			{ name: '16oz', price_cents: 2599 }
		],
		grinds: ['Whole Bean', 'Drip']
	});

	it('reads the priced variants out of the production shape', () => {
		expect(parseVariantPrices(liveVariants)).toEqual([
			{ name: '8oz', price_cents: 1399 },
			{ name: '16oz', price_cents: 2599 }
		]);
	});

	it('finds nothing to check in the seeded string shape or in junk', () => {
		expect(parseVariantPrices('{"sizes":["8oz","16oz"]}')).toEqual([]);
		for (const raw of [null, '', 'not json', '{}', '{"sizes":42}']) {
			expect(parseVariantPrices(raw)).toEqual([]);
		}
	});

	it('rejects a variant priced below its own floor', () => {
		try {
			assertVariantPricesAtOrAboveFloor(liveVariants, 1300, { '8oz': 1300, '16oz': 2500 });
			assertVariantPricesAtOrAboveFloor(
				JSON.stringify({ sizes: [{ name: '16oz', price_cents: 500 }] }),
				1300,
				{ '8oz': 1300, '16oz': 2500 }
			);
			throw new Error('should have thrown');
		} catch (e) {
			expect(e).toBeInstanceOf(ValidationError);
			expect((e as ValidationError).status).toBe(422);
			expect((e as Error).message).toMatch(/16oz/);
			expect((e as Error).message).toMatch(/25\.00/);
		}
	});

	it('falls back to the product floor for a variant with no floor of its own', () => {
		expect(() =>
			assertVariantPricesAtOrAboveFloor(
				JSON.stringify({ sizes: [{ name: '12oz', price_cents: 900 }] }),
				1300,
				{ '8oz': 1300 }
			)
		).toThrow(/12oz/);
	});

	it('accepts prices at or above the floor', () => {
		expect(() =>
			assertVariantPricesAtOrAboveFloor(liveVariants, 1300, { '8oz': 1399, '16oz': 2599 })
		).not.toThrow();
	});

	it('is unconstrained when no floor is set anywhere', () => {
		expect(() => assertVariantPricesAtOrAboveFloor(liveVariants, null, null)).not.toThrow();
	});

	it('ignores a corrupt floor map rather than blocking every write', () => {
		for (const map of ['not json', '[]', '{"8oz":"free"}', '{"8oz":-5}']) {
			expect(() => assertVariantPricesAtOrAboveFloor(liveVariants, null, map)).not.toThrow();
		}
	});

	it('still applies the product floor when the map is corrupt', () => {
		expect(() => assertVariantPricesAtOrAboveFloor(liveVariants, 9999, 'not json')).toThrow(
			/below the floor/
		);
	});
});
