/**
 * Framework-free validation for product writes.
 *
 * Extracted from `api/admin/products/+server.ts` so the SvelteKit admin route,
 * the /api/v1 operator API and the Express admin editor all validate through
 * ONE implementation. Deliberately imports nothing from @sveltejs/kit: the
 * Express app cannot use `error()`, and the vitest harness runs these modules
 * as plain Node. Callers map `ProductValidationError.status` onto their own
 * error helper.
 */

export const DRINK_CATEGORY = 'drinks';

/**
 * Must list every category actually present in the products table, or editing a
 * product of an unlisted category 400s. Keep in sync with
 * `admin/routes/products.js`, the editor that is actually deployed.
 */
export const VALID_PRODUCT_CATEGORIES: ReadonlySet<string> = Object.freeze(
	new Set(['coffee', 'bakery', 'hotplate', DRINK_CATEGORY])
) as ReadonlySet<string>;

export const MAX_NAME_LENGTH = 100;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_IMAGE_LENGTH = 255;
/** $10,000. A price above this is a units mistake, not a product. */
export const MAX_PRICE_CENTS = 1000000;

/** Columns a product write may set. `id` is addressed, never patched. */
const PATCHABLE_COLUMNS = [
	'name',
	'category',
	'description',
	'price_cents',
	'variants',
	'subscribable',
	'active',
	'image'
] as const;

export type ProductColumn = (typeof PATCHABLE_COLUMNS)[number];

export type ValidatedProduct = {
	name: string;
	category: string;
	description: string;
	price_cents: number;
	variants: string | null;
	subscribable: number;
	active: number;
	image: string | null;
	id?: number;
};

/**
 * A rejected write. `status` is the HTTP status the caller should return:
 * 400 for a malformed field, 422 for a well-formed value that policy refuses
 * (today only an under-floor price).
 */
export class ValidationError extends Error {
	readonly status: number;
	readonly field: string;

	constructor(status: number, field: string, message: string) {
		super(message);
		this.name = new.target.name;
		this.status = status;
		this.field = field;
	}
}

/** A rejected product write. Kept as its own type so a caller can tell them apart. */
export class ProductValidationError extends ValidationError {}

function reject(field: string, message: string): never {
	throw new ProductValidationError(400, field, message);
}

/** Normalise `variants` to the JSON TEXT the column stores, or null. */
function normalizeVariants(raw: unknown): string | null {
	if (raw === null || raw === undefined || raw === '') return null;
	try {
		const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
		if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
		return typeof raw === 'string' ? raw : JSON.stringify(raw);
	} catch {
		return reject('variants', 'Variants must be valid JSON');
	}
}

/** Image paths are written into pages, so they are typed and capped like any other text column. */
function normalizeImage(raw: unknown): string | null {
	if (raw === null || raw === undefined || raw === '') return null;
	if (typeof raw !== 'string') {
		return reject('image', 'Image must be a string path, or null');
	}
	if (raw.length > MAX_IMAGE_LENGTH) {
		return reject('image', `Image path must be ${MAX_IMAGE_LENGTH} characters or less`);
	}
	return raw;
}

