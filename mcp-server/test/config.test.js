import { describe, it, expect } from 'vitest';
import { loadConfig, describeKey, ConfigError, DEFAULT_BASE_URL } from '../src/config.js';

const VALID = `ofc_live_${'a'.repeat(12)}_${'b'.repeat(64)}`;

describe('loadConfig', () => {
	it('accepts a well-formed key and defaults the base url', () => {
		const config = loadConfig({ ODD_FELLOW_API_KEY: VALID });
		expect(config.key).toBe(VALID);
		expect(config.baseUrl).toBe(DEFAULT_BASE_URL);
	});

	it('throws when the variable is absent', () => {
		expect(() => loadConfig({})).toThrow(ConfigError);
		expect(() => loadConfig({})).toThrow(/is not set/);
	});

	it('distinguishes EMPTY from absent, because the API cannot', () => {
		expect(() => loadConfig({ ODD_FELLOW_API_KEY: '' })).toThrow(/set but EMPTY/);
		expect(() => loadConfig({ ODD_FELLOW_API_KEY: '   ' })).toThrow(/set but EMPTY/);
	});

	it('rejects an unexpanded placeholder rather than sending it', () => {
		expect(() => loadConfig({ ODD_FELLOW_API_KEY: '${ODD_FELLOW_API_KEY}' })).toThrow(
			/does not look like an operator key/
		);
		expect(() => loadConfig({ ODD_FELLOW_API_KEY: 'surrogate://access_token' })).toThrow(
			/does not look like an operator key/
		);
	});

	it('rejects a key of the right shape but wrong length', () => {
		expect(() =>
			loadConfig({ ODD_FELLOW_API_KEY: `ofc_live_${'a'.repeat(11)}_${'b'.repeat(64)}` })
		).toThrow(/does not look like an operator key/);
		expect(() =>
			loadConfig({ ODD_FELLOW_API_KEY: `ofc_live_${'a'.repeat(12)}_${'b'.repeat(63)}` })
		).toThrow(/does not look like an operator key/);
	});

	it('rejects non-hex characters in either half', () => {
		expect(() =>
			loadConfig({ ODD_FELLOW_API_KEY: `ofc_live_${'g'.repeat(12)}_${'b'.repeat(64)}` })
		).toThrow(/does not look like an operator key/);
	});

	it('trims surrounding whitespace, which copy-paste adds', () => {
		expect(loadConfig({ ODD_FELLOW_API_KEY: `  ${VALID}\n` }).key).toBe(VALID);
	});

	it('refuses plain http for a remote host, so the key is not sent in clear', () => {
		expect(() =>
			loadConfig({ ODD_FELLOW_API_KEY: VALID, ODD_FELLOW_API_URL: 'http://example.com' })
		).toThrow(/must use https/);
	});

	it('allows plain http on loopback, where there is no path to intercept', () => {
		for (const host of ['http://localhost:3200', 'http://127.0.0.1:3200']) {
			expect(loadConfig({ ODD_FELLOW_API_KEY: VALID, ODD_FELLOW_API_URL: host }).baseUrl).toBe(
				host
			);
		}
	});

	it('strips trailing slashes so paths do not double up', () => {
		const config = loadConfig({
			ODD_FELLOW_API_KEY: VALID,
			ODD_FELLOW_API_URL: 'https://example.com///'
		});
		expect(config.baseUrl).toBe('https://example.com');
	});

	it('rejects an unparseable base url', () => {
		expect(() =>
			loadConfig({ ODD_FELLOW_API_KEY: VALID, ODD_FELLOW_API_URL: 'not a url' })
		).toThrow(/not a valid URL/);
	});
});

describe('describeKey', () => {
	it('never returns the secret half', () => {
		const described = describeKey(VALID);
		expect(described).not.toContain('b'.repeat(64));
		expect(described).toContain('a'.repeat(12));
	});

	it('does not fabricate an operator-key shape for something that is not one', () => {
		expect(describeKey('${PLACEHOLDER}')).toBe('not an operator key (14 chars)');
		expect(describeKey('surrogate://x')).not.toContain('ofc_live');
	});

	it('reports absent and malformed distinctly', () => {
		expect(describeKey('')).toBe('absent');
		expect(describeKey(undefined)).toBe('absent');
		expect(describeKey('ofc_live_a_b_c')).toBe('malformed (14 chars)');
	});
});
