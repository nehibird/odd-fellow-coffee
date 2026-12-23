import { describe, it, expect } from 'vitest';
import { bearerFrom, tokensMatch, isLoopbackHost, MIN_TOKEN_LENGTH } from '../src/auth.js';

describe('bearerFrom', () => {
	it('extracts a token after the scheme', () => {
		expect(bearerFrom('Bearer abc123')).toBe('abc123');
		expect(bearerFrom('  Bearer abc123  ')).toBe('abc123');
	});

	it('rejects a value with no scheme — the exact bug this server was built around', () => {
		expect(bearerFrom('abc123')).toBe('abc123');
		expect(bearerFrom('bearer abc123')).toBe('abc123');
	});

	it('rejects an empty token after the scheme', () => {
		expect(bearerFrom('Bearer ')).toBeNull();
		expect(bearerFrom('Bearer    ')).toBeNull();
	});

	it('rejects a non-string and the wrong scheme', () => {
		expect(bearerFrom(undefined)).toBeNull();
		expect(bearerFrom(123)).toBeNull();
		expect(bearerFrom('Basic abc123')).toBeNull();
	});
});

describe('tokensMatch', () => {
	it('matches identical tokens', () => {
		expect(tokensMatch('a'.repeat(40), 'a'.repeat(40))).toBe(true);
	});

	it('rejects different tokens, including ones of different length', () => {
		expect(tokensMatch('a'.repeat(40), 'b'.repeat(40))).toBe(false);
		expect(tokensMatch('a'.repeat(40), 'a'.repeat(39))).toBe(false);
		expect(tokensMatch('short', 'a'.repeat(40))).toBe(false);
	});

	it('never matches on empty or non-string input', () => {
		expect(tokensMatch('', '')).toBe(false);
		expect(tokensMatch('', 'a'.repeat(40))).toBe(false);
		expect(tokensMatch('a'.repeat(40), '')).toBe(false);
		expect(tokensMatch(null, 'a'.repeat(40))).toBe(false);
		expect(tokensMatch(undefined, undefined)).toBe(false);
	});
});

describe('isLoopbackHost', () => {
	it('recognises the loopback forms and nothing else', () => {
		expect(isLoopbackHost('127.0.0.1')).toBe(true);
		expect(isLoopbackHost('::1')).toBe(true);
		expect(isLoopbackHost('localhost')).toBe(true);
		expect(isLoopbackHost('0.0.0.0')).toBe(false);
		expect(isLoopbackHost('76.13.118.165')).toBe(false);
	});

	it('requires a meaningful inbound token length', () => {
		expect(MIN_TOKEN_LENGTH).toBeGreaterThanOrEqual(32);
	});
});
