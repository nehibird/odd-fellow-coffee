/**
 * Tool definitions, generated from the resource registry.
 *
 * Deliberately free of any dependency on the MCP SDK: these are plain objects
 * with plain handlers, so the whole tool surface can be tested against a stub
 * client without a transport, a protocol handshake or a running server.
 * `server.js` is the only file that knows MCP exists, and it is thin on purpose.
 *
 * THE DESCRIPTIONS ARE PART OF THE SAFETY MODEL. An agent reads them and nothing
 * else. Where a fact would change what a careful operator does — that
 * subscriptions are real people with real cards, that prices are in cents, that
 * settings are allow-listed — it belongs in the description, not only in API.md
 * that no agent will open.
 */
import { READ_RESOURCES, MAX_PAGE_LIMIT } from './resources.js';

/** Every tool here is a read. Stated once, asserted in the tests. */
export const READ_ONLY = true;

const LIMIT_PARAM = Object.freeze({
	type: 'integer',
	optional: true,
	min: 1,
	max: MAX_PAGE_LIMIT,
	description: `How many records to return (1-${MAX_PAGE_LIMIT}, default 25). The API clamps anything larger.`
});

const AFTER_PARAM = Object.freeze({
	type: 'string',
	optional: true,
	description:
		'Pagination cursor. Pass the `next_cursor` from the previous page to continue. ' +
		'Omit for the first page. When `next_cursor` is null there are no more records.'
});

/**
 * Build the tool list for a client.
 *
 * @param {{ get: (path: string, query?: Record<string, unknown>) => Promise<unknown> }} client
 */
export function buildTools(client) {
	const tools = [
		{
			name: 'whoami',
			title: 'Check which key is in use and what it can do',
			scope: null,
			description:
				'Return the identity and permissions of the API key this server is using: its id, ' +
				'name, scopes, parent key and expiry. Requires a valid key but no scope, so it is ' +
				'the right first call to confirm the connection works. If this fails, every other ' +
				'tool will fail the same way and for the same reason.',
			params: {},
			handler: () => client.get('/whoami')
		}
	];

	for (const [resource, def] of Object.entries(READ_RESOURCES)) {
		tools.push({
			name: `list_${resource}`,
			title: `List ${resource}`,
			scope: def.scope,
			description:
				`${def.summary}\n\n` +
				`Returns a page of records plus \`next_cursor\`. Requires the \`${def.scope}\` scope. ` +
				'Read-only: this cannot change anything.',
			params: { limit: LIMIT_PARAM, after: AFTER_PARAM },
			handler: (args = {}) => client.get(`/${resource}`, { limit: args.limit, after: args.after })
		});

		tools.push({
			name: `get_${def.singular}`,
			title: `Get one ${def.singular}`,
			scope: def.scope,
			description:
				`Fetch a single ${def.singular} by its ${def.idLabel}. ` +
				`Requires the \`${def.scope}\` scope. Returns 404 not_found if no such record ` +
				'exists. Read-only: this cannot change anything.',
			params: {
				id: {
					type: 'string',
					optional: false,
					description: `The ${def.idLabel} of the ${def.singular} to fetch.`
				}
			},
			handler: (args) => client.get(`/${resource}/${encodeURIComponent(String(args.id))}`)
		});
	}

	return tools;
}

/**
 * Narrow a tool list to what a key's scopes actually permit.
 *
 * An agent shown a tool it cannot use will call it, read a 403, and frequently
 * conclude the integration is broken rather than that it lacks permission. The
 * API remains the authority — this changes nothing about what is ENFORCED, only
 * what is offered.
 *
 * @param {Array<{ scope: string | null }>} tools
 * @param {readonly string[]} scopes
 */
export function filterToolsByScope(tools, scopes) {
	const held = new Set(scopes);
	return tools.filter((tool) => tool.scope === null || held.has(tool.scope));
}