export function validateProduct(
	body: Record<string, unknown>,
	opts: { requireId?: boolean } = {}
): ValidatedProduct {
	const { requireId = false } = opts;

	if (requireId && (typeof body.id !== 'number' || !Number.isInteger(body.id) || body.id <= 0)) {
		reject('id', 'Valid id required');
	}
	if (typeof body.name !== 'string' || body.name.trim().length === 0) {
		reject('name', 'Name is required');
	}
	const name = (body.name as string).trim();
	if (name.length > MAX_NAME_LENGTH) {
		reject('name', `Name must be ${MAX_NAME_LENGTH} characters or less`);
	}
	if (typeof body.category !== 'string' || !VALID_PRODUCT_CATEGORIES.has(body.category)) {
		reject('category', `Category must be one of: ${[...VALID_PRODUCT_CATEGORIES].join(', ')}`);
	}
	const description = typeof body.description === 'string' ? body.description.trim() : '';
	if (description.length > MAX_DESCRIPTION_LENGTH) {
		reject('description', `Description must be ${MAX_DESCRIPTION_LENGTH} characters or less`);
	}
	const price = body.price_cents;
	if (typeof price !== 'number' || !Number.isInteger(price) || price < 0) {
		reject('price_cents', 'Price must be a non-negative integer (cents)');
	}
	if ((price as number) > MAX_PRICE_CENTS) {
		reject('price_cents', 'Price exceeds maximum allowed');
	}

	return {
		name,
		category: body.category as string,
		description,
		price_cents: price as number,
		variants: normalizeVariants(body.variants),
		subscribable: body.subscribable ? 1 : 0,
		// SQLite returns `active` as the INTEGER 0, and `0 !== false` is true, so the
		// obvious `body.active !== false` turned every PATCH of an inactive product
		// into a REACTIVATION — the two drinks ship inactive deliberately — and made
		// `{active: 0}` a silent no-op. Same rule as validateSlot, for the same reason.
		active: body.active === undefined ? 1 : body.active ? 1 : 0,
		image: normalizeImage(body.image),
		...(requireId ? { id: body.id as number } : {})
	};
}

function formatCents(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

/**
 * The price floor Deborah set: the least she will accept for an item.
 *
 * A floor that is absent, zero or corrupt means UNCONSTRAINED — deliberately.
 * A guard that blocks every write because one row holds a bad value is an
 * outage, and the floor is a business rule, not a security control.
 *
 * Note the stated floors are what she needs to NET, while `price_cents` is the
 * gross list price, so this comparison is slightly weaker than her real
 * requirement by the Stripe fee (~2.9% + $0.30). Tightening it would put the
 * floor ABOVE prices the storefront already charges, which would block
 * legitimate edits; see TASKS.md.
 */
export function assertPriceAtOrAboveFloor(
	priceCents: number,
	floorPriceCents: number | null | undefined
): void {
	if (
		typeof floorPriceCents !== 'number' ||
		!Number.isInteger(floorPriceCents) ||
		floorPriceCents <= 0
	) {
		return;
	}
	if (priceCents < floorPriceCents) {
		throw new ProductValidationError(
			422,
			'price_cents',
			`Price ${formatCents(priceCents)} is below the floor of ${formatCents(floorPriceCents)} for this product`
		);
	}
}

/**
 * PATCH is a PARTIAL update: a column the caller did not mention keeps its
 * current value. Returns a new object; neither input is mutated.
 */
export function mergeProductPatch(
	existing: Record<string, unknown>,
	patch: Record<string, unknown>
): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	if (existing.id !== undefined) merged.id = existing.id;
	for (const col of PATCHABLE_COLUMNS) {
		merged[col] = Object.prototype.hasOwnProperty.call(patch, col) ? patch[col] : existing[col];
	}
	return merged;
}

/* ------------------------------------------------------------------ slots -- */

export const SLOT_TYPES = ['pickup', DRINK_CATEGORY] as const;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface ValidatedSlot {
	day_of_week: number;
	start_time: string;
	end_time: string;
	capacity: number;
	capacity_drinks: number | null;
	slot_type: string;
	active: number;
}

/**
 * Validate a time slot. Ported verbatim in behaviour from
 * `api/admin/slots/+server.ts` so the admin editor and the operator API cannot
 * drift apart on what a valid window is.
 */
