import type { Handle } from '@sveltejs/kit';
import {
	isUnguardedApiV1Response,
	unguardedApiV1Refusal,
	isAnonymousApiV1Write,
	apiError,
	newRequestId
} from '$lib/server/apiauth';

// Rate limiting for public endpoints
const rateLimits = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMITS: Record<string, number> = {
	'/api/checkout': 10,
	'/api/subscribe': 5
};

function checkRateLimit(ip: string, path: string): { allowed: boolean; retryAfter?: number } {
	const limit = RATE_LIMITS[path];
	if (!limit) return { allowed: true };

	const key = `${ip}:${path}`;
	const now = Date.now();
	const record = rateLimits.get(key);

	if (!record || record.resetAt < now) {
		rateLimits.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
		return { allowed: true };
	}

	if (record.count >= limit) {
		return { allowed: false, retryAfter: Math.ceil((record.resetAt - now) / 1000) };
	}

	record.count++;
	return { allowed: true };
}

// Cleanup old rate limit entries periodically
setInterval(() => {
	const now = Date.now();
	for (const [key, record] of rateLimits) {
		if (record.resetAt < now) rateLimits.delete(key);
	}
}, 60 * 1000);

export const handle: Handle = async ({ event, resolve }) => {
	// Rate limiting for specific endpoints
	const path = event.url.pathname;
	if (path in RATE_LIMITS && event.request.method === 'POST') {
		const ip = event.getClientAddress();
		const { allowed, retryAfter } = checkRateLimit(ip, path);
		if (!allowed) {
			return new Response(
				JSON.stringify({ message: `Too many requests. Try again in ${retryAfter} seconds.` }),
				{
					status: 429,
					headers: {
						'Content-Type': 'application/json',
						'Retry-After': String(retryAfter)
					}
				}
			);
		}
	}

	// CSRF protection: reject non-GET/HEAD/OPTIONS requests from different origins
	if (
		event.request.method !== 'GET' &&
		event.request.method !== 'HEAD' &&
		event.request.method !== 'OPTIONS'
	) {
		const origin = event.request.headers.get('origin');
		const host = event.request.headers.get('host');
		// Allow requests with no origin (same-origin, curl, webhooks) or matching origin
		if (origin) {
			const originHost = new URL(origin).host;
			if (originHost !== host) {
				// Exception: Stripe webhooks have signature verification
				if (!event.url.pathname.startsWith('/api/webhook/')) {
					return new Response('Forbidden: cross-origin request', { status: 403 });
				}
			}
		}
	}

	// PRE-resolve floor: a mutating /api/v1 request carrying no credentials at all
	// never reaches a handler. It cannot check SCOPE — the hook does not know which
	// scope a route needs — so `withScope` remains the actual control. This only
	// guarantees an anonymous write is refused BEFORE application code runs, rather
	// than after it has already written.
	// Replaced rather than returned, so the refusal still picks up the security
	// headers below. Returning early here was the second response path in this file
	// to silently opt out of them; the backstop below already had that fixed.
	const anonymousWrite = isAnonymousApiV1Write(
		event.url.pathname,
		event.request.method,
		event.request.headers.get('authorization')
	);

	let response = anonymousWrite
		? apiError(
				401,
				'missing_credentials',
				'Authorization: Bearer <key> is required.',
				newRequestId(),
				{ 'www-authenticate': 'Bearer realm="odd-fellow-api"' }
			)
		: await resolve(event);

	// Backstop for the Operator API: refuse to serve an /api/v1 response that did
	// not come from the `apiSuccess`/`apiFailure` envelope, because that means the
	// handler never went through `authorize`. Route files are outside the test
	// collection and nothing else makes the guard mandatory, so a new endpoint that
	// forgets it would otherwise be unauthenticated with every gate green.
	if (isUnguardedApiV1Response(event.url.pathname, response)) {
		console.error(
			`UNGUARDED /api/v1 RESPONSE from ${event.request.method} ${event.url.pathname} ` +
				`(status ${response.status}) — refusing to serve. The handler did not use the API envelope, ` +
				`which means it did not call authorize().`
		);
		// Replaced rather than returned, so the refusal still picks up the security
		// headers below — it was the one response path in this file that silently
		// opted out of them.
		response = unguardedApiV1Refusal(newRequestId());
	}

	// Security headers
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	// HSTS - enforce HTTPS for 1 year, include subdomains
	response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
	response.headers.set(
		'Content-Security-Policy',
		"default-src 'self'; script-src 'self' 'unsafe-inline' https://js.stripe.com https://static.cloudflareinsights.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: https://*.stripe.com; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https://api.stripe.com https://checkout.stripe.com https://cloudflareinsights.com https://api.iconify.design; frame-src https://js.stripe.com https://checkout.stripe.com"
	);

	return response;
};
