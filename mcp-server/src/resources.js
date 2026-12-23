/**
 * Client-side mirror of the API's read-only resource registry.
 *
 * This duplicates NAMES and SCOPES from `src/lib/server/resources.ts`, and
 * nothing else. The column allow-lists, the SQL and the pagination logic stay on
 * the server where they are enforced; a client cannot be trusted with any of
 * that and does not need it.
 *
 * The duplication is deliberate but it is still duplication, so
 * `test/registry-parity.test.js` parses the TypeScript registry and fails if the
 * two ever disagree. A tool that offers a resource the API does not serve, or
 * omits one it does, is a defect this catches at test time rather than in
 * someone's agent transcript.
 */

/** Resources the Operator API exposes for reading, keyed by API path segment. */
export const READ_RESOURCES = Object.freeze({
	products: Object.freeze({
		scope: 'products:read',
		singular: 'product',
		idLabel: 'numeric id',
		summary: 'Coffee, drinks and merchandise in the catalogue, with prices in cents.'
	}),
	orders: Object.freeze({
		scope: 'orders:read',
		singular: 'order',
		idLabel: 'numeric id',
		summary: 'Customer orders, including shipping details, status and stage.'
	}),
	subscriptions: Object.freeze({
		scope: 'subs:read',
		singular: 'subscription',
		idLabel: 'numeric id',
		summary:
			'Recurring coffee subscriptions. These are REAL customers with REAL cards on file. ' +
			'Reading is safe; nothing in this server can alter them.'
	}),
	reservations: Object.freeze({
		scope: 'reservations:read',
		singular: 'reservation',
		idLabel: 'numeric id',
		summary: 'Drink reservations against a pickup time slot.'
	}),
	slots: Object.freeze({
		scope: 'slots:read',
		singular: 'slot',
		idLabel: 'numeric id',
		summary: 'Pickup time slots and their capacity.'
	}),
	drops: Object.freeze({
		scope: 'drops:read',
		singular: 'drop',
		idLabel: 'numeric id',
		summary: 'Scheduled product drops, with open, close and pickup windows.'
	}),
	settings: Object.freeze({
		scope: 'settings:read',
		singular: 'setting',
		idLabel: 'setting key',
		summary:
			'Site settings as key/value pairs. The API returns an ALLOW-LIST of keys, so a ' +
			'credential stored here is never served and will simply be absent.'
	})
});

/** The largest page the API will return, whatever a caller asks for. */
export const MAX_PAGE_LIMIT = 100;

/** Resource names, in a stable order. */
export function resourceNames() {
	return Object.keys(READ_RESOURCES);
}
