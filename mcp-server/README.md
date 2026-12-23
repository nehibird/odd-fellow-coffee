# odd-fellow-mcp

Read-only MCP access to the Odd Fellow Coffee Operator API.

Fifteen tools — `whoami`, plus a list and a get for products, orders,
subscriptions, reservations, slots, drops and settings. Every one is a read.
Nothing here can create, change, cancel, charge or refund anything, and no amount
of prompting makes it able to: the tools that would do those things are not
written.

## Why this exists

An operator connecting to the raw REST API has to attach a bearer credential to
every request themselves. That is one line of configuration and it is the line
that failed: a credential store resolved the secret to an empty string, the
request left as `Authorization: Bearer ` with nothing after it, and the API could
only answer `missing_credentials` — which reads as "you sent nothing" rather than
"your secret resolved to nothing".

This server attaches the credential once, correctly, and refuses to start if the
credential is absent, empty, or not shaped like an operator key. The diagnosis
the API cannot give you is given here, before any request is made.

## Install

```bash
cd mcp-server
npm install
```

Node 20 or newer.

## Configure

| Variable               | Required                                 | Default                       |
| ---------------------- | ---------------------------------------- | ----------------------------- |
| `ODD_FELLOW_API_KEY`   | yes                                      | —                             |
| `ODD_FELLOW_API_URL`   | no                                       | `https://oddfellowcoffee.com` |
| `ODD_FELLOW_MCP_TOKEN` | only for `--http` on a non-loopback host | —                             |

The key looks like `ofc_live_<12 hex>_<64 hex>`. Ask the key's owner for one;
this package never mints keys and holds no credential of its own.

## Run

```bash
# stdio — the client launches this process
odd-fellow-mcp

# remote — for a client that runs in someone else's cloud
odd-fellow-mcp --http --port 8787 --host 127.0.0.1
```

### stdio

For a client on the same machine. Example client config:

```json
{
	"mcpServers": {
		"odd-fellow-coffee": {
			"command": "node",
			"args": ["/path/to/mcp-server/bin/odd-fellow-mcp.js"],
			"env": { "ODD_FELLOW_API_KEY": "ofc_live_…" }
		}
	}
}
```

### HTTP

For a client that cannot launch a local process. **Binding anything other than
loopback requires `ODD_FELLOW_MCP_TOKEN`** and the server refuses to start
without it — the endpoint is reachable by whoever can route to it and this
process holds an operator key. The intended shape is to bind `127.0.0.1` and put
a reverse proxy with TLS in front.

Clients present that token as `Authorization: Bearer <ODD_FELLOW_MCP_TOKEN>`. It
is **not** the operator API key: this server spends that one, it does not accept
it.

## What it does at startup

1. Validates the key's presence, emptiness and shape — fatal, with a specific
   message for each case.
2. Calls `whoami` and offers only the tools the key's scopes permit. An agent
   shown a tool it cannot use will call it, read a 403, and report that the
   integration is broken. If the API is unreachable at startup it offers
   everything and says so; the API authorises every call regardless.

## What it does not do

- **Enforce anything.** Scopes, rate limits, column allow-lists, spending
  ceilings and the audit trail all live on the server and apply to every request
  whatever this client sends. It is a client and is trusted with nothing.
- **Log the key.** Only the public prefix is ever printed. Errors deliberately
  omit the request object, because an error carrying an `Authorization` header is
  a credential in a log file.
- **Write.** See above.

## Tests

```bash
npm test
```

69 tests. The suite has been mutation-tested: twelve deliberate defects —
dropping the `Bearer` scheme, disabling the empty-key check, turning the scope
filter into a no-op, removing URL encoding on ids, accepting an inbound token
with no scheme — were each applied and confirmed to fail it.

`test/registry-parity.test.js` parses `src/lib/server/resources.ts` and fails if
this package's resource mirror drifts from the API's own registry.
