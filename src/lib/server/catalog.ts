/**
 * Catalog writes for the operator API.
 *
 * Every function here does the mutation and its audit row inside ONE
 * `db.transaction()`. If the audit insert fails the change is rolled back with
 * it: an unaudited mutation is worse than a failed one, because "who changed
 * this price" becomes unanswerable. Routes stay thin — they authorize with
 * `withScope`, parse the body and call in here.
 */

import type Database from 'better-sqlite3';
import { insertAuditRow, recordAudit, apiError } from './apiauth';
import { DRINK_CATEGORY, getSettingOn } from './db';
import { getDroppableProduct } from './products';
import { isWritableSettingKey } from './resources';
import {
	ValidationError,
	ProductValidationError,
	validateProduct,
	validateSlot,
	validateDrop,
	assertPriceAtOrAboveFloor,
	assertVariantPricesAtOrAboveFloor,
	mergeProductPatch,
	type ValidatedSlot
} from './validators';

/** Listed in a refusal so the caller does not have to guess. */
const WRITABLE_SETTING_KEYS = [
	'drinks_enabled',
	'drinks_daily_cap',
	'drinks_cutoff_hour',
	'drinks_pickup_location',
	'drinks_order_days',
	'pickup_address',
	'pickup_times',
	'delivery_times',
	'bread_lead_days',
	'bread_delivery_days',
	'owner_notification_email'
] as const;

export interface WriteMeta {
	keyId: number | null;
	requestId: string;
	path: string;
	method: string;
	scopeUsed: string;
	/** Only used when auditing a REJECTED write, which has no row to point at. */
	table?: string | null;
	targetId?: number | string | null;
}

export interface ProductRow {
	id: number;
	name: string;
	category: string;
	description: string | null;
	price_cents: number;
	variants: string | null;
	subscribable: number;
	active: number;
	image: string | null;
	floor_price_cents: number | null;
	variant_floors_json: string | null;
	stock_quantity: number | null;
}

function readProduct(db: Database.Database, id: number): ProductRow | undefined {
	return db.prepare('SELECT * FROM products WHERE id = ?').get(id) as ProductRow | undefined;
}

/**
 * A submitted floor. Absent means "no opinion"; an explicit null means "remove".
 * Anything else must be a positive integer number of cents.
 */
function readFloorInput(body: Record<string, unknown>): number | null {
	const raw = body.floor_price_cents;
	// Absent and explicit-null both mean "no floor". Only a PRESENT, non-null,
	// non-integer value is an error.
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
		throw new ProductValidationError(
			400,
			'floor_price_cents',
			'Price floor must be a positive integer (cents), or null to remove it'
		);
	}
	return raw;
}

/**
 * Whether a product is a made-to-order drink is not an editable field: the
 * reservation system selects on `category = 'drinks'` and the storefront
 * excludes it, so moving a product across that line in either direction
 * silently breaks one of the two systems. Mirrors the same guard in
 * `api/admin/products/+server.ts`.
 */
function assertDrinkBoundaryUnchanged(existing: string, submitted: string): void {
	if (existing === submitted) return;
	if (existing === DRINK_CATEGORY || submitted === DRINK_CATEGORY) {
		throw new ProductValidationError(
			422,
			'category',
			'A drink cannot be moved out of the drinks category, and a non-drink cannot be moved into it'
		);
	}
}

function audit(
	db: Database.Database,
	meta: WriteMeta,
	targetId: number,
	before: unknown,
	after: unknown,
	statusCode: number
): void {
	insertAuditRow(db, {
		keyId: meta.keyId,
		method: meta.method,
		path: meta.path,
		scopeUsed: meta.scopeUsed,
		targetTable: 'products',
		targetId,
		requestId: meta.requestId,
		statusCode,
		before,
		after
	});
}

