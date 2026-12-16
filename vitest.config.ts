import { defineConfig } from 'vitest/config';

/**
 * Server-side unit tests only.
 *
 * Deliberately does NOT load the SvelteKit plugin: these tests exercise plain
 * Node modules (`src/lib/server/*.ts`) that import only node builtins and
 * better-sqlite3, so there are no `$lib` / `$env` aliases to resolve. Keeping
 * the plugin out makes the suite fast and keeps it from needing a .env.
 *
 * Requires Node 20 — the same version the production container runs.
 * better-sqlite3's native binding is built for it. See `engines` in package.json.
 */
export default defineConfig({
	test: {
		include: ['src/lib/server/**/*.test.ts'],
		environment: 'node',
		// better-sqlite3 is synchronous and each test owns its own temp database,
		// but a single fork keeps SQLite file locking predictable.
		pool: 'forks',
		poolOptions: { forks: { singleFork: true } },
		coverage: {
			provider: 'v8',
			include: [
				'src/lib/server/reservations.ts',
				'src/lib/server/dates.ts',
				'src/lib/server/stripeEvents.ts',
				'src/lib/server/apikeys.ts',
				'src/lib/server/apiauth.ts',
				'src/lib/server/ratelimit.ts',
				'src/lib/server/resources.ts',
				'src/lib/server/validators.ts',
				'src/lib/server/catalog.ts',
				'src/lib/server/deliveries.ts',
				'src/lib/server/idempotency.ts',
				'src/lib/server/charges.ts',
				'src/lib/server/keymanagement.ts'
			],
			reporter: ['text', 'json-summary'],
			// Measured reality across the gated server modules. The branch shortfall is
			// entirely defensive fallbacks that cannot be reached without corrupting
			// the schema or the driver — a `?? '[]'` on a NOT NULL column, an
			// `instanceof Error` guard against a driver that always throws Errors, and
			// an unreachable regex guard in the timezone parser. Writing tests to
			// reach those would be theatre. Numbers deliberately not quoted here: a
			// figure in a comment goes stale the moment a module is added, which it
			// already had once.
			thresholds: { branches: 90, functions: 100, lines: 97, statements: 97 }
		}
	}
});