export function validateSlot(body: Record<string, unknown>): ValidatedSlot {
	const dow = Number(body.day_of_week);
	if (!Number.isInteger(dow) || dow < 0 || dow > 6) {
		throw new ValidationError(
			400,
			'day_of_week',
			'Day of week must be 0 (Sunday) to 6 (Saturday).'
		);
	}

	const start = String(body.start_time ?? '');
	const end = String(body.end_time ?? '');
	if (!TIME_RE.test(start) || !TIME_RE.test(end)) {
		throw new ValidationError(400, 'start_time', 'Times must be in 24-hour HH:MM form.');
	}
	if (start >= end) {
		throw new ValidationError(400, 'start_time', 'The start time must be before the end time.');
	}

	const slotType = String(body.slot_type ?? 'pickup');
	if (!(SLOT_TYPES as readonly string[]).includes(slotType)) {
		throw new ValidationError(
			400,
			'slot_type',
			`Slot type must be one of: ${SLOT_TYPES.join(', ')}.`
		);
	}

	const capacity = Number(body.capacity ?? 0);
	if (!Number.isInteger(capacity) || capacity < 0) {
		throw new ValidationError(400, 'capacity', 'Capacity must be a whole number of zero or more.');
	}

	// A drinks window with no drink capacity is not a harmless default: the
	// capacity engine reads NULL as zero and fails closed, so the window is
	// permanently "sold out" with nothing to tell the operator why.
	let capacityDrinks: number | null = null;
	if (slotType === DRINK_CATEGORY) {
		capacityDrinks = Number(body.capacity_drinks);
		if (!Number.isInteger(capacityDrinks) || capacityDrinks <= 0) {
			throw new ValidationError(
				400,
				'capacity_drinks',
				'A drinks window needs a drink capacity of at least 1, otherwise it can never be booked.'
			);
		}
	}

	return {
		day_of_week: dow,
		start_time: start,
		end_time: end,
		capacity,
		capacity_drinks: capacityDrinks,
		slot_type: slotType,
		// GET returns `active` as the integer 0/1, so a client that reads a slot and
		// writes it back sends 0 — which is not `=== false`. Reading that as
		// "active" would silently reactivate a window taken offline on purpose.
		active: body.active === undefined ? 1 : body.active ? 1 : 0
	};
}

/* ------------------------------------------------------------------ drops -- */

export const DROP_STATUSES: ReadonlySet<string> = new Set([
	'scheduled',
	'live',
	'sold_out',
	'closed'
]);

