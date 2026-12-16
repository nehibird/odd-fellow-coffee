/**
 * Read-only resource registry for `/api/v1`.
 *
 * One registry and one pair of route files rather than fourteen hand-written
 * endpoints: every resource then shares the same scope gate, the same column
 * allow-list discipline and the same pagination, and adding one cannot
 * accidentally skip a control.
 *
 * COLUMNS ARE AN ALLOW-LIST, NEVER `SELECT *`. A column added to a table later
 * is invisible to the API until someone names it here, which is the safe default:
 * the alternative leaks the next sensitive column somebody adds.
 *
 * `stripe_session_id` is deliberately NOT exposed on orders or reservations. It
 * is not merely an identifier — `releaseCapacity` and `confirmReservation` treat
 * it as the CREDENTIAL that authorises releasing or confirming a reservation
 * (see `reservations.ts`), so handing it to any key holding a read scope would
 * hand over the ability to act on that reservation.
 *
 * `api_keys`, `api_key_audit`, `idempotency_keys` and `processed_stripe_events`
 * are absent on purpose and must stay absent.
 */
import type Database from 'better-sqlite3';
import type { Scope } from './apikeys';

export interface ResourceDef {
	table: string;
	/** Scope required to read it. */
	scope: Scope;
	/** Explicit allow-list. */
	columns: readonly string[];
	/** Identifier column, used for lookups and as the pagination cursor. */
	idColumn: string;
	/**
	 * Cursor comparison type. Integer ids must compare numerically — a text
	 * comparison orders '10' before '9' and silently skips rows.
	 */
	idType: 'integer' | 'text';
}

const RESOURCE_DEFS: Record<string, ResourceDef> = {
	products: {
		table: 'products',
		scope: 'products:read',
		columns: [
			'id',
			'name',
			'category',
			'description',
			'price_cents',
			'variants',
			'subscribable',
			'active',
			'image',
			'stock_quantity',
			'created_at'
		],
		idColumn: 'id',
		idType: 'integer'
	},
	orders: {
		table: 'orders',
		scope: 'orders:read',
		columns: [
			'id',
			'customer_email',
			'customer_name',
			'items',
			'total_cents',
			'status',
			'stage',
			'drop_id',
			'shipping_name',
			'shipping_address',
			'shipping_method',
			'shipping_cents',
			'tracking_number',
			'created_at'
		],
		idColumn: 'id',
		idType: 'integer'
	},
	subscriptions: {
		table: 'subscriptions',
		scope: 'subs:read',
		columns: [
			'id',
			'stripe_subscription_id',
			'customer_email',
			'product_id',
			'frequency',
			'status',
			'current_period_end',
			'cancel_at_period_end',
			'variant',
			'price_cents',
			'shipping_name',
			'shipping_address',
			'next_delivery_date',
			'last_fulfilled_at',
			'cancel_reason',
			'created_at'
		],
		idColumn: 'id',
		idType: 'integer'
	},
	reservations: {
		table: 'reservations',
		scope: 'reservations:read',
		columns: [
			'id',
			'order_id',
			'reservation_date',
			'time_slot',
			'items',
			'customer_name',
			'customer_email',
			'status',
			'drink_count',
			'total_cents',
			'pickup_location',
			'picked_up_at',
			'no_show',
			'reminder_sent_at',
			'created_at'
		],
		idColumn: 'id',
		idType: 'integer'
	},
	slots: {
		table: 'time_slots',
		scope: 'slots:read',
		columns: [
			'id',
			'day_of_week',
			'start_time',
			'end_time',
			'capacity',
			'active',
			'slot_type',
			'capacity_drinks'
		],
		idColumn: 'id',
		idType: 'integer'
	},
	drops: {
		table: 'drops',
		scope: 'drops:read',
		columns: [
			'id',
			'title',
			'drop_date',
			'opens_at',
			'closes_at',
			'pickup_start',
			'pickup_end',
			'status',
			'created_at'
		],
		idColumn: 'id',
		idType: 'integer'
	},
	settings: {
		table: 'site_settings',
		scope: 'settings:read',
		columns: ['key', 'value'],
		idColumn: 'key',
		idType: 'text'
	}
};

/**
 * Frozen DEEPLY, not shallowly.
 *
 * `Object.freeze(RESOURCES)` alone left `RESOURCES.products.table = 'api_keys'`
 * and `RESOURCES.orders.columns.push('stripe_session_id')` both working, while
 * `table` and `columns` are interpolated straight into SQL. No request can reach
 * them today, but the whole SQL-safety argument rests on these values being
 * constants, so they are actually constant.
 */
for (const def of Object.values(RESOURCE_DEFS)) {
	Object.freeze(def.columns);
	Object.freeze(def);
}

export const RESOURCES: Readonly<Record<string, ResourceDef>> = Object.freeze(RESOURCE_DEFS);

export type ResourceName = keyof typeof RESOURCES;

/**
 * Settings keys the API may return — an ALLOW-LIST, not a deny-list.
 *
 * This was a regex deny-list matching /secret|token|password|api_key|.../ with a
 * comment claiming "anything that looks like a credential is withheld". A
 * deny-list cannot deliver that, and the review found the gaps immediately:
 * `smtp_pass`, `smtp_user`, `stripe_sk`, `*_sid`, `*_auth`, `salt`, `hash`, `dsn`,
 * or a `webhook_url` with a token embedded in the path all sail through.
 *
 * `site_settings` is a small, KNOWN set of operational keys, so the same
 * discipline the column allow-lists use applies here: name what is readable, and
 * anything unrecognised — including the next credential somebody stores there — is
 * invisible by default rather than exposed by default.
 *
 * Adding a setting means adding it here. That is the intended friction.
 */