export function createProduct(
	db: Database.Database,
	meta: WriteMeta,
	body: Record<string, unknown>
): ProductRow {
	// Validated BEFORE the transaction opens: a malformed body should not take the
	// write lock on a database the admin app shares.
	const v = validateProduct(body);
	// Drinks are seeded by the app and sold through reservations, paired with a
	// drinks window and a drink capacity. Creating one here would produce a row the
	// reservation engine selects on and the storefront excludes, with none of that
	// setup. The admin editor refuses this too; the API must not be the back door.
	if (v.category === DRINK_CATEGORY) {
		throw new ProductValidationError(
			422,
			'category',
			'A drink cannot be created through the API — drinks are seeded by the app and sold through reservations.'
		);
	}
	const floor = readFloorInput(body);
	assertPriceAtOrAboveFloor(v.price_cents, floor);
	// Variant floors are owner-only, so a new product has none yet; the product
	// floor still applies to every priced variant.
	assertVariantPricesAtOrAboveFloor(v.variants, floor, null);

	const insert = db.transaction((): ProductRow => {
		const result = db
			.prepare(
				`INSERT INTO products
				   (name, category, description, price_cents, variants, subscribable, active, image, floor_price_cents)
				 VALUES (?,?,?,?,?,?,?,?,?)`
			)
			.run(
				v.name,
				v.category,
				v.description,
				v.price_cents,
				v.variants,
				v.subscribable,
				v.active,
				v.image,
				floor
			);
		const id = Number(result.lastInsertRowid);
		const row = readProduct(db, id) as ProductRow;
		audit(db, meta, id, null, row, 201);
		return row;
	});

	return insert();
}

export function updateProduct(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	patch: Record<string, unknown>
): ProductRow {
	const apply = db.transaction((): ProductRow => {
		const existing = readProduct(db, id);
		if (!existing) throw new ProductValidationError(404, 'id', 'Product not found');

		// Owner-only, for the same reason the money ceilings are: a key that can write
		// the floors it is checked against is not constrained by them.
		if (Object.prototype.hasOwnProperty.call(patch, 'variant_floors_json')) {
			throw new ProductValidationError(
				422,
				'variant_floors_json',
				'Per-variant price floors are not writable through the API.'
			);
		}

		if (Object.prototype.hasOwnProperty.call(patch, 'category')) {
			assertDrinkBoundaryUnchanged(existing.category, String(patch.category));
		}

		const merged = mergeProductPatch(existing as unknown as Record<string, unknown>, patch);
		const v = validateProduct({ ...merged, id }, { requireId: true });

		const submittedFloor = Object.prototype.hasOwnProperty.call(patch, 'floor_price_cents');
		const floor = submittedFloor ? readFloorInput(patch) : existing.floor_price_cents;

		// A floor may be raised, never lowered or removed, through the API. Otherwise
		// the guard defends nothing: a key holding products:write could drop the floor
		// and then drop the price in the next call. Lowering one is an owner decision.
		if (submittedFloor && existing.floor_price_cents !== null) {
			if (floor === null || floor < existing.floor_price_cents) {
				throw new ProductValidationError(
					422,
					'floor_price_cents',
					'A price floor may be raised but not lowered through the API'
				);
			}
		}

		assertPriceAtOrAboveFloor(v.price_cents, floor);
		// The variants JSON carries a SECOND price per size and checkout honours it,
		// so the floor has to be enforced there too — otherwise rewriting variants
		// walks straight around it.
		assertVariantPricesAtOrAboveFloor(v.variants, floor, existing.variant_floors_json);

		db.prepare(
			`UPDATE products
			    SET name = ?, category = ?, description = ?, price_cents = ?, variants = ?,
			        subscribable = ?, active = ?, image = ?, floor_price_cents = ?
			  WHERE id = ?`
		).run(
			v.name,
			v.category,
			v.description,
			v.price_cents,
			v.variants,
			v.subscribable,
			v.active,
			v.image,
			floor,
			id
		);

		const row = readProduct(db, id) as ProductRow;
		audit(db, meta, id, existing, row, 200);
		return row;
	});

	return apply();
}

/* --------------------------------------------------------------- settings -- */

