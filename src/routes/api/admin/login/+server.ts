import { json, error } from '@sveltejs/kit';
import { login, checkRateLimit } from '$lib/server/auth';
import { clientThrottleKey, looksLikeProxyAddress } from '$lib/server/ratelimit';

export async function POST({ request, cookies, getClientAddress }) {
	// NOT `getClientAddress()` alone. adapter-node returns the raw peer address
	// unless ADDRESS_HEADER is set, and it is set nowhere here — so behind nginx
	// on 127.0.0.1 every request in the world shared ONE throttle bucket, and five
	// wrong passwords from anybody would lock the real admin out. See
	// `clientThrottleKey` for the header precedence and why it is trustworthy.
	const ip = clientThrottleKey(request.headers, getClientAddress());
	if (looksLikeProxyAddress(ip)) {
		console.error(
			`admin login throttle resolved to a proxy address (${ip}); the per-client bucket is effectively global`
		);
	}
	const { allowed, retryAfterSecs } = checkRateLimit(ip);
	if (!allowed) {
		throw error(429, `Too many login attempts. Try again in ${retryAfterSecs} seconds.`);
	}

	const { username, password } = await request.json();
	if (!username || !password) throw error(400, 'Username and password required');

	const success = login(username, password, cookies, ip);
	if (!success) throw error(401, 'Invalid credentials');

	return json({ ok: true });
}
