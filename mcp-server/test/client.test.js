import { describe, it, expect } from 'vitest';
import { createClient, ApiError, TransportError } from '../src/client.js';

const CONFIG = {
	key: `ofc_live_${'a'.repeat(12)}_${'b'.repeat(64)}`,
	baseUrl: 'https://example.com'
};

/** A fetch stub that records what it was called with. */
function stubFetch(response) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url: String(url), init });
		if (typeof response === 'function') return response(url, init);
		return response;
	};
	return { fn, calls };
}

function jsonResponse(status, body, headers = {}) {
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: new Headers({ 'content-type': 'application/json', ...headers }),
		json: async () => body
	};
}

describe('createClient.get', () => {
	it('sends the Bearer scheme, which is what the API requires', async () => {
		const { fn, calls } = stubFetch(jsonResponse(200, { ok: true, data: { id: 1 }, error: null }));
		await createClient(CONFIG, { fetch: fn }).get('/whoami');
		expect(calls[0].init.headers.authorization).toBe(`Bearer ${CONFIG.key}`);
	});

	it('builds the /api/v1 path and omits empty query params', async () => {
		const { fn, calls } = stubFetch(jsonResponse(200, { ok: true, data: {}, error: null }));
		await createClient(CONFIG, { fetch: fn }).get('/products', {
			limit: 5,
			after: undefined,
			extra: null,
			blank: ''
		});
		expect(calls[0].url).toBe('https://example.com/api/v1/products?limit=5');
	});

	it('returns the data member, not the envelope', async () => {
		const { fn } = stubFetch(jsonResponse(200, { ok: true, data: { items: [1, 2] }, error: null }));
		await expect(createClient(CONFIG, { fetch: fn }).get('/products')).resolves.toEqual({
			items: [1, 2]
		});
	});

	it('maps an error envelope to ApiError with its code intact', async () => {
		const { fn } = stubFetch(
			jsonResponse(403, {
				ok: false,
				data: null,
				error: { code: 'insufficient_scope', message: 'Missing scope.' }
			})
		);
		const err = await createClient(CONFIG, { fetch: fn })
			.get('/products')
			.catch((e) => e);
		expect(err).toBeInstanceOf(ApiError);
		expect(err.code).toBe('insufficient_scope');
		expect(err.status).toBe(403);
	});

	it('appends the hint that distinguishes missing_credentials from a bad key', async () => {
		const { fn } = stubFetch(
			jsonResponse(401, {
				ok: false,
				data: null,
				error: { code: 'missing_credentials', message: 'No credentials.' }
			})
		);
		const err = await createClient(CONFIG, { fetch: fn })
			.get('/whoami')
			.catch((e) => e);
		expect(err.message).toContain('A wrong key returns invalid_key instead');
	});

	it('treats ok:false as a failure even on a 200', async () => {
		const { fn } = stubFetch(
			jsonResponse(200, { ok: false, data: null, error: { code: 'conflict', message: 'No.' } })
		);
		const err = await createClient(CONFIG, { fetch: fn })
			.get('/products')
			.catch((e) => e);
		expect(err).toBeInstanceOf(ApiError);
		expect(err.code).toBe('conflict');
	});

	it('carries retry-after and the request id through', async () => {
		const { fn } = stubFetch(
			jsonResponse(
				429,
				{ ok: false, data: null, error: { code: 'rate_limited', message: 'Slow down.' } },
				{ 'retry-after': '30', 'x-request-id': 'req_abc' }
			)
		);
		const err = await createClient(CONFIG, { fetch: fn })
			.get('/products')
			.catch((e) => e);
		expect(err.retryAfterSecs).toBe(30);
		expect(err.requestId).toBe('req_abc');
	});

	it('reports a non-JSON body as such rather than crashing', async () => {
		const { fn } = stubFetch({
			ok: false,
			status: 502,
			headers: new Headers(),
			json: async () => {
				throw new SyntaxError('Unexpected token <');
			}
		});
		const err = await createClient(CONFIG, { fetch: fn })
			.get('/products')
			.catch((e) => e);
		expect(err.code).toBe('non_json_response');
		expect(err.message).toContain('not JSON');
	});

	it('wraps a transport failure and does NOT leak the key in the message', async () => {
		const { fn } = stubFetch(() => {
			throw new Error('getaddrinfo ENOTFOUND example.com');
		});
		const err = await createClient(CONFIG, { fetch: fn })
			.get('/products')
			.catch((e) => e);
		expect(err).toBeInstanceOf(TransportError);
		expect(err.message).not.toContain(CONFIG.key);
		expect(err.message).not.toContain('b'.repeat(64));
	});

	it('reports a timeout as a timeout', async () => {
		const { fn } = stubFetch(() => {
			const err = new Error('aborted');
			err.name = 'AbortError';
			throw err;
		});
		const err = await createClient(CONFIG, { fetch: fn, timeoutMs: 50 })
			.get('/products')
			.catch((e) => e);
		expect(err).toBeInstanceOf(TransportError);
		expect(err.message).toContain('timed out after 50ms');
	});
});