/**
 * Write site settings.
 *
 * All-or-nothing: one unwritable key rejects the whole patch rather than
 * applying the acceptable half, because a partially-applied settings change is
 * the hardest kind to reason about afterwards.
 */
export function updateSettings(
	db: Database.Database,
	meta: WriteMeta,
	patch: Record<string, unknown>
): Record<string, string> {
	const keys = Object.keys(patch);
	if (keys.length === 0) {
		throw new ValidationError(400, 'body', 'No settings supplied.');
	}

	const normalised: Array<[string, string]> = [];
	for (const key of keys) {
		if (!isWritableSettingKey(key)) {
			throw new ValidationError(
				422,
				key,
				`Setting "${key}" is not writable through the API. Writable: ${WRITABLE_SETTING_KEYS.join(', ')}`
			);
		}
		const raw = patch[key];
		if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
			throw new ValidationError(400, key, `Setting "${key}" must be a string, number or boolean.`);
		}
		// `String(true)` is 'true', and every reader of a flag tests `=== '1'`
		// (see drinksEnabled). A boolean must become the form the readers understand
		// or the operator gets a 200 and no effect.
		normalised.push([key, typeof raw === 'boolean' ? (raw ? '1' : '0') : String(raw)]);
	}

	const apply = db.transaction((): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const [key, value] of normalised) {
			const before = getSettingOn(db, key);
			db.prepare(
				'INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
			).run(key, value);
			insertAuditRow(db, {
				keyId: meta.keyId,
				method: meta.method,
				path: meta.path,
				scopeUsed: meta.scopeUsed,
				targetTable: 'site_settings',
				targetId: key,
				requestId: meta.requestId,
				statusCode: 200,
				before: before === null ? null : { key, value: before },
				after: { key, value }
			});
			out[key] = value;
		}
		return out;
	});

	return apply();
}

/* ------------------------------------------------------------------ slots -- */

export interface SlotRow {
	id: number;
	day_of_week: number;
	start_time: string;
	end_time: string;
	capacity: number;
	active: number;
	slot_type: string;
	capacity_drinks: number | null;
}

function readSlot(db: Database.Database, id: number): SlotRow | undefined {
	return db.prepare('SELECT * FROM time_slots WHERE id = ?').get(id) as SlotRow | undefined;
}

/**
 * Reject a window that already exists for the same day and type.
 *
 * Nothing in the schema prevents duplicates, and two slots sharing a
 * "start-end" label are worse than untidy: each advertises its own capacity
 * while a single hold counts against both, because holds are matched by label.
 */
function assertNoDuplicateWindow(
	db: Database.Database,
	slot: ValidatedSlot,
	excludeId: number
): void {
	const clash = db
		.prepare(
			`SELECT id FROM time_slots
			  WHERE day_of_week = ? AND start_time = ? AND end_time = ? AND slot_type = ? AND id != ?`
		)
		.get(slot.day_of_week, slot.start_time, slot.end_time, slot.slot_type, excludeId) as
		| { id: number }
		| undefined;
	if (clash) {
		throw new ValidationError(
			422,
			'start_time',
			`That window already exists for this day and slot type (slot ${clash.id}).`
		);
	}
}

function auditRow(
	db: Database.Database,
	meta: WriteMeta,
	table: string,
	targetId: number | string,
	before: unknown,
	after: unknown,
	statusCode: number
): void {
	insertAuditRow(db, {
		keyId: meta.keyId,
		method: meta.method,
		path: meta.path,
		scopeUsed: meta.scopeUsed,
		targetTable: table,
		targetId,
		requestId: meta.requestId,
		statusCode,
		before,
		after
	});
}

