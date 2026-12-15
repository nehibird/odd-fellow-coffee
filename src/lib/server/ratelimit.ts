/**
 * Fixed-window rate limiting, shared by the admin login and the Operator API.
 *
 * Extracted from the login limiter that used to live in `auth.ts` rather than
 * duplicated beside it, because that implementation had two defects worth not
 * copying:
 *
 *  1. THE LOCKOUT DID NOT LAST. A `setTimeout` was armed on the FIRST failed
 *     attempt to delete the record after the 5-minute window. The fifth failure
 *     set a 15-minute block — and then that timer deleted the whole record,
 *     block included. The advertised 15-minute lockout actually expired at most
 *     5 minutes after the first attempt. Here a block is checked before, and
 *     independently of, the window, so it always runs its full duration.
 *  2. THE MAP WAS UNBOUNDED. Any number of distinct IPs could grow it, which is
 *     a memory-exhaustion vector on a public endpoint, and every first attempt
 *     left a timer behind. This is bounded and sweeps on demand, with no timers.
 *
 * `now` is a parameter rather than a closure over `Date.now()` so the windows and
 * blocks can be tested without fake timers.
 *
 * STATE IS PER PROCESS. `web` runs as a single container today, so this is a
 * real limit; it would need a shared store the moment that is scaled out.
 */

export interface RateLimitOptions {
	/** Events permitted per window. The limit-th event arms the refusal. */
	limit: number;
	windowMs: number;
	/**
	 * How long to refuse after the limit is reached. Omitted or 0 means "until
	 * the end of the current window", which is ordinary rate limiting; a longer
	 * value is a lockout, which is what a login wants.
	 */
	blockMs?: number;
	/** Upper bound on tracked keys. */
	maxEntries?: number;
}

export interface RateLimitResult {
	allowed: boolean;
	retryAfterSecs?: number;
	remaining?: number;
}

export interface RateLimiter {
	/** Read-only: does NOT consume a request. */
	check(key: string, now?: Date): RateLimitResult;
	/** Count one event and report whether it was permitted. */
	hit(key: string, now?: Date): RateLimitResult;
	reset(key: string): void;
	/** Drop entries that are neither counting nor blocked. Returns how many. */
	prune(now?: Date): number;
	size(): number;
}