const READABLE_SETTING_KEYS: ReadonlySet<string> = new Set([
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
	'owner_notification_email',
	// Decided for the Operator API money ceilings; listed ahead of the PR that
	// creates them so that PR does not have to remember.
	'max_charge_cents',
	'max_24h_cents',
	'max_24h_refund_cents'
]);

export function isReadableSettingKey(key: string): boolean {
	return READABLE_SETTING_KEYS.has(key);
}

/**
 * The money ceilings are readable but NOT writable through the API.
 *
 * A key holding `settings:write` could otherwise raise its own spending limit
 * and then spend past it, which makes the ceiling decorative. Changing one is an
 * owner action, done in the admin editor or the database.
 */
const OWNER_ONLY_SETTING_KEYS: ReadonlySet<string> = new Set([
	'max_charge_cents',
	'max_24h_cents',
	// Added with the refund ceiling in PR6. It was fail-CLOSED without this — an
	// unlisted key is neither readable nor writable — but it was unreadable too,
	// so an operator could not see their own refund ceiling through the API. The
	// same rule as the other two: readable, never writable.
	'max_24h_refund_cents'
]);

export function isWritableSettingKey(key: string): boolean {
	return READABLE_SETTING_KEYS.has(key) && !OWNER_ONLY_SETTING_KEYS.has(key);
}

export function getResource(name: string | undefined | null): ResourceDef | null {
	if (!name) return null;
	return Object.prototype.hasOwnProperty.call(RESOURCES, name)
		? RESOURCES[name as ResourceName]
		: null;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

/**
 * Clamp a caller-supplied limit. Anything unparseable falls back to the default
 * rather than erroring: a bad `?limit=` is not worth failing a read over, but an
 * unbounded one would let a single request pull the whole orders table.
 */
export function parseLimit(raw: string | null | undefined): number {
	if (raw === null || raw === undefined || raw === '') return DEFAULT_PAGE_LIMIT;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
		return DEFAULT_PAGE_LIMIT;
	}
	return Math.min(parsed, MAX_PAGE_LIMIT);
}

export interface ListResult {
	rows: Record<string, unknown>[];
	/** Pass back as `?after=` for the next page; null when the page is the last. */
	nextCursor: string | null;
}

/**
 * Keyset pagination, not OFFSET.
 *
 * OFFSET re-scans every skipped row and, worse, shifts when rows are inserted
 * concurrently — a caller paging through orders while orders are being created
 * silently skips some. Seeking on the identifier is stable under writes.
 *
 * Column and table names come from the frozen registry above, never from the
 * request, so the interpolation here cannot be influenced by a caller. Values are
 * always bound.
 */
export function listRows(
	db: Database.Database,
	def: ResourceDef,
	opts: { limit?: number; after?: string | null } = {}
): ListResult {
	const limit = opts.limit ?? DEFAULT_PAGE_LIMIT;
	const cols = def.columns.join(', ');

	// One extra row tells us whether another page exists without a second COUNT.
	const probe = limit + 1;
	let rows: Record<string, unknown>[];

	if (opts.after !== null && opts.after !== undefined && opts.after !== '') {
		const raw = String(opts.after).trim();
		// An unusable cursor must NOT silently return page one — that makes a client
		// loop forever over the same rows. `Number.isFinite` was not enough:
		// `Number(' ')` is 0, so `?after=%20`, `?after=0` and `?after=-1` all produced
		// `WHERE id > 0` and handed back the first page with a fresh cursor, which is
		// precisely the loop this guard exists to prevent.
		if (raw === '') return { rows: [], nextCursor: null };
		let cursor: string | number;
		if (def.idType === 'integer') {
			const parsed = Number(raw);
			if (!Number.isInteger(parsed) || parsed < 1) return { rows: [], nextCursor: null };
			cursor = parsed;
		} else {
			cursor = raw;
		}
		rows = db
			.prepare(
				`SELECT ${cols} FROM ${def.table} WHERE ${def.idColumn} > ? ORDER BY ${def.idColumn} ASC LIMIT ?`
			)
			.all(cursor, probe) as Record<string, unknown>[];
	} else {
		rows = db
			.prepare(`SELECT ${cols} FROM ${def.table} ORDER BY ${def.idColumn} ASC LIMIT ?`)
			.all(probe) as Record<string, unknown>[];
	}

	const hasMore = rows.length > limit;
	const page = hasMore ? rows.slice(0, limit) : rows;
	const last = page[page.length - 1];
	return {
		rows: page,
		nextCursor: hasMore && last ? String(last[def.idColumn]) : null
	};
}

export function getRow(
	db: Database.Database,
	def: ResourceDef,
	id: string
): Record<string, unknown> | null {
	const cols = def.columns.join(', ');
	const value: string | number = def.idType === 'integer' ? Number(id) : id;
	if (def.idType === 'integer' && !Number.isInteger(value as number)) return null;
	const row = db
		.prepare(`SELECT ${cols} FROM ${def.table} WHERE ${def.idColumn} = ?`)
		.get(value) as Record<string, unknown> | undefined;
	return row ?? null;
}
