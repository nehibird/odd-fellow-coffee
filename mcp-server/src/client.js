/**
 * HTTP client for the Odd Fellow Operator API.
 *
 * This is a CLIENT. It enforces nothing and is trusted with nothing: scopes,
 * rate limits, column allow-lists, spending ceilings and the audit trail all
 * live on the server and are applied to every request regardless of what is sent
 * from here. Its only jobs are to attach the credential correctly, to fail
 * legibly, and never to disclose the key.
 */

/** An error the API returned, carrying its machine-readable code. */
export class ApiError extends Error {
	constructor(status, code, message, requestId, retryAfterSecs = null) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.code = code;
		this.requestId = requestId;
		this.retryAfterSecs = retryAfterSecs;
	}
}

/** A transport-level failure: DNS, TLS, connection, timeout. */
export class TransportError extends Error {
	constructor(message) {
		super(message);
		this.name = 'TransportError';
	}
}

const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Guidance appended to the codes whose cause is usually NOT where the message
 * points. Each one here cost real debugging time.
 */
const CODE_HINTS = Object.freeze({
	missing_credentials:
		'No bearer token reached the API. The Authorization header was absent, lacked the ' +
		'"Bearer " prefix, or carried an EMPTY value. A wrong key returns invalid_key instead, ' +
		'so this specifically means nothing arrived — check that the credential resolves to a ' +
		'value before the request leaves.',
	invalid_key:
		'A bearer token arrived but matched no key. It is wrong, truncated, whitespace-padded, ' +
		'or a placeholder that was never substituted.',
	revoked_key: 'This key was revoked. Ask the key owner to issue a replacement.',
	expired_key: 'This key is past its expiry. Ask the key owner to issue a replacement.',
	insufficient_scope:
		'The key is valid but lacks the scope this endpoint requires. This is a permissions ' +
		'decision by the key owner, not a fault — ask them to widen it if the access is needed.',
	rate_limited:
		'Rate limit exceeded. Limits are keyed per API key, and money endpoints share one budget ' +
		'across a whole delegation subtree. Wait for retry_after_secs rather than retrying at once.',
	temporarily_unavailable: 'The database was briefly locked. This is safe to retry.'
});

/**
 * @param {{ key: string, baseUrl: string }} config
 * @param {{ fetch?: typeof globalThis.fetch, timeoutMs?: number, userAgent?: string }} [opts]
 */
export function createClient(config, opts = {}) {
	const doFetch = opts.fetch ?? globalThis.fetch;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const userAgent = opts.userAgent ?? 'odd-fellow-mcp/1.0';

	/**
	 * GET a path under /api/v1 and return the `data` envelope member.
	 *
	 * @param {string} path e.g. `/products` or `/products/12`
	 * @param {Record<string, string | number | undefined | null>} [query]
	 */
	async function get(path, query = {}) {
		const url = new URL(`/api/v1${path}`, config.baseUrl);
		for (const [name, value] of Object.entries(query)) {
			if (value !== undefined && value !== null && value !== '') {
				url.searchParams.set(name, String(value));
			}
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		let response;
		try {
			response = await doFetch(url, {
				method: 'GET',
				headers: {
					// The scheme is not optional and is the single most common thing to get
					// wrong. `Authorization: <key>` without it returns missing_credentials.
					authorization: `Bearer ${config.key}`,
					accept: 'application/json',
					'user-agent': userAgent
				},
				signal: controller.signal
			});
		} catch (err) {
			// Deliberately does NOT include the request object or headers: an error
			// carrying the Authorization header is a credential in a log file.
			const reason = err?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : String(err);
			throw new TransportError(`Could not reach ${url.origin}: ${reason}`);
		} finally {
			clearTimeout(timer);
		}

		const requestId = response.headers.get('x-request-id');

		let body;
		try {
			body = await response.json();
		} catch {
			throw new ApiError(
				response.status,
				'non_json_response',
				`${url.origin} returned ${response.status} with a body that is not JSON. ` +
					'This usually means something other than the API answered — a proxy error page, ' +
					'a CDN challenge, or a redirect to a login screen.',
				requestId
			);
		}

		if (!response.ok || body?.ok === false) {
			const code = body?.error?.code ?? 'unknown_error';
			const detail = body?.error?.message ?? `HTTP ${response.status}`;
			const hint = CODE_HINTS[code];
			const retryAfter = Number(response.headers.get('retry-after')) || null;
			throw new ApiError(
				response.status,
				code,
				hint ? `${detail}\n\n${hint}` : detail,
				requestId,
				retryAfter
			);
		}

		return body.data;
	}

	return Object.freeze({ get, baseUrl: config.baseUrl });
}
