import { describe, it, expect } from 'vitest';
import { toZodShape, renderResult, renderError, createMcpServer } from '../src/server.js';
import { ApiError, TransportError } from '../src/client.js';
import { buildTools } from '../src/tools.js';

describe('toZodShape', () => {
	it('makes optional params optional and required params required', () => {
		const shape = toZodShape({
			limit: { type: 'integer', optional: true, min: 1, max: 100 },
			id: { type: 'string', optional: false }
		});
		expect(shape.limit.safeParse(undefined).success).toBe(true);
		expect(shape.id.safeParse(undefined).success).toBe(false);
	});

	it('enforces the integer bounds it was given', () => {
		const { limit } = toZodShape({ limit: { type: 'integer', optional: false, min: 1, max: 100 } });
		expect(limit.safeParse(0).success).toBe(false);
		expect(limit.safeParse(101).success).toBe(false);
		expect(limit.safeParse(1.5).success).toBe(false);
		expect(limit.safeParse(50).success).toBe(true);
	});

	it('rejects an empty string id', () => {
		const { id } = toZodShape({ id: { type: 'string', optional: false } });
		expect(id.safeParse('').success).toBe(false);
		expect(id.safeParse('12').success).toBe(true);
	});

	it('refuses an unsupported type rather than silently accepting anything', () => {
		expect(() => toZodShape({ x: { type: 'boolean', optional: true } })).toThrow(
			/Unsupported parameter type/
		);
	});
});

describe('renderError', () => {
	it('surfaces the API code so an agent can tell permission from outage', () => {
		const rendered = renderError(
			new ApiError(403, 'insufficient_scope', 'Missing scope.', 'req_1')
		);
		expect(rendered.isError).toBe(true);
		const payload = JSON.parse(rendered.content[0].text);
		expect(payload.error).toBe('insufficient_scope');
		expect(payload.status).toBe(403);
		expect(payload.request_id).toBe('req_1');
	});

	it('includes retry_after_secs only when there is one', () => {
		const withRetry = JSON.parse(
			renderError(new ApiError(429, 'rate_limited', 'Slow.', 'r', 30)).content[0].text
		);
		expect(withRetry.retry_after_secs).toBe(30);
		const without = JSON.parse(
			renderError(new ApiError(403, 'insufficient_scope', 'No.', 'r')).content[0].text
		);
		expect(without).not.toHaveProperty('retry_after_secs');
	});

	it('distinguishes an unreachable API from an API that refused', () => {
		const payload = JSON.parse(
			renderError(new TransportError('Could not reach https://x: timed out')).content[0].text
		);
		expect(payload.error).toBe('unreachable');
	});

	it('does not leak internals for an unexpected error', () => {
		const err = new Error('secret-bearing stack detail');
		const payload = JSON.parse(renderError(err).content[0].text);
		expect(payload.error).toBe('internal_error');
		expect(renderError(err).content[0].text).not.toContain('secret-bearing');
	});
});

describe('renderResult', () => {
	it('serialises the payload as readable JSON', () => {
		const rendered = renderResult({ items: [{ id: 1 }] });
		expect(rendered.isError).toBeUndefined();
		expect(JSON.parse(rendered.content[0].text)).toEqual({ items: [{ id: 1 }] });
	});
});

describe('createMcpServer', () => {
	it('constructs with every tool registered', () => {
		const tools = buildTools({ get: async () => ({}) });
		expect(() => createMcpServer(tools)).not.toThrow();
	});

	it('rejects a duplicate tool name instead of silently overwriting one', () => {
		const tools = buildTools({ get: async () => ({}) });
		expect(() => createMcpServer([...tools, tools[0]])).toThrow();
	});
});
