/**
 * MCP adapter.
 *
 * The ONLY file that knows the MCP SDK exists. Everything it registers comes
 * from `tools.js`, which is protocol-agnostic and tested without a transport, so
 * an SDK upgrade can break this file and nothing else.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ApiError, TransportError } from './client.js';

/**
 * Translate a tool's plain parameter metadata into the zod raw shape the SDK
 * wants. Kept to one place and one switch, rather than hand-writing zod beside
 * every one of the fifteen tools.
 */
export function toZodShape(params) {
	const shape = {};
	for (const [name, spec] of Object.entries(params)) {
		let field;
		if (spec.type === 'integer') {
			field = z.number().int();
			if (spec.min !== undefined) field = field.min(spec.min);
			if (spec.max !== undefined) field = field.max(spec.max);
		} else if (spec.type === 'string') {
			field = z.string().min(1);
		} else {
			throw new Error(`Unsupported parameter type: ${spec.type}`);
		}
		if (spec.description) field = field.describe(spec.description);
		shape[name] = spec.optional ? field.optional() : field;
	}
	return shape;
}

/**
 * Render a handler outcome as MCP content.
 *
 * Failures come back as `isError` content rather than thrown exceptions, so the
 * agent reads the API's own code and hint and can act on it. A thrown error
 * reaches the model as an opaque transport failure, which is how
 * "insufficient_scope" gets reported to a human as "the API is down".
 */
export function renderResult(data) {
	return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

export function renderError(err) {
	if (err instanceof ApiError) {
		const payload = {
			error: err.code,
			status: err.status,
			message: err.message,
			request_id: err.requestId
		};
		if (err.retryAfterSecs) payload.retry_after_secs = err.retryAfterSecs;
		return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: true };
	}
	if (err instanceof TransportError) {
		return {
			content: [
				{
					type: 'text',
					text: JSON.stringify({ error: 'unreachable', message: err.message }, null, 2)
				}
			],
			isError: true
		};
	}
	// Anything else is a bug in this server. Say so plainly and do not leak the
	// stack, which on this path could include request internals.
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify(
					{ error: 'internal_error', message: 'The MCP server failed to handle this call.' },
					null,
					2
				)
			}
		],
		isError: true
	};
}

/**
 * @param {Array<object>} tools from `buildTools` / `filterToolsByScope`
 */
export function createMcpServer(tools) {
	const server = new McpServer(
		{ name: 'odd-fellow-coffee', version: '1.0.0' },
		{
			instructions:
				'Read-only access to the Odd Fellow Coffee shop: catalogue, orders, subscriptions, ' +
				'reservations, pickup slots, drops and site settings. Money amounts are in CENTS. ' +
				'Subscriptions are real customers with real cards on file. Nothing in this server ' +
				'can create, change, cancel or charge anything — every tool is a read. Start with ' +
				'`whoami` to confirm the connection and see which scopes are available.'
		}
	);

	for (const tool of tools) {
		server.registerTool(
			tool.name,
			{
				title: tool.title,
				description: tool.description,
				inputSchema: toZodShape(tool.params),
				annotations: {
					title: tool.title,
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true
				}
			},
			async (args) => {
				try {
					return renderResult(await tool.handler(args ?? {}));
				} catch (err) {
					return renderError(err);
				}
			}
		);
	}

	return server;
}
