import { json, error } from '@sveltejs/kit';
import type { NumericRange } from '@sveltejs/kit';
import { isAuthenticated } from '$lib/server/auth';
import { DRINK_CATEGORY, getDb } from '$lib/server/db';
import {
	ValidationError,
	validateProduct,
	assertPriceAtOrAboveFloor,
	assertVariantPricesAtOrAboveFloor
} from '$lib/server/validators';

/**
 * Validation lives in `$lib/server/validators.ts` so this editor, the Express
 * admin and the /api/v1 operator API all accept and reject exactly the same
 * products. It is framework-free, so its refusals arrive as ValidationError and
 * are translated to kit errors here.
 */
function validateProductOrThrow(body: Record<string, unknown>, requireId = false) {
	try {
		return validateProduct(body, { requireId });
	} catch (err) {
		if (err instanceof ValidationError)
			throw error(err.status as NumericRange<400, 599>, err.message);
		throw err;
	}
}

/**
 * The price floor applies to the admin editor too. It is the same money, and a
 * guard that only the API enforces is a guard with a second door.
 */
function assertFloor(
	db: ReturnType<typeof getDb>,
	id: number,
	priceCents: number,
	variantsJson: string | null
) {
	const row = db
		.prepare('SELECT floor_price_cents AS f, variant_floors_json AS vf FROM products WHERE id = ?')
		.get(id) as { f: number | null; vf: string | null } | undefined;
	try {
		assertPriceAtOrAboveFloor(priceCents, row?.f ?? null);
		// The variants JSON holds a second price per size, which checkout honours.
		assertVariantPricesAtOrAboveFloor(variantsJson, row?.f ?? null, row?.vf ?? null);
	} catch (err) {
		if (err instanceof ValidationError)
			throw error(err.status as NumericRange<400, 599>, err.message);
		throw err;
	}
}

export function GET({ cookies }) {
	if (!isAuthenticated(cookies)) throw error(401, 'Unauthorized');
	const db = getDb();
	const products = db.prepare('SELECT * FROM products ORDER BY category, name').all();
	return json(products);
}

/**
 * Whether a product is a made-to-order drink is not an editable field: the
 * reservation system selects on `category = 'drinks'` and the storefront excludes
 * it, so moving a product across that line in either direction silently breaks
 * one of the two systems.
 */
function assertDrinkCategoryUnchanged(db: ReturnType<typeof getDb>, id: number, submitted: string) {
	const existing = db.prepare('SELECT category FROM products WHERE id = ?').get(id) as
		| { category: string }
		| undefined;
	if (!existing) throw error(404, 'Product not found');
	if ((existing.category === DRINK_CATEGORY) !== (submitted === DRINK_CATEGORY)) {
		throw error(400, 'A product cannot be moved into or out of the drinks category.');
	}
}

export async function POST({ request, cookies }) {
	if (!isAuthenticated(cookies)) throw error(401, 'Unauthorized');
	const body = await request.json();
	const validated = validateProductOrThrow(body);
	if (validated.category === DRINK_CATEGORY) {
		throw error(
			400,
			'Drinks cannot be created here — they are seeded by the app and sold through reservations.'
		);
	}
	const db = getDb();
	const result = db
		.prepare(
			'INSERT INTO products (name, category, description, price_cents, variants, subscribable, image) VALUES (?, ?, ?, ?, ?, ?, ?)'
		)
		.run(
			validated.name,
			validated.category,
			validated.description,
			validated.price_cents,
			validated.variants,
			validated.subscribable,
			validated.image
		);
	return json({ id: result.lastInsertRowid });
}

export async function PUT({ request, cookies }) {
	if (!isAuthenticated(cookies)) throw error(401, 'Unauthorized');
	const body = await request.json();
	const validated = validateProductOrThrow(body, true);
	const db = getDb();
	assertDrinkCategoryUnchanged(db, validated.id!, validated.category);
	assertFloor(db, validated.id!, validated.price_cents, validated.variants);
	const stockQuantity =
		body.stock_quantity !== undefined
			? body.stock_quantity === null
				? null
				: Number(body.stock_quantity)
			: undefined;
	db.prepare(
		'UPDATE products SET name=?, category=?, description=?, price_cents=?, variants=?, subscribable=?, active=?, image=? WHERE id=?'
	).run(
		validated.name,
		validated.category,
		validated.description,
		validated.price_cents,
		validated.variants,
		validated.subscribable,
		validated.active,
		validated.image,
		validated.id
	);
	if (stockQuantity !== undefined) {
		db.prepare('UPDATE products SET stock_quantity = ? WHERE id = ?').run(
			stockQuantity,
			validated.id
		);
	}
	return json({ ok: true });
}

export async function DELETE({ request, cookies }) {
	if (!isAuthenticated(cookies)) throw error(401, 'Unauthorized');
	const { id } = await request.json();
	if (!id || typeof id !== 'number') throw error(400, 'Valid id required');
	const db = getDb();
	db.prepare('UPDATE products SET active = 0 WHERE id = ?').run(id);
	return json({ ok: true });
}
