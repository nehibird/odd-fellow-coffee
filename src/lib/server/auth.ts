import { ADMIN_USERNAME, ADMIN_PASSWORD, SITE_URL } from '$env/static/private';
import type { Cookies } from '@sveltejs/kit';
import { randomBytes, timingSafeEqual } from 'crypto';
import { createRateLimiter } from './ratelimit';

const SESSION_NAME = 'ofc_admin_session';
const MAX_SESSIONS = 100;
const isSecure = SITE_URL?.startsWith('https');

// Sessions with expiry
const sessions = new Map<string, number>(); // token -> expires_at (ms)

/**
 * Failed-login throttle, now backed by the shared limiter in `./ratelimit`.
 *
 * The hand-rolled version this replaces had two defects:
 *
 *  1. THE 15-MINUTE LOCKOUT DID NOT LAST 15 MINUTES. A `setTimeout` armed on the
 *     FIRST failed attempt deleted the whole record once the 5-minute window
 *     elapsed — including the block the fifth failure had just set. The lockout
 *     therefore expired at most 5 minutes after the first attempt, giving an
 *     attacker 5 fresh guesses every 5 minutes instead of every 15.
 *  2. THE MAP WAS UNBOUNDED and left a timer per IP, so any number of distinct
 *     source addresses could grow it without limit.
 *
 * Behaviour is otherwise unchanged: 5 attempts, then refused, and a successful
 * login clears the count.
 *
 * ⚠️ THE KEY MATTERS MORE THAN THE WINDOW. Making the lockout actually last is a
 * regression unless the caller throttles on the real client — `getClientAddress()`
 * returns the peer address, which behind nginx is the same for everybody, so a
 * working 15-minute lockout on a global bucket is a denial of service with five
 * cheap requests. The login route keys on `clientThrottleKey` for that reason.
 */
const MAX_ATTEMPTS = 5;
const BLOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

const loginLimiter = createRateLimiter({
	limit: MAX_ATTEMPTS,
	windowMs: ATTEMPT_WINDOW_MS,
	blockMs: BLOCK_DURATION_MS
});

function cleanupSessions() {
	const now = Date.now();
	for (const [token, expires] of sessions) {
		if (expires < now) sessions.delete(token);
	}
}

export function checkRateLimit(ip: string): { allowed: boolean; retryAfterSecs?: number } {
	const result = loginLimiter.check(ip);
	return result.allowed
		? { allowed: true }
		: { allowed: false, retryAfterSecs: result.retryAfterSecs };
}

function recordFailedAttempt(ip: string) {
	loginLimiter.hit(ip);
}

function clearAttempts(ip: string) {
	loginLimiter.reset(ip);
}

function safeCompare(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

export function login(username: string, password: string, cookies: Cookies, ip: string): boolean {
	if (!username || !password) return false;
	if (!safeCompare(username, ADMIN_USERNAME) || !safeCompare(password, ADMIN_PASSWORD)) {
		recordFailedAttempt(ip);
		return false;
	}

	clearAttempts(ip);
	cleanupSessions();

	// Enforce max sessions
	if (sessions.size >= MAX_SESSIONS) {
		// Remove oldest
		const oldest = sessions.keys().next().value;
		if (oldest) sessions.delete(oldest);
	}

	const token = randomBytes(32).toString('hex');
	const maxAge = 60 * 60 * 8; // 8 hours
	sessions.set(token, Date.now() + maxAge * 1000);

	cookies.set(SESSION_NAME, token, {
		path: '/admin',
		httpOnly: true,
		sameSite: 'strict',
		secure: isSecure,
		maxAge
	});
	// Also set for /api/admin so API calls work
	cookies.set(SESSION_NAME, token, {
		path: '/api/admin',
		httpOnly: true,
		sameSite: 'strict',
		secure: isSecure,
		maxAge
	});
	return true;
}

export function isAuthenticated(cookies: Cookies): boolean {
	const token = cookies.get(SESSION_NAME);
	if (!token) return false;
	const expires = sessions.get(token);
	if (!expires) return false;
	if (expires < Date.now()) {
		sessions.delete(token);
		return false;
	}
	return true;
}

export function logout(cookies: Cookies) {
	const token = cookies.get(SESSION_NAME);
	if (token) sessions.delete(token);
	cookies.delete(SESSION_NAME, { path: '/admin' });
	cookies.delete(SESSION_NAME, { path: '/api/admin' });
}
