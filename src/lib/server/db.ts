import Database from 'better-sqlite3';
import { readFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const DB_PATH = process.env.DB_PATH || 'data/odd-fellow.db';

/** Product category for made-to-order drinks (iced coffee, iced lattes). */
export const DRINK_CATEGORY = 'drinks';

/** `time_slots.slot_type` value marking a slot as a drink pickup window. */
export const DRINK_SLOT_TYPE = 'drinks';

/**
 * Drinks are made the night before (cold brew needs a 12-24h steep), so ordering
 * for day D closes at this hour on day D-1. Local time, America/Chicago.
 */
export const DRINKS_DEFAULT_CUTOFF_HOUR = 20;

/**
 * Drinks per day Deborah is willing to make. Deliberately low to start: at roughly
 * 10 drinks per roasted pound this is ~1.2 lb/day, already several times current
 * output. The roaster is the binding constraint, not demand. Admin-adjustable.
 */
export const DRINKS_DEFAULT_DAILY_CAP = 12;

/** `site_settings` keys. Use these instead of typing the string. */
/** $200. The most the API may move in one charge without an owner decision. */
export const MAX_CHARGE_CENTS_DEFAULT = 20000;
/** $500. The most the API may move in any rolling 24 hours. */
export const MAX_24H_CENTS_DEFAULT = 50000;
/**
 * $1,000. The most the API may REFUND in any rolling 24 hours.
 *
 * Deliberately twice the charge ceiling, so a full day's charges can always be
 * refunded in full and then some. A refund returns money and should not be hard
 * to do — but "no limit at all" meant a leaked `charges:refund` key could empty
 * the Stripe balance at 10 refunds a minute, which is not a safe default for a
 * key somebody else holds.
 */
export const MAX_24H_REFUND_CENTS_DEFAULT = 100000;

export const SETTINGS = {
	drinksEnabled: 'drinks_enabled',
	drinksDailyCap: 'drinks_daily_cap',
	drinksCutoffHour: 'drinks_cutoff_hour',
	drinksPickupLocation: 'drinks_pickup_location',
	drinksOrderDays: 'drinks_order_days',
	maxChargeCents: 'max_charge_cents',
	max24hCents: 'max_24h_cents',
	max24hRefundCents: 'max_24h_refund_cents',
	pickupAddress: 'pickup_address',
	ownerNotificationEmail: 'owner_notification_email'
} as const;

let db: Database.Database;

export function getDb(): Database.Database {
	if (!db) {
		const dir = dirname(DB_PATH);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		db = new Database(DB_PATH);
		db.pragma('journal_mode = WAL');
		db.pragma('foreign_keys = ON');
		initSchema();
	}
	return db;
}

/**
 * Apply the schema, migrations and seeds to a connection.
 *
 * Split out from initSchema() so tests can build a real, fully-migrated
 * database on a throwaway connection instead of reaching for the singleton
 * or duplicating the DDL.
 */
export function applySchema(db: Database.Database) {
	const schemaPath = join(dirname(fileURLToPath(import.meta.url)), 'schema.sql');
	if (existsSync(schemaPath)) {
		db.exec(readFileSync(schemaPath, 'utf-8'));
	} else {
		// Inline schema fallback
		db.exec(SCHEMA);
	}

	// Add columns to existing tables (safe to re-run)
	const alterStatements = [
		'ALTER TABLE orders ADD COLUMN stage TEXT DEFAULT NULL',
		'ALTER TABLE orders ADD COLUMN drop_id INTEGER DEFAULT NULL',
		'ALTER TABLE orders ADD COLUMN shipping_name TEXT',
		'ALTER TABLE orders ADD COLUMN shipping_address TEXT',
		'ALTER TABLE orders ADD COLUMN shipping_method TEXT',
		'ALTER TABLE orders ADD COLUMN shipping_cents INTEGER DEFAULT 0',
		// Subscription fulfillment fields
		'ALTER TABLE subscriptions ADD COLUMN variant TEXT',
		'ALTER TABLE subscriptions ADD COLUMN price_cents INTEGER',
		'ALTER TABLE subscriptions ADD COLUMN shipping_name TEXT',
		'ALTER TABLE subscriptions ADD COLUMN shipping_address TEXT',
		'ALTER TABLE subscriptions ADD COLUMN next_delivery_date TEXT',
		'ALTER TABLE subscriptions ADD COLUMN last_fulfilled_at TEXT',
		'ALTER TABLE products ADD COLUMN stock_quantity INTEGER DEFAULT NULL',
		// The least the owner will accept for an item. NULL = unconstrained.
		'ALTER TABLE products ADD COLUMN floor_price_cents INTEGER DEFAULT NULL',
		// Per-variant floors, e.g. {"8oz":1300,"16oz":2500}. The live coffee keeps its
		// real prices INSIDE the variants JSON, so one column cannot express both.
		'ALTER TABLE products ADD COLUMN variant_floors_json TEXT DEFAULT NULL',
		'ALTER TABLE subscriptions ADD COLUMN cancel_reason TEXT',
		// Delivery lifecycle (PR5). `last_skipped_cycle_end` stores the
		// current_period_end that was skipped, which is an exact "already skipped this
		// cycle" test — that column only moves when the cycle rolls over.
		'ALTER TABLE subscriptions ADD COLUMN last_skipped_at TEXT',
		'ALTER TABLE subscriptions ADD COLUMN last_skipped_cycle_end TEXT',
		'ALTER TABLE subscriptions ADD COLUMN canceled_at TEXT',
		'ALTER TABLE orders ADD COLUMN tracking_number TEXT',
		// Event claim lifecycle. Additive so a database created by an earlier build
		// of this same branch still gains the columns.
		"ALTER TABLE processed_stripe_events ADD COLUMN status TEXT NOT NULL DEFAULT 'in_progress'",
		'ALTER TABLE processed_stripe_events ADD COLUMN completed_at TEXT',
		// --- Drink reservations ---
		// time_slots gains a type so the morning pickup slots and the afternoon drink
		// windows can coexist, and a drink capacity that is counted in DRINKS, not in
		// reservation rows (one customer ordering four lattes consumes four).
		"ALTER TABLE time_slots ADD COLUMN slot_type TEXT DEFAULT 'pickup'",
		'ALTER TABLE time_slots ADD COLUMN capacity_drinks INTEGER DEFAULT NULL',
		// reservations gains the payment link + fulfilment lifecycle. Reservations are
		// created as 'pending' and only the Stripe webhook may promote them to
		// 'confirmed' — see api/webhook/stripe.
		'ALTER TABLE reservations ADD COLUMN stripe_session_id TEXT',
		'ALTER TABLE reservations ADD COLUMN drink_count INTEGER DEFAULT 0',
		'ALTER TABLE reservations ADD COLUMN total_cents INTEGER DEFAULT 0',
		'ALTER TABLE reservations ADD COLUMN pickup_location TEXT',
		'ALTER TABLE reservations ADD COLUMN picked_up_at DATETIME',
		'ALTER TABLE reservations ADD COLUMN no_show INTEGER DEFAULT 0',
		// Used by the pickup-day reminder job to guarantee at-most-once sending.
		'ALTER TABLE reservations ADD COLUMN reminder_sent_at DATETIME'
	];
	for (const stmt of alterStatements) {
		try {
			db.exec(stmt);
		} catch {
			/* column already exists */
		}
	}

	// Indexes for the reservation lookups that run on every slot-availability call
	// and on every Stripe webhook delivery.
	db.exec(INDEXES);

	// Seed if products table empty
	const count = db.prepare('SELECT COUNT(*) as c FROM products').get() as { c: number };
	if (count.c === 0) {
		const seedPath = join(dirname(fileURLToPath(import.meta.url)), 'seed.sql');
		if (existsSync(seedPath)) {
			db.exec(readFileSync(seedPath, 'utf-8'));
		} else {
			db.exec(SEED);
		}
	}

	// Seed default site settings (INSERT OR IGNORE = safe to re-run)
	db.exec(SETTINGS_SEED);

	// Seed the drink products. The SEED block above only fires on a brand new
	// database, so this has to stand on its own and be re-runnable. Drinks ship
	// INACTIVE — nothing is purchasable until the reservation flow exists and
	// `drinks_enabled` is turned on.
	db.exec(DRINKS_SEED);

	// Price floors. Additive: sets a floor only where none has been set.
	backfillPriceFloors(db);

	// Update bakery product descriptions with ordering info
	db.prepare(
		`UPDATE products SET description = ? WHERE name = 'Sourdough Loaf' AND description = 'Fresh-baked artisan sourdough'`
	).run(
		'Fresh-baked artisan sourdough, made to order. Local delivery (Mon & Fri, 5:30 PM) or pickup (Mon & Fri, 4:00 PM). Tonkawa area only. Order at least 2 days in advance.'
	);
	db.prepare(
		`UPDATE products SET description = ? WHERE name = 'Banana Bread' AND description = 'Homemade, moist and delicious'`
	).run(
		'Homemade, moist and delicious. Local delivery (Mon & Fri, 5:30 PM) or pickup (Mon & Fri, 4:00 PM). Tonkawa area only. Order at least 2 days in advance.'
	);
	db.prepare(
		`UPDATE products SET description = ? WHERE name = 'Cinnamon Roll' AND description = 'Warm with cream cheese icing'`
	).run(
		'Warm with cream cheese icing. Local delivery (Mon & Fri, 5:30 PM) or pickup (Mon & Fri, 4:00 PM). Tonkawa area only. Order at least 2 days in advance.'
	);
	db.prepare(
		`UPDATE products SET description = ? WHERE name = 'Blueberry Muffin' AND description = 'Loaded with fresh blueberries'`
	).run(
		'Loaded with fresh blueberries. Local delivery (Mon & Fri, 5:30 PM) or pickup (Mon & Fri, 4:00 PM). Tonkawa area only. Order at least 2 days in advance.'
	);
}

/**
 * Deborah's stated price floors, keyed by the product name as it exists in
 * production. Source: OWNER-BUSINESS-CONTEXT-2026-02-04.md — "Listed prices are
 * my floor — minimum I need to NET". A product not listed here has no floor.
 */
export const PRICE_FLOORS_BY_NAME: Readonly<Record<string, number>> = Object.freeze({
	'Coffee - 8oz Bag': 1300,
	'Coffee - 16oz Bag': 2500,
	'Original Sourdough Loaf': 1000,
	'Triple Chocolate Sourdough Loaf': 1500
});

/**
 * Backfill the floors, idempotently and additively.
 *
 * `floor_price_cents IS NULL` in the WHERE clause is load-bearing: once an
 * operator sets a floor through the API it is theirs, and a redeploy must not
 * reset it. Nothing is deleted and no price is touched.
 */
/**
 * Per-variant floors for the products whose real prices live in `variants`.
 *
 * `Coffee` (the only ACTIVE coffee in production) prices 8oz and 16oz inside
 * that JSON, so the single `floor_price_cents` column cannot hold both $13 and
 * $25. Without this the floor guard constrained only `price_cents` — the 8oz
 * price — and a 16oz could be dropped to anything.
 */
export const VARIANT_FLOORS_BY_NAME: Readonly<Record<string, Record<string, number>>> =
	Object.freeze({
		Coffee: Object.freeze({ '8oz': 1300, '16oz': 2500 }),
		'Coffee - 8oz Bag': Object.freeze({ '8oz': 1300 }),
		'Coffee - 16oz Bag': Object.freeze({ '16oz': 2500 })
	});

export function backfillPriceFloors(db: Database.Database): void {
	const stmt = db.prepare(
		'UPDATE products SET floor_price_cents = ? WHERE name = ? AND floor_price_cents IS NULL'
	);
	const variantStmt = db.prepare(
		'UPDATE products SET variant_floors_json = ? WHERE name = ? AND variant_floors_json IS NULL'
	);
	const apply = db.transaction(() => {
		for (const [name, floor] of Object.entries(PRICE_FLOORS_BY_NAME)) stmt.run(floor, name);
		for (const [name, floors] of Object.entries(VARIANT_FLOORS_BY_NAME)) {
			variantStmt.run(JSON.stringify(floors), name);
		}
	});
	apply();
}

function initSchema() {
	applySchema(db);
}

/** Read a setting on an explicit connection. Testable; no singleton. */
export function getSettingOn(db: Database.Database, key: string): string | null {
	const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get(key) as
		| { value: string }
		| undefined;
	return row?.value ?? null;
}

/** Write a setting on an explicit connection. Testable; no singleton. */
export function setSettingOn(db: Database.Database, key: string, value: string): void {
	db.prepare('INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)').run(key, value);
}

/**
 * Read a setting as an integer, falling back when it is missing or not a
 * sane non-negative integer. Operators edit these by hand, so a typo must
 * not become a negative capacity or a NaN cutoff.
 */
export function getIntSettingOn(db: Database.Database, key: string, fallback: number): number {
	const raw = getSettingOn(db, key);
	if (raw === null || raw.trim() === '') return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) return fallback;
	return n;
}

