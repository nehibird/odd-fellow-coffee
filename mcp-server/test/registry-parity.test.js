import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { READ_RESOURCES, MAX_PAGE_LIMIT } from '../src/resources.js';

/**
 * The drift guard.
 *
 * `src/resources.js` mirrors names and scopes from the server's frozen registry.
 * Duplication without a check is duplication that silently diverges: a resource
 * added server-side would be missing from the tools, and one renamed would leave
 * a tool that 404s for a reason nobody can see from this side.
 *
 * This parses the TypeScript source rather than importing it, because the server
 * registry imports `better-sqlite3` types and lives behind SvelteKit's `$lib`
 * alias — neither of which belongs in a standalone client package.
 */
const SERVER_REGISTRY = fileURLToPath(
	new URL('../../src/lib/server/resources.ts', import.meta.url)
);

function parseServerRegistry() {
	const source = readFileSync(SERVER_REGISTRY, 'utf8');

	const start = source.indexOf('const RESOURCE_DEFS');
	expect(start, 'RESOURCE_DEFS not found — resources.ts was restructured').toBeGreaterThan(-1);
	const block = source.slice(start, source.indexOf('\n};', start));

	const entries = {};
	// Top-level keys are indented exactly one tab inside the object literal.
	const entryPattern = /\n\t(\w+): \{([\s\S]*?)\n\t\}/g;
	let match;
	while ((match = entryPattern.exec(block)) !== null) {
		const scope = /scope: '([^']+)'/.exec(match[2]);
		entries[match[1]] = scope ? scope[1] : null;
	}
	return entries;
}

function parseMaxPageLimit() {
	const source = readFileSync(SERVER_REGISTRY, 'utf8');
	const match = /export const MAX_PAGE_LIMIT = (\d+)/.exec(source);
	expect(match, 'MAX_PAGE_LIMIT not found in resources.ts').not.toBeNull();
	return Number(match[1]);
}

describe('client registry mirrors the server registry', () => {
	it('parses a non-trivial registry, so a parse failure cannot pass as agreement', () => {
		const server = parseServerRegistry();
		expect(Object.keys(server).length).toBeGreaterThanOrEqual(7);
		for (const scope of Object.values(server)) {
			expect(scope).toMatch(/^[a-z]+:read$/);
		}
	});

	it('exposes exactly the resources the server serves', () => {
		expect(Object.keys(READ_RESOURCES).sort()).toEqual(Object.keys(parseServerRegistry()).sort());
	});

	it('requires the same scope for each one', () => {
		const server = parseServerRegistry();
		for (const [name, def] of Object.entries(READ_RESOURCES)) {
			expect(def.scope, `scope mismatch for ${name}`).toBe(server[name]);
		}
	});

	it('agrees on the maximum page size', () => {
		expect(MAX_PAGE_LIMIT).toBe(parseMaxPageLimit());
	});

	it('gives every resource a singular name and a summary for the agent to read', () => {
		for (const [name, def] of Object.entries(READ_RESOURCES)) {
			expect(def.singular, `${name} has no singular`).toMatch(/^[a-z]+$/);
			expect(def.summary.length, `${name} summary too short`).toBeGreaterThan(30);
		}
	});
});