export function createSlot(
	db: Database.Database,
	meta: WriteMeta,
	body: Record<string, unknown>
): SlotRow {
	const v = validateSlot(body);
	const insert = db.transaction((): SlotRow => {
		assertNoDuplicateWindow(db, v, -1);
		const result = db
			.prepare(
				`INSERT INTO time_slots (day_of_week, start_time, end_time, capacity, active, slot_type, capacity_drinks)
				 VALUES (?,?,?,?,?,?,?)`
			)
			.run(
				v.day_of_week,
				v.start_time,
				v.end_time,
				v.capacity,
				v.active,
				v.slot_type,
				v.capacity_drinks
			);
		const id = Number(result.lastInsertRowid);
		const row = readSlot(db, id) as SlotRow;
		auditRow(db, meta, 'time_slots', id, null, row, 201);
		return row;
	});
	return insert();
}

const SLOT_COLUMNS = [
	'day_of_week',
	'start_time',
	'end_time',
	'capacity',
	'active',
	'slot_type',
	'capacity_drinks'
] as const;

export function updateSlot(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	patch: Record<string, unknown>
): SlotRow {
	const apply = db.transaction((): SlotRow => {
		const existing = readSlot(db, id);
		if (!existing) throw new ValidationError(404, 'id', 'Slot not found');

		const merged: Record<string, unknown> = {};
		for (const col of SLOT_COLUMNS) {
			merged[col] = Object.prototype.hasOwnProperty.call(patch, col)
				? patch[col]
				: (existing as unknown as Record<string, unknown>)[col];
		}
		const v = validateSlot(merged);
		assertNoDuplicateWindow(db, v, id);

		db.prepare(
			`UPDATE time_slots
			    SET day_of_week = ?, start_time = ?, end_time = ?, capacity = ?, active = ?,
			        slot_type = ?, capacity_drinks = ?
			  WHERE id = ?`
		).run(
			v.day_of_week,
			v.start_time,
			v.end_time,
			v.capacity,
			v.active,
			v.slot_type,
			v.capacity_drinks,
			id
		);
		const row = readSlot(db, id) as SlotRow;
		auditRow(db, meta, 'time_slots', id, existing, row, 200);
		return row;
	});
	return apply();
}

/* ------------------------------------------------------------------ drops -- */

export interface DropItemRow {
	id: number;
	drop_id: number;
	product_id: number;
	quantity_available: number;
	price_cents_override: number | null;
}

export interface DropRow {
	id: number;
	title: string;
	drop_date: string;
	opens_at: string;
	closes_at: string | null;
	pickup_start: string | null;
	pickup_end: string | null;
	status: string;
	items: DropItemRow[];
}

function readDrop(db: Database.Database, id: number): DropRow | undefined {
	const drop = db.prepare('SELECT * FROM drops WHERE id = ?').get(id) as
		| Omit<DropRow, 'items'>
		| undefined;
	if (!drop) return undefined;
	const items = db
		.prepare('SELECT * FROM drop_items WHERE drop_id = ? ORDER BY id')
		.all(id) as DropItemRow[];
	return { ...drop, items };
}

interface ValidatedDropItem {
	product_id: number;
	quantity_available: number;
	price_cents_override: number | null;
}

/**
 * Validate the items of a drop against the catalog.
 *
 * Two controls live here and nowhere else. A drink must not enter a drop —
 * `drop_items` carries a bare `product_id` and checkout's drop branch can only
 * fail closed on it, which the customer sees as a mystery. And
 * `price_cents_override` is a SECOND price for the same product, so the floor
 * guard has to apply to it too or a drop simply undercuts the floor.
 */
