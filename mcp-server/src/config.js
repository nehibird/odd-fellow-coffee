/**
 * Configuration, read once at startup.
 *
 * AN EMPTY CREDENTIAL IS FATAL HERE, ON PURPOSE.
 *
 * The incident that prompted this server was a credential store that resolved a
 * secret to an empty string. The request left as `Authorization: Bearer ` with
 * nothing after it, and the API answered `missing_credentials` — which is
 * indistinguishable from "no header at all" and sent the operator looking at
 * their header format, their transport and their client library for two days.
 *
 * A client that starts cleanly with no usable key and fails later, on the first
 * call, reproduces exactly that confusion. This one refuses to start, names the
 * variable, and says whether it was absent or present-but-empty. The distinction
 * the API cannot draw is drawn here instead, before a single request is made.
 */

/** Thrown for a configuration fault the operator must fix. Never carries the key. */
export class ConfigError extends Error {
	constructor(message) {
		super(message);
		this.name = 'ConfigError';
	}
}

export const DEFAULT_BASE_URL = 'https://oddfellowcoffee.com';

/** `ofc_live_<12 hex>_<64 hex>` — see `mintKey` in src/lib/server/apikeys.ts. */
const KEY_SHAPE = /^ofc_live_[0-9a-f]{12}_[0-9a-f]{64}$/;

/**
 * Describe a key well enough to debug it, without disclosing it.
 *
 * Only the public prefix is ever shown. The prefix is the lookup handle, not the
 * secret: the API stores a SHA-256 of the secret half and the prefix appears in
 * its own `api_keys` row, so echoing it back grants nothing and makes "which key
 * is this process using" answerable from a log.
 */
export function describeKey(key) {
	if (typeof key !== 'string' || key === '') return 'absent';
	// Only ever claim the `ofc_live_` shape for a value that actually has it.
	// Reconstructing that prefix from split parts described `${PLACEHOLDER}` as
	// "ofc_live_API_…", which is a log line that lies about the credential shape —
	// the precise class of mistake this whole file exists to prevent.
	if (!key.startsWith('ofc_live_')) return `not an operator key (${key.length} chars)`;
	const parts = key.split('_');
	if (parts.length !== 4) return `malformed (${key.length} chars)`;
	return `ofc_live_${parts[2]}_… (${key.length} chars)`;
}

/**
 * Read and validate configuration.
 *
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env = process.env) {
	const raw = env.ODD_FELLOW_API_KEY;

	if (raw === undefined) {
		throw new ConfigError(
			'ODD_FELLOW_API_KEY is not set.\n' +
				'Set it to the operator API key you were issued. It looks like ' +
				'ofc_live_<12 hex>_<64 hex>.'
		);
	}

	const key = raw.trim();

	if (key === '') {
		throw new ConfigError(
			'ODD_FELLOW_API_KEY is set but EMPTY.\n' +
				'This is the failure mode that looks like a broken API: an empty bearer token ' +
				'produces 401 missing_credentials, which reads as "no credentials sent" rather ' +
				'than "the credential resolved to nothing".\n' +
				'If a secret manager supplies this variable, it resolved the entry to an empty ' +
				'string — check that the stored name matches the name being read, and that a ' +
				'missing name raises rather than returning empty.'
		);
	}

	if (!KEY_SHAPE.test(key)) {
		throw new ConfigError(
			`ODD_FELLOW_API_KEY does not look like an operator key: ${describeKey(key)}.\n` +
				'Expected ofc_live_<12 hex>_<64 hex>. A surrogate, placeholder or unexpanded ' +
				'template value will fail this check — which is the point, because the API would ' +
				'answer 401 invalid_key and tell you nothing about why.'
		);
	}

	const baseUrl = (env.ODD_FELLOW_API_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');

	let parsed;
	try {
		parsed = new URL(baseUrl);
	} catch {
		throw new ConfigError(`ODD_FELLOW_API_URL is not a valid URL: ${baseUrl}`);
	}

	// The key is a bearer credential: over plain HTTP it is readable by anything on
	// the path. Loopback is exempt because there is no path to be on.
	const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
	if (parsed.protocol !== 'https:' && !isLoopback) {
		throw new ConfigError(
			`ODD_FELLOW_API_URL must use https (got ${parsed.protocol}//). ` +
				'Sending a bearer key over plain HTTP exposes it in transit.'
		);
	}

	return Object.freeze({ key, baseUrl, keyDescription: describeKey(key) });
}