export function getSetting(key: string): string | null {
	return getSettingOn(getDb(), key);
}

export function setSetting(key: string, value: string): void {
	setSettingOn(getDb(), key, value);
}

export function getAllSettings(): Record<string, string> {
	const db = getDb();
	const rows = db.prepare('SELECT key, value FROM site_settings').all() as {
		key: string;
		value: string;
	}[];
	const result: Record<string, string> = {};
	for (const row of rows) result[row.key] = row.value;
	return result;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT,
  price_cents INTEGER NOT NULL,
  variants TEXT,
  subscribable INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1,
  image TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stripe_session_id TEXT,
  customer_email TEXT,
  customer_name TEXT,
  items TEXT NOT NULL,
  total_cents INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER REFERENCES orders(id),
  reservation_date TEXT NOT NULL,
  time_slot TEXT NOT NULL,
  items TEXT,
  customer_name TEXT,
  customer_email TEXT,
  status TEXT DEFAULT 'confirmed',
  stripe_session_id TEXT,
  drink_count INTEGER DEFAULT 0,
  total_cents INTEGER DEFAULT 0,
  pickup_location TEXT,
  picked_up_at DATETIME,
  no_show INTEGER DEFAULT 0,
  reminder_sent_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS time_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day_of_week INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  capacity INTEGER DEFAULT 5,
  active INTEGER DEFAULT 1,
  slot_type TEXT DEFAULT 'pickup',
  capacity_drinks INTEGER DEFAULT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stripe_subscription_id TEXT,
  customer_email TEXT,
  product_id INTEGER,
  frequency TEXT,
  status TEXT,
  stripe_price_id TEXT,
  current_period_end TEXT,
  cancel_at_period_end INTEGER DEFAULT 0,
  variant TEXT,
  price_cents INTEGER,
  shipping_name TEXT,
  shipping_address TEXT,
  next_delivery_date TEXT,
  last_fulfilled_at TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS drops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  drop_date TEXT NOT NULL,
  opens_at TEXT NOT NULL,
  closes_at TEXT,
  pickup_start TEXT,
  pickup_end TEXT,
  status TEXT DEFAULT 'scheduled',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS drop_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drop_id INTEGER NOT NULL REFERENCES drops(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  quantity_available INTEGER NOT NULL,
  quantity_sold INTEGER DEFAULT 0,
  price_cents_override INTEGER
);
CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Stripe redelivers an event on any non-2xx and after its own retries. Several
-- webhook handlers are not naturally idempotent (advancing a delivery date twice
-- for one payment is a real outcome), so every delivery is claimed by id first.
CREATE TABLE IF NOT EXISTS processed_stripe_events (
  event_id TEXT PRIMARY KEY,
  ts DATETIME DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL DEFAULT 'in_progress',
  completed_at TEXT
);
-- ============================ Operator API ============================
-- Programmatic access for the roaster. Keys live in the DATABASE, not in env, so
-- one can be issued or revoked without a container rebuild ($env/static/private
-- inlines at build time, which is why the shared admin password cannot be rotated
-- without one).
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Lookup index. UNIQUE already builds a B-tree on this column, so there is no
  -- separate CREATE INDEX for it.
  prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  owner_user_id INTEGER,
  -- Delegation. A child's scopes are a strict subset of its parent's and its
  -- expiry is clamped to the parent's, both enforced at mint time; revoking a
  -- parent cascades to every descendant via this column.
  parent_key_id INTEGER REFERENCES api_keys(id),
  scopes TEXT NOT NULL,
  -- CHECK so a status the code does not know about cannot be written at all.
  -- verifyKey also fails closed on one, but that invariant should not live only
  -- in application code.
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_used_at TEXT,
  expires_at TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT,
  -- Never set without parent_key_id: the revoke cascade walks parent_key_id, so a
  -- key recorded against a creator it is not parented to would survive that
  -- creator's revocation. mintKey refuses that combination.
  created_by_key_id INTEGER REFERENCES api_keys(id)
);
-- Every mutation made through the API. Required, not optional: once more than one
-- actor can change prices and move money, "who did this" has to be answerable.
CREATE TABLE IF NOT EXISTS api_key_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id INTEGER REFERENCES api_keys(id),
  ts DATETIME DEFAULT CURRENT_TIMESTAMP,
  method TEXT,
  path TEXT,
  scope_used TEXT,
  target_table TEXT,
  target_id TEXT,
  request_id TEXT,
  status_code INTEGER,
  before_json TEXT,
  after_json TEXT
);
-- Replay protection for money endpoints. A retried charge must return the ORIGINAL
-- response, not charge a second time.
--
-- The primary key is (api_key_id, key), NOT key alone. An Idempotency-Key is chosen
-- by the caller, so two delegates both sending "order-1" would otherwise collide:
-- one would be handed back the other's stored response_json — a cross-tenant
-- disclosure of an order or charge body — or have a legitimate first request
-- rejected as a replay. Scoped from the start because changing a SQLite primary key
-- once the table has rows means rebuilding it.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  api_key_id INTEGER NOT NULL REFERENCES api_keys(id),
  key TEXT NOT NULL,
  endpoint TEXT,
  request_hash TEXT,
  response_json TEXT,
  status_code INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (api_key_id, key)
);