interface Entry {
	count: number;
	windowStart: number;
	blockedUntil: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;

export function createRateLimiter(options: RateLimitOptions): RateLimiter {
	const { limit, windowMs } = options;
	const blockMs = options.blockMs ?? 0;
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const entries = new Map<string, Entry>();

	const secsUntil = (until: number, now: number) => Math.max(1, Math.ceil((until - now) / 1000));

	function isExpired(entry: Entry, now: number): boolean {
		return entry.blockedUntil <= now && now - entry.windowStart >= windowMs;
	}

	function prune(now: number): number {
		let removed = 0;
		for (const [key, entry] of entries) {
			if (isExpired(entry, now)) {
				entries.delete(key);
				removed++;
			}
		}
		return removed;
	}

	/**
	 * Make room for a new key. Expired entries go first; if that is not enough,
	 * evict the least recently active UNBLOCKED entry, and only if every entry is
	 * blocked evict the one closest to being released. Evicting a live block to
	 * admit a fresh key is how an attacker would flush their own lockout.
	 */
	function makeRoom(now: number): void {
		if (entries.size < maxEntries) return;
		prune(now);
		if (entries.size < maxEntries) return;

		let victim: string | null = null;
		let victimScore = Infinity;
		let victimBlocked = true;
		for (const [key, entry] of entries) {
			const blocked = entry.blockedUntil > now;
			const score = blocked ? entry.blockedUntil : entry.windowStart;
			if (!blocked && victimBlocked) {
				victim = key;
				victimScore = score;
				victimBlocked = false;
				continue;
			}
			if (blocked !== victimBlocked) continue;
			if (score < victimScore) {
				victim = key;
				victimScore = score;
				victimBlocked = blocked;
			}
		}
		if (victim !== null) entries.delete(victim);
	}

	function evaluate(entry: Entry | undefined, now: number): RateLimitResult {
		if (!entry) return { allowed: true, remaining: limit };
		// The block is consulted FIRST and independently of the window, so an
		// elapsed window can never release an active lockout.
		if (entry.blockedUntil > now) {
			return { allowed: false, retryAfterSecs: secsUntil(entry.blockedUntil, now) };
		}
		if (now - entry.windowStart >= windowMs) return { allowed: true, remaining: limit };
		return { allowed: true, remaining: Math.max(0, limit - entry.count) };
	}

	return {
		check(key: string, now: Date = new Date()): RateLimitResult {
			return evaluate(entries.get(key), now.getTime());
		},

		hit(key: string, now: Date = new Date()): RateLimitResult {
			const ms = now.getTime();
			let entry = entries.get(key);

			if (entry && entry.blockedUntil > ms) {
				return { allowed: false, retryAfterSecs: secsUntil(entry.blockedUntil, ms) };
			}

			if (!entry) {
				makeRoom(ms);
				entry = { count: 0, windowStart: ms, blockedUntil: 0 };
				entries.set(key, entry);
			} else if (ms - entry.windowStart >= windowMs) {
				entry.count = 0;
				entry.windowStart = ms;
				entry.blockedUntil = 0;
			}

			entry.count++;

			if (entry.count >= limit) {
				// Arm the refusal on the limit-th event: that event is still permitted,
				// the NEXT one is not. This matches the login behaviour being replaced,
				// where the fifth failure locked the sixth attempt out.
				entry.blockedUntil = ms + (blockMs > 0 ? blockMs : windowMs - (ms - entry.windowStart));
			}

			// No `count > limit` branch here, because it is unreachable: reaching the
			// limit always arms `blockedUntil`, and an armed block is always in the
			// future, so the NEXT call returns from the guard at the top of this
			// function. Within a single call the count can rise to the limit and no
			// further. Dead code in a limiter is worse than uncovered code.
			return { allowed: true, remaining: Math.max(0, limit - entry.count) };
		},

		reset(key: string): void {
			entries.delete(key);
		},

		prune(now: Date = new Date()): number {
			return prune(now.getTime());
		},

		size(): number {
			return entries.size;
		}
	};
}

/**
 * Loopback and RFC1918 ranges. If the throttle key resolves to one of these, the
 * request almost certainly arrived from a reverse proxy on the same host and the
 * "per client" bucket is really a bucket for the whole internet.
 */
const PROXY_ADDRESS_RE =
	/^(::1|::ffff:127\.|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd)/i;

export function looksLikeProxyAddress(address: string): boolean {
	return PROXY_ADDRESS_RE.test(address.trim());
}

/**
 * The value to throttle a request on.
 *
 * WHY THIS EXISTS, and it is not academic. `getClientAddress()` from
 * adapter-node returns the raw peer address unless `ADDRESS_HEADER` is set, and
 * it is set nowhere in this project. `web` is reached over `127.0.0.1:3200` from
 * nginx on the same host, so every request in the world reported the SAME
 * address — the failed-login throttle had one bucket for the entire internet.
 *
 * That was survivable only because of a bug: a stray `setTimeout` deleted the
 * record about five minutes after the first failure, so the global lockout
 * self-healed. Fixing that bug without fixing this would have turned a dormant
 * flaw into a trivial denial of service — five wrong passwords from anyone, and
 * Deborah cannot reach /admin for fifteen minutes, repeatably.
 *
 * Precedence:
 *  1. `CF-Connecting-IP`. Authoritative here: the vhost includes
 *     `snippets/cloudflare-only.conf`, so the origin accepts Cloudflare traffic
 *     only, and Cloudflare sets this header itself.
 *  2. The LAST `X-Forwarded-For` entry. nginx appends `$remote_addr` with
 *     `$proxy_add_x_forwarded_for`, so the last entry is the one nginx wrote and
 *     is not client-controllable. On this host that value is already the REAL
 *     client: `/etc/nginx/conf.d/cloudflare-realip.conf` sets
 *     `real_ip_header CF-Connecting-IP` and is included at the http level, so it
 *     applies to every server block (verified with `nginx -T`, and the access log
 *     carries client addresses rather than Cloudflare ranges). The fallback is
 *     therefore equivalent to (1), not coarser.
 *
 *     An earlier version of this comment claimed the vhost lacked the real-ip
 *     snippet and that this value was the Cloudflare edge. That was wrong — it
 *     came from grepping `snippets/` and `sites-enabled/` and never looking in
 *     `conf.d/`. Three similarly named snippets exist (`cloudflare-only.conf`,
 *     `cloudflare-real-ip.conf`, `cloudflare-realip.conf`) and `cloudflare-only`
 *     sets no real_ip at all, which is what made the include list look like the
 *     whole story. Nothing in nginx needs changing; the gap was entirely that
 *     `ADDRESS_HEADER` is unset, so adapter-node read the socket address.
 *  3. The supplied fallback, normally `getClientAddress()`.
 */
export function clientThrottleKey(headers: Headers, fallback: string): string {
	const cf = headers.get('cf-connecting-ip')?.trim();
	if (cf) return cf;

	const forwarded = headers.get('x-forwarded-for');
	if (forwarded) {
		const hops = forwarded
			.split(',')
			.map((hop) => hop.trim())
			.filter(Boolean);
		if (hops.length > 0) return hops[hops.length - 1];
	}

	return fallback;
}