function validateDropItems(db: Database.Database, raw: unknown): ValidatedDropItem[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new ValidationError(400, 'items', 'A drop needs at least one item.');
	}
	const items: ValidatedDropItem[] = [];
	for (const entry of raw) {
		const item = (entry ?? {}) as Record<string, unknown>;
		const productId = Number(item.product_id);
		const product = Number.isInteger(productId) ? getDroppableProduct(db, productId) : undefined;
		if (!product) {
			throw new ValidationError(
				400,
				'items',
				`Product ${item.product_id} cannot be sold in a drop (unknown, or a reservation-only drink).`
			);
		}
		const quantity = Number(item.quantity_available);
		if (!Number.isInteger(quantity) || quantity <= 0) {
			throw new ValidationError(
				400,
				'items',
				`Product ${productId} needs a quantity of at least 1.`
			);
		}
		let override: number | null = null;
		if (item.price_cents_override !== undefined && item.price_cents_override !== null) {
			override = Number(item.price_cents_override);
			if (!Number.isInteger(override) || override < 0) {
				throw new ValidationError(
					400,
					'items',
					`Product ${productId}: price_cents_override must be a non-negative integer (cents).`
				);
			}
			const floor = (
				db.prepare('SELECT floor_price_cents AS f FROM products WHERE id = ?').get(productId) as {
					f: number | null;
				}
			).f;
			assertPriceAtOrAboveFloor(override, floor);
		}
		items.push({
			product_id: productId,
			quantity_available: quantity,
			price_cents_override: override
		});
	}
	return items;
}

export function createDrop(
	db: Database.Database,
	meta: WriteMeta,
	body: Record<string, unknown>
): DropRow {
	const v = validateDrop(body);
	// Items are checked against the catalog BEFORE the transaction opens, so a bad
	// product never takes the write lock on a database the admin app shares.
	const items = validateDropItems(db, body.items);

	const insert = db.transaction((): DropRow => {
		const result = db
			.prepare(
				`INSERT INTO drops (title, drop_date, opens_at, closes_at, pickup_start, pickup_end, status)
				 VALUES (?,?,?,?,?,?,?)`
			)
			.run(v.title, v.drop_date, v.opens_at, v.closes_at, v.pickup_start, v.pickup_end, v.status);
		const id = Number(result.lastInsertRowid);
		const stmt = db.prepare(
			'INSERT INTO drop_items (drop_id, product_id, quantity_available, price_cents_override) VALUES (?,?,?,?)'
		);
		for (const item of items) {
			stmt.run(id, item.product_id, item.quantity_available, item.price_cents_override);
		}
		const row = readDrop(db, id) as DropRow;
		auditRow(db, meta, 'drops', id, null, row, 201);
		return row;
	});
	return insert();
}

const DROP_COLUMNS = [
	'title',
	'drop_date',
	'opens_at',
	'closes_at',
	'pickup_start',
	'pickup_end',
	'status'
] as const;

/**
 * Update a drop's own fields. Items are deliberately NOT patched here: changing
 * the line items of a drop that may already have orders against it is its own
 * operation with its own reasoning, not a side effect of renaming it.
 */
export function updateDrop(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	patch: Record<string, unknown>
): DropRow {
	const apply = db.transaction((): DropRow => {
		const existing = readDrop(db, id);
		if (!existing) throw new ValidationError(404, 'id', 'Drop not found');

		const merged: Record<string, unknown> = {};
		for (const col of DROP_COLUMNS) {
			merged[col] = Object.prototype.hasOwnProperty.call(patch, col)
				? patch[col]
				: (existing as unknown as Record<string, unknown>)[col];
		}
		const v = validateDrop(merged);

		db.prepare(
			`UPDATE drops
			    SET title = ?, drop_date = ?, opens_at = ?, closes_at = ?, pickup_start = ?,
			        pickup_end = ?, status = ?
			  WHERE id = ?`
		).run(
			v.title,
			v.drop_date,
			v.opens_at,
			v.closes_at,
			v.pickup_start,
			v.pickup_end,
			v.status,
			id
		);

		const row = readDrop(db, id) as DropRow;
		auditRow(db, meta, 'drops', id, existing, row, 200);
		return row;
	});
	return apply();
}

/* --------------------------------------------------------------- registry -- */

export interface ResourceWriter {
	/** The scope `withScope` must authorize before the handler can run. */
	scope: string;
	/** For the audit row and for error text. */
	table: string;
	create?: (db: Database.Database, meta: WriteMeta, body: Record<string, unknown>) => unknown;
	update?: (
		db: Database.Database,
		meta: WriteMeta,
		id: number,
		patch: Record<string, unknown>
	) => unknown;
	/** `settings` is addressed by key; everything else by integer id. */
	patchWholeResource?: (
		db: Database.Database,
		meta: WriteMeta,
		patch: Record<string, unknown>
	) => unknown;
}

