import { describe, it, expect } from 'vitest';
import { buildTools, filterToolsByScope, READ_ONLY } from '../src/tools.js';
import { READ_RESOURCES, MAX_PAGE_LIMIT, resourceNames } from '../src/resources.js';

function recordingClient() {
	const calls = [];
	return {
		calls,
		get: async (path, query) => {
			calls.push({ path, query });
			return { called: path };
		}
	};
}

describe('buildTools', () => {
	it('offers whoami plus a list and a get for every resource', () => {
		const names = buildTools(recordingClient()).map((t) => t.name);
		expect(names).toContain('whoami');
		expect(names).toHaveLength(1 + resourceNames().length * 2);
		for (const [resource, def] of Object.entries(READ_RESOURCES)) {
			expect(names).toContain(`list_${resource}`);
			expect(names).toContain(`get_${def.singular}`);
		}
	});

	it('names every tool uniquely', () => {
		const names = buildTools(recordingClient()).map((t) => t.name);
		expect(new Set(names).size).toBe(names.length);
	});

	it('is read-only: no tool reaches a non-GET path', async () => {
		expect(READ_ONLY).toBe(true);
		const client = recordingClient();
		for (const tool of buildTools(client)) {
			await tool.handler({ id: '1', limit: 1 });
		}
		// The client only exposes `get`, so a write would have thrown. Assert the
		// paths too, so a future tool pointing at /charges or /keys is caught here.
		for (const { path } of client.calls) {
			expect(path).not.toMatch(/charges|keys/);
		}
	});

	it('states the required scope in each resource tool description', () => {
		for (const tool of buildTools(recordingClient())) {
			if (tool.scope === null) continue;
			expect(tool.description, `${tool.name} omits its scope`).toContain(tool.scope);
		}
	});

	it('warns in the subscriptions description that these are real customers', () => {
		const tool = buildTools(recordingClient()).find((t) => t.name === 'list_subscriptions');
		expect(tool.description).toMatch(/REAL customers with REAL cards/);
	});

	it('passes limit and cursor through to the API', async () => {
		const client = recordingClient();
		const tool = buildTools(client).find((t) => t.name === 'list_orders');
		await tool.handler({ limit: 10, after: '42' });
		expect(client.calls[0]).toEqual({ path: '/orders', query: { limit: 10, after: '42' } });
	});

	it('caps the advertised limit at what the API will actually serve', () => {
		const tool = buildTools(recordingClient()).find((t) => t.name === 'list_products');
		expect(tool.params.limit.max).toBe(MAX_PAGE_LIMIT);
	});

	it('tolerates being called with no arguments', async () => {
		const client = recordingClient();
		const tool = buildTools(client).find((t) => t.name === 'list_products');
		await tool.handler();
		expect(client.calls[0].path).toBe('/products');
	});

	it('url-encodes an id so a settings key with a slash cannot escape the path', async () => {
		const client = recordingClient();
		const tool = buildTools(client).find((t) => t.name === 'get_setting');
		await tool.handler({ id: 'a/../../etc/passwd' });
		expect(client.calls[0].path).toBe('/settings/a%2F..%2F..%2Fetc%2Fpasswd');
	});

	it('requires an id on every get tool', () => {
		for (const tool of buildTools(recordingClient())) {
			if (!tool.name.startsWith('get_')) continue;
			expect(tool.params.id.optional).toBe(false);
		}
	});
});

describe('filterToolsByScope', () => {
	it('keeps whoami, which needs no scope', () => {
		const kept = filterToolsByScope(buildTools(recordingClient()), []);
		expect(kept.map((t) => t.name)).toEqual(['whoami']);
	});

	it('offers only the tools a key can actually use', () => {
		const kept = filterToolsByScope(buildTools(recordingClient()), [
			'products:read',
			'orders:read'
		]);
		expect(kept.map((t) => t.name).sort()).toEqual(
			['get_order', 'get_product', 'list_orders', 'list_products', 'whoami'].sort()
		);
	});

	it('ignores scopes the key holds that no tool uses', () => {
		const kept = filterToolsByScope(buildTools(recordingClient()), [
			'products:read',
			'charges:offsession',
			'keys:create'
		]);
		expect(kept.map((t) => t.name).sort()).toEqual(
			['get_product', 'list_products', 'whoami'].sort()
		);
	});

	it('offers everything to a key holding every read scope', () => {
		const all = buildTools(recordingClient());
		const everyReadScope = Object.values(READ_RESOURCES).map((d) => d.scope);
		expect(filterToolsByScope(all, everyReadScope)).toHaveLength(all.length);
	});
});