const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date in YYYY-MM-DD form — rejects 2026-02-30 and 2026-13-01. */
export function isCalendarDate(value: string): boolean {
	if (!CALENDAR_DATE_RE.test(value)) return false;
	const [y, m, d] = value.split('-').map(Number);
	if (m < 1 || m > 12 || d < 1) return false;
	const date = new Date(Date.UTC(y, m - 1, d));
	return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?Z?$/;

const TIMESTAMP_MESSAGE =
	'Timestamps must be YYYY-MM-DDTHH:MM (optionally with seconds and a trailing Z).';

/**
 * A drop's opens_at/closes_at are COMPARED, not merely stored: the public route
 * publishes with `opens_at <= ?` bound to `new Date().toISOString()`. That
 * comparison is lexicographic, so a space-separated timestamp — the shape
 * SQLite's CURRENT_TIMESTAMP writes — sorts BELOW an ISO string at the same
 * instant (`' '` 0x20 < `'T'` 0x54) and publishes the drop to the storefront
 * IMMEDIATELY. Free text sorts the other way and the drop never appears at all,
 * with a 201 and no error. So the shape is enforced here, where it can still be
 * refused.
 */
export function isLocalTimestamp(value: string): boolean {
	const match = TIMESTAMP_RE.exec(value);
	return match !== null && isCalendarDate(match[1]);
}

export interface ValidatedDrop {
	title: string;
	drop_date: string;
	opens_at: string;
	closes_at: string | null;
	pickup_start: string | null;
	pickup_end: string | null;
	status: string;
}

export function validateDrop(body: Record<string, unknown>): ValidatedDrop {
	const title = typeof body.title === 'string' ? body.title.trim() : '';
	if (title.length === 0) throw new ValidationError(400, 'title', 'A drop title is required.');
	if (title.length > MAX_NAME_LENGTH) {
		throw new ValidationError(400, 'title', `Title must be ${MAX_NAME_LENGTH} characters or less`);
	}

	const dropDate = typeof body.drop_date === 'string' ? body.drop_date.trim() : '';
	if (!isCalendarDate(dropDate)) {
		throw new ValidationError(
			400,
			'drop_date',
			'drop_date must be a real date in YYYY-MM-DD form.'
		);
	}

	const opensAt = typeof body.opens_at === 'string' ? body.opens_at.trim() : '';
	if (opensAt.length === 0) {
		throw new ValidationError(
			400,
			'opens_at',
			'opens_at is required — a drop with no opening time never opens.'
		);
	}
	if (!isLocalTimestamp(opensAt)) throw new ValidationError(400, 'opens_at', TIMESTAMP_MESSAGE);

	const optional = (key: 'closes_at' | 'pickup_start' | 'pickup_end'): string | null => {
		const raw = body[key];
		if (raw === null || raw === undefined || raw === '') return null;
		const value = String(raw).trim();
		if (!isLocalTimestamp(value)) throw new ValidationError(400, key, TIMESTAMP_MESSAGE);
		return value;
	};

	const closesAt = optional('closes_at');
	if (closesAt !== null && closesAt <= opensAt) {
		throw new ValidationError(400, 'closes_at', 'A drop must close after it opens.');
	}

	const status = typeof body.status === 'string' ? body.status : 'scheduled';
	if (!DROP_STATUSES.has(status)) {
		throw new ValidationError(
			400,
			'status',
			`Status must be one of: ${[...DROP_STATUSES].join(', ')}.`
		);
	}

	return {
		title,
		drop_date: dropDate,
		opens_at: opensAt,
		closes_at: closesAt,
		pickup_start: optional('pickup_start'),
		pickup_end: optional('pickup_end'),
		status
	};
}

/* --------------------------------------------------- variant price floors -- */

export interface VariantPrice {
	name: string;
	price_cents: number;
}

/**
 * The priced variants of a product, or an empty list.
 *
 * Production stores `{"sizes":[{"name":"8oz","price_cents":1399}, …]}` — a
 * SECOND price for the same product, which checkout honours. The seeded shape is
 * `{"sizes":["8oz","16oz"]}`, which carries no price and so has nothing to
 * check. Anything unparseable yields an empty list: this reads data that is
 * already stored, and throwing here would block a write over a row somebody else
 * wrote badly.
 */
export function parseVariantPrices(raw: unknown): VariantPrice[] {
	if (typeof raw !== 'string' || raw.trim() === '') return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	const sizes = (parsed as { sizes?: unknown } | null)?.sizes;
	if (!Array.isArray(sizes)) return [];

	const out: VariantPrice[] = [];
	for (const size of sizes) {
		if (size === null || typeof size !== 'object') continue;
		const entry = size as { name?: unknown; price_cents?: unknown };
		if (typeof entry.price_cents !== 'number' || !Number.isFinite(entry.price_cents)) continue;
		out.push({ name: String(entry.name ?? ''), price_cents: entry.price_cents });
	}
	return out;
}

/** A `{"8oz":1300}` map of per-variant floors, ignoring anything malformed. */
function parseVariantFloors(raw: unknown): Record<string, number> {
	if (raw === null || raw === undefined) return {};
	let parsed: unknown = raw;
	if (typeof raw === 'string') {
		try {
			parsed = JSON.parse(raw);
		} catch {
			return {};
		}
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

	const out: Record<string, number> = {};
	for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
		if (typeof value === 'number' && Number.isInteger(value) && value > 0) out[name] = value;
	}
	return out;
}

/**
 * Enforce the floor on every PRICED VARIANT, not just on `products.price_cents`.
 *
 * Found by live verification: the only sellable coffee is one row whose 8oz and
 * 16oz prices live in the variants JSON, so a floor checked only on the column
 * could be walked around by rewriting that JSON — the same bypass
 * `price_cents_override` opened from the drop side. A variant with no floor of
 * its own falls back to the product floor, so a NEW size cannot be used to slip
 * underneath either.
 */
export function assertVariantPricesAtOrAboveFloor(
	variantsJson: unknown,
	floorPriceCents: number | null | undefined,
	variantFloors: unknown
): void {
	const variants = parseVariantPrices(variantsJson);
	if (variants.length === 0) return;

	const floors = parseVariantFloors(variantFloors);
	for (const variant of variants) {
		const floor = floors[variant.name] ?? floorPriceCents;
		if (
			typeof floor !== 'number' ||
			!Number.isInteger(floor) ||
			floor <= 0 ||
			variant.price_cents >= floor
		) {
			continue;
		}
		throw new ValidationError(
			422,
			'variants',
			`Variant "${variant.name}" at ${formatCents(variant.price_cents)} is below the floor of ${formatCents(floor)}`
		);
	}
}