-- Every movement of money the operator API has caused. This is NOT an echo of
-- Stripe: it is the denominator of the rolling 24-hour ceiling, and a ceiling
-- that asked Stripe for its own limit would stop working the moment Stripe was
-- unreachable — the exact moment a compromised key would be hammering it.
-- The kind column separates charges from refunds, because a refund moves money
-- the other way and must not buy back room under the charge ceiling.
CREATE TABLE IF NOT EXISTS api_charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  api_key_id INTEGER REFERENCES api_keys(id),
  kind TEXT NOT NULL CHECK (kind IN ('invoice', 'offsession', 'refund')),
  -- 'pending' from the moment the amount is RESERVED, before the provider is
  -- called; then the provider's own status, or 'failed' if it refused. A
  -- reservation is what makes the ceiling atomic, so it must be inserted in the
  -- same transaction that reads the ceiling.
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  stripe_id TEXT,
  stripe_status TEXT,
  customer_ref TEXT,
  description TEXT,
  request_id TEXT,
  idempotency_key TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);`;

const SEED = `
INSERT INTO products (name, category, description, price_cents, variants, subscribable, image) VALUES
('House Blend', 'coffee', 'Our signature smooth daily roast', 1400, '{"sizes":["8oz","16oz"],"grinds":["whole","medium","fine","espresso"]}', 1, 'coffee-bag.svg'),
('Dark Roast', 'coffee', 'Bold and rich, full body', 1500, '{"sizes":["8oz","16oz"],"grinds":["whole","medium","fine","espresso"]}', 1, 'coffee-bag.svg'),
('Decaf Blend', 'coffee', 'All the flavor, none of the buzz', 1400, '{"sizes":["8oz","16oz"],"grinds":["whole","medium","fine","espresso"]}', 1, 'coffee-bag.svg');
INSERT INTO products (name, category, description, price_cents, image) VALUES
('Sourdough Loaf', 'bakery', 'Fresh-baked artisan sourdough', 800, 'bread.svg'),
('Cinnamon Roll', 'bakery', 'Warm with cream cheese icing', 450, 'pastry.svg'),
('Banana Bread', 'bakery', 'Homemade, moist and delicious', 700, 'bread.svg'),
('Blueberry Muffin', 'bakery', 'Loaded with fresh blueberries', 400, 'pastry.svg');
INSERT INTO products (name, category, description, price_cents, image) VALUES
('Biscuits & Gravy', 'hotplate', 'Classic Southern comfort breakfast', 900, 'hotplate.svg'),
('Breakfast Burrito', 'hotplate', 'Eggs, cheese, sausage, peppers', 850, 'hotplate.svg'),
('Quiche of the Day', 'hotplate', 'Ask about today''s variety', 750, 'hotplate.svg');
INSERT INTO time_slots (day_of_week, start_time, end_time, capacity) VALUES
(1,'07:00','08:00',5),(1,'08:00','09:00',5),(1,'09:00','10:00',5),(1,'10:00','11:00',5),
(2,'07:00','08:00',5),(2,'08:00','09:00',5),(2,'09:00','10:00',5),(2,'10:00','11:00',5),
(3,'07:00','08:00',5),(3,'08:00','09:00',5),(3,'09:00','10:00',5),(3,'10:00','11:00',5),
(4,'07:00','08:00',5),(4,'08:00','09:00',5),(4,'09:00','10:00',5),(4,'10:00','11:00',5),
(5,'07:00','08:00',5),(5,'08:00','09:00',5),(5,'09:00','10:00',5),(5,'10:00','11:00',5),
(6,'07:00','08:00',5),(6,'08:00','09:00',5),(6,'09:00','10:00',5),(6,'10:00','11:00',5);`;

const SETTINGS_SEED = `
INSERT OR IGNORE INTO site_settings (key, value) VALUES
('owner_notification_email', 'deborahmeansreese@gmail.com'),
('pickup_address', '123 Main St, Tonkawa, OK 74653'),
('pickup_times', 'Monday 4:00 PM, Friday 4:00 PM'),
('delivery_times', 'Monday 5:30 PM, Friday 5:30 PM'),
('bread_lead_days', '2'),
('bread_delivery_days', 'monday,friday'),
('${SETTINGS.drinksEnabled}', '0'),
('${SETTINGS.drinksDailyCap}', '${DRINKS_DEFAULT_DAILY_CAP}'),
('${SETTINGS.drinksCutoffHour}', '${DRINKS_DEFAULT_CUTOFF_HOUR}'),
('${SETTINGS.drinksPickupLocation}', ''),
('${SETTINGS.drinksOrderDays}', 'monday,tuesday,wednesday,thursday,friday'),
-- Spending ceilings for the operator API, in cents. OWNER-ONLY: readable through
-- the API, never writable through it, because a key that can raise its own
-- ceiling is not limited by one. INSERT OR IGNORE, so an operator who has
-- already tuned these keeps their values across a redeploy.
('${SETTINGS.maxChargeCents}', '${MAX_CHARGE_CENTS_DEFAULT}'),
('${SETTINGS.max24hCents}', '${MAX_24H_CENTS_DEFAULT}'),
('${SETTINGS.max24hRefundCents}', '${MAX_24H_REFUND_CENTS_DEFAULT}');`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_res_date_slot ON reservations(reservation_date, time_slot);
CREATE INDEX IF NOT EXISTS idx_res_session ON reservations(stripe_session_id);
CREATE INDEX IF NOT EXISTS idx_slots_type_day ON time_slots(slot_type, day_of_week, active);
CREATE INDEX IF NOT EXISTS idx_api_keys_parent ON api_keys(parent_key_id);
CREATE INDEX IF NOT EXISTS idx_api_key_audit_key_ts ON api_key_audit(key_id, ts);
CREATE INDEX IF NOT EXISTS idx_api_key_audit_ts ON api_key_audit(ts);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_keys(created_at);
-- The 24h ceiling sums by time across all keys, so the index is on created_at.
CREATE INDEX IF NOT EXISTS idx_api_charges_created ON api_charges(created_at);
CREATE INDEX IF NOT EXISTS idx_api_charges_key ON api_charges(api_key_id, created_at);`;

/**
 * Idempotent drink seed. The SEED block only fires on an empty products table, and
 * production already has products, so this stands alone and must be re-runnable.
 * Both drinks are seeded INACTIVE: nothing can be ordered until the reservation
 * flow is in place and `drinks_enabled` is switched on.
 */
const DRINKS_SEED = `
INSERT INTO products (name, category, description, price_cents, active, image)
SELECT 'Iced Coffee', '${DRINK_CATEGORY}', 'Cold brew over ice, made from beans we roasted this week. Reserve ahead for pickup.', 500, 0, 'coffee-bag.svg'
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'Iced Coffee' AND category = '${DRINK_CATEGORY}');
INSERT INTO products (name, category, description, price_cents, active, image)
SELECT 'Iced Latte', '${DRINK_CATEGORY}', 'Espresso and cold milk over ice. Reserve ahead for pickup.', 600, 0, 'coffee-bag.svg'
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'Iced Latte' AND category = '${DRINK_CATEGORY}');`;