/**
 * Which resources accept writes, and through which scope.
 *
 * Frozen and explicit, for the same reason the read registry is: the alternative
 * is a route deriving a table name from the URL.
 *
 * `orders`, `subscriptions` and `reservations` are deliberately absent. Orders
 * arrive from checkout, reservations from the booking flow, and subscriptions are
 * changed through the delivery actions in `deliveries.ts` rather than by patching
 * columns.
 *
 * A resource missing here answers **404 `unknown_resource`**, not 405 — the route
 * passes `NO_SCOPE` when `getWriter` returns null, so there is no scope to check
 * and nothing to report as method-not-allowed. (This comment said 405 until the
 * PR8 doc review traced the claim back to here; 405 is what a resource that HAS a
 * writer but not this verb returns.) Either way nothing silently accepts a write.
 */
export const WRITERS: Readonly<Record<string, ResourceWriter>> = Object.freeze({
	products: Object.freeze({
		scope: 'products:write',
		table: 'products',
		create: createProduct,
		update: updateProduct
	}),
	slots: Object.freeze({
		scope: 'slots:write',
		table: 'time_slots',
		create: createSlot,
		update: updateSlot
	}),
	drops: Object.freeze({
		scope: 'drops:write',
		table: 'drops',
		create: createDrop,
		update: updateDrop
	}),
	settings: Object.freeze({
		scope: 'settings:write',
		table: 'site_settings',
		patchWholeResource: updateSettings
	})
}) as Readonly<Record<string, ResourceWriter>>;

export function getWriter(name: string | undefined | null): ResourceWriter | null {
	if (!name) return null;
	return Object.prototype.hasOwnProperty.call(WRITERS, name) ? WRITERS[name] : null;
}

/* --------------------------------------------------------------- failures -- */

const ERROR_CODES: Readonly<Record<number, string>> = Object.freeze({
	400: 'invalid_request',
	404: 'not_found',
	405: 'method_not_allowed',
	// A delivery action refused because the subscription is in the wrong state —
	// canceled, already skipped this cycle, or changed under the request.
	// The card itself was declined. NOT a 502: there is no outage and retrying
	// unchanged will fail again, so it must not be reported as transient.
	402: 'card_declined',
	409: 'conflict',
	422: 'unprocessable_entity',
	500: 'internal_error',
	// Stripe refused the change. Distinct from 500 because it is retryable and the
	// fault is not ours; the driver's text is logged, never returned.
	502: 'billing_unavailable'
});

/**
 * Turn a rejected write into its response, and record that it was attempted.
 *
 * A refused write is not a mutation, so `catalog`'s in-transaction audit never
 * ran for it — but "who tried to put the 16oz bag below its floor" is exactly
 * the question the audit table exists to answer. Uses the SWALLOWING
 * `recordAudit`: a lost audit row must not turn a clean 422 into a 500.
 *
 * Returns null for anything that is not a validation failure, so the caller
 * rethrows and `withScope` renders a generic 500 — an unexpected exception must
 * never have its text returned to the caller.
 */
export function rejectWrite(
	db: Database.Database,
	meta: WriteMeta,
	err: unknown,
	requestId: string
): Response | null {
	if (!(err instanceof ValidationError)) return null;

	recordAudit(db, {
		keyId: meta.keyId,
		method: meta.method,
		path: meta.path,
		scopeUsed: meta.scopeUsed,
		targetTable: meta.table ?? null,
		targetId: meta.targetId ?? null,
		requestId: meta.requestId,
		statusCode: err.status,
		before: null,
		after: { rejected: err.message, field: err.field }
	});

	// NB: apiError's 5th parameter is extraHEADERS, not error detail. The offending
	// field travels in the message text; the envelope carries only code + message.
	return apiError(err.status, ERROR_CODES[err.status] ?? 'invalid_request', err.message, requestId);
}
