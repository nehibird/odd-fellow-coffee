import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/server.js';
import { buildTools } from '../src/tools.js';
import { ApiError } from '../src/client.js';

/**
 * End-to-end over the real protocol.
 *
 * The unit tests cover the pieces; this covers the thing actually shipped — a
 * client speaking MCP to this server, through the SDK's own serialisation and
 * schema validation. It is the only test that would catch a tool registered with
 * a schema the SDK rejects, or a result shape a client cannot parse.
 */
async function connect(client) {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const server = createMcpServer(buildTools(client));
	const mcpClient = new Client({ name: 'test', version: '1.0.0' });
	await Promise.all([server.connect(serverSide), mcpClient.connect(clientSide)]);
	return { mcpClient, server };
}

describe('over the MCP protocol', () => {
	it('advertises every tool with a usable schema', async () => {
		const { mcpClient } = await connect({ get: async () => ({}) });
		const { tools } = await mcpClient.listTools();
		expect(tools).toHaveLength(15);

		const list = tools.find((t) => t.name === 'list_products');
		expect(list.inputSchema.properties).toHaveProperty('limit');
		expect(list.inputSchema.properties).toHaveProperty('after');
		expect(list.inputSchema.required ?? []).not.toContain('limit');

		const get = tools.find((t) => t.name === 'get_product');
		expect(get.inputSchema.required).toContain('id');
	});

	it('marks every tool read-only, which is how a client decides to auto-approve', async () => {
		const { mcpClient } = await connect({ get: async () => ({}) });
		const { tools } = await mcpClient.listTools();
		for (const tool of tools) {
			expect(tool.annotations.readOnlyHint, `${tool.name}`).toBe(true);
			expect(tool.annotations.destructiveHint, `${tool.name}`).toBe(false);
		}
	});

	it('returns data for a successful call', async () => {
		const { mcpClient } = await connect({
			get: async () => ({ resource: 'products', items: [{ id: 12, name: 'House Blend' }] })
		});
		const result = await mcpClient.callTool({ name: 'list_products', arguments: { limit: 1 } });
		expect(result.isError).toBeFalsy();
		expect(JSON.parse(result.content[0].text).items[0].name).toBe('House Blend');
	});

	it('reports an API refusal as tool error content, not a protocol failure', async () => {
		const { mcpClient } = await connect({
			get: async () => {
				throw new ApiError(403, 'insufficient_scope', 'Missing scope.', 'req_9');
			}
		});
		const result = await mcpClient.callTool({ name: 'list_orders', arguments: {} });
		expect(result.isError).toBe(true);
		expect(JSON.parse(result.content[0].text).error).toBe('insufficient_scope');
	});

	it('rejects an out-of-range argument before it reaches the API', async () => {
		let reached = false;
		const { mcpClient } = await connect({
			get: async () => {
				reached = true;
				return {};
			}
		});
		const result = await mcpClient.callTool({
			name: 'list_products',
			arguments: { limit: 9999 }
		});
		expect(result.isError).toBe(true);
		expect(reached).toBe(false);
	});

	it('does not expose a tool that is not registered', async () => {
		const { mcpClient } = await connect({ get: async () => ({}) });
		const result = await mcpClient.callTool({ name: 'create_product', arguments: {} });
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain('not found');
	});
});
