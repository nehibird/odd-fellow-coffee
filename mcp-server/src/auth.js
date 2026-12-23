/**
 * Inbound authentication for HTTP mode.
 *
 * In stdio mode the client launches this process and nobody else can speak to
 * it, so there is nothing to authenticate. Over HTTP the endpoint is reachable
 * by whoever can route to it, and it holds an operator key — so an unauthenticated
 * HTTP bind hands the shop's read access to anyone who finds the port. The
 * Operator API's own key is NOT reusable for this: it is the credential this
 * server spends, not one it should accept.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** Minimum inbound token length. 32 chars of hex is 128 bits. */
export const MIN_TOKEN_LENGTH = 32;

export function isLoopbackHost(host) {
	return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

/**
 * Constant-time compare of two tokens via their digests, so length differences
 * do not leak through `timingSafeEqual`'s own length check.
 */
export function tokensMatch(presented, expected) {
	if (typeof presented !== 'string' || typeof expected !== 'string') return false;
	if (presented === '' || expected === '') return false;
	const a = createHash('sha256').update(presented).digest();
	const b = createHash('sha256').update(expected).digest();
	return timingSafeEqual(a, b);
}

/**
 * Pull a token out of an Authorization header, or null. The scheme name is
 * case-insensitive (RFC 7235). A header with no scheme is accepted as a bare
 * token, but only when it has no internal whitespace, so "Basic x" still fails.
 */
export function bearerFrom(header) {
	if (typeof header !== 'string') return null;
	const trimmed = header.trim();
	const schemed = /^bearer\s+(.+)$/i.exec(trimmed);
	const candidate = schemed ? schemed[1].trim() : trimmed;
	if (candidate === '' || /^bearer$/i.test(candidate) || /\s/.test(candidate)) return null;
	return candidate;
}
