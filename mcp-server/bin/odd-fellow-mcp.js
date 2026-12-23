#!/usr/bin/env node
/**
 * Entry point.
 *
 * Two transports:
 *   stdio (default) — the client launches this process. Nothing else can reach
 *                     it, so there is no inbound auth to do.
 *   --http          — a remote MCP endpoint, for a client that runs in someone
 *                     else's cloud and cannot launch a local process.
 *
 * IN STDIO MODE, STDOUT IS THE PROTOCOL CHANNEL. Every diagnostic in this file
 * goes to stderr. One stray console.log corrupts the JSON-RPC stream and
 * presents as an unparseable-message error with no obvious cause.
 */
import { createServer } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { createClient } from '../src/client.js';
import { buildTools, filterToolsByScope } from '../src/tools.js';
import { createMcpServer } from '../src/server.js';
import { bearerFrom, tokensMatch, isLoopbackHost, MIN_TOKEN_LENGTH } from '../src/auth.js';

const log = (...args) => console.error('[odd-fellow-mcp]', ...args);

function parseArgs(argv) {
	const args = { http: false, port: 8787, host: '127.0.0.1' };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--http') args.http = true;
		else if (arg === '--port') args.port = Number(argv[++i]);
		else if (arg === '--host') args.host = argv[++i];
		else if (arg === '--help' || arg === '-h') args.help = true;
		else throw new ConfigError(`Unknown argument: ${arg}`);
	}
	if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
		throw new ConfigError(`--port must be a port number, got ${args.port}`);
	}
	return args;
}

const USAGE = `odd-fellow-mcp — read-only MCP access to the Odd Fellow Coffee Operator API

  odd-fellow-mcp                      stdio transport (default)
  odd-fellow-mcp --http [--port N] [--host H]

Environment:
  ODD_FELLOW_API_KEY    required. ofc_live_<12 hex>_<64 hex>
  ODD_FELLOW_API_URL    optional. defaults to https://oddfellowcoffee.com
  ODD_FELLOW_MCP_TOKEN  required for --http on a non-loopback host.
                        Inbound bearer token clients must present.
`;

async function discoverTools(client) {
	const all = buildTools(client);
	try {
		const me = await client.get('/whoami');
		const visible = filterToolsByScope(all, me.scopes ?? []);
		log(`key ${me.id} (${me.name}) · ${me.scopes.length} scopes · ${visible.length} tools offered`);
		return visible;
	} catch (err) {
		// Do NOT fail to start. The API being briefly unreachable is not a reason to
		// have no server; the tools still work once it returns, and every one of them
		// is authorised server-side regardless of what is offered here.
		log(`could not reach the API at startup (${err.message.split('\n')[0]})`);
		log(`offering all ${all.length} tools; the API will refuse any the key lacks`);
		return all;
	}
}

async function runStdio(tools) {
	const server = createMcpServer(tools);
	await server.connect(new StdioServerTransport());
	log('stdio transport ready');
}

async function runHttp(tools, { port, host }) {
	const inboundToken = process.env.ODD_FELLOW_MCP_TOKEN?.trim() ?? '';
	const loopback = isLoopbackHost(host);

	if (!loopback) {
		if (inboundToken === '') {
			throw new ConfigError(
				`Refusing to bind ${host}:${port} without ODD_FELLOW_MCP_TOKEN.\n` +
					'A non-loopback HTTP endpoint is reachable by anyone who can route to it, and ' +
					'this process holds an operator key. Set an inbound token, or bind 127.0.0.1 ' +
					'and put a reverse proxy in front.'
			);
		}
		if (inboundToken.length < MIN_TOKEN_LENGTH) {
			throw new ConfigError(
				`ODD_FELLOW_MCP_TOKEN is too short (${inboundToken.length} chars, need ${MIN_TOKEN_LENGTH}+).`
			);
		}
	}

	const httpServer = createServer(async (req, res) => {
		if (req.method !== 'POST' || !req.url?.startsWith('/mcp')) {
			res.writeHead(404, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'not_found' }));
			return;
		}

		if (inboundToken !== '' && !tokensMatch(bearerFrom(req.headers.authorization), inboundToken)) {
			res.writeHead(401, {
				'content-type': 'application/json',
				'www-authenticate': 'Bearer realm="odd-fellow-mcp"'
			});
			res.end(JSON.stringify({ error: 'unauthorized' }));
			return;
		}

		// Stateless: a fresh server and transport per request, so no session state
		// is shared between callers and a crash cannot strand one.
		try {
			const server = createMcpServer(tools);
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
			res.on('close', () => {
				transport.close();
				server.close();
			});
			await server.connect(transport);
			await transport.handleRequest(req, res);
		} catch (err) {
			log('request failed:', err.message);
			if (!res.headersSent) {
				res.writeHead(500, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'internal_error' }));
			}
		}
	});

	await new Promise((resolve) => httpServer.listen(port, host, resolve));
	log(`http transport ready on http://${host}:${port}/mcp`);
	log(loopback ? 'loopback bind — no inbound auth required' : 'inbound bearer token REQUIRED');
	return httpServer;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		process.stderr.write(USAGE);
		return;
	}

	const config = loadConfig();
	log(`key ${config.keyDescription} → ${config.baseUrl}`);

	const client = createClient(config);
	const tools = await discoverTools(client);

	if (args.http) await runHttp(tools, args);
	else await runStdio(tools);
}

main().catch((err) => {
	if (err instanceof ConfigError) {
		log('configuration error:\n' + err.message);
		process.exit(2);
	}
	log('failed to start:', err.stack ?? err.message);
	process.exit(1);
});
