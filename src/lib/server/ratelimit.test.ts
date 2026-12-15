import { describe, it, expect } from 'vitest';
import { createRateLimiter, clientThrottleKey, looksLikeProxyAddress } from './ratelimit';

const t0 = new Date('2026-12-16T12:00:00.000Z');
const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

describe('createRateLimiter — fixed window', () => {
	it('allows up to the limit and refuses the next request', () => {
		const rl = createRateLimiter({ limit: 3, windowMs: 60_000 });
		expect(rl.hit('k', t0).allowed).toBe(true);
		expect(rl.hit('k', t0).allowed).toBe(true);
		expect(rl.hit('k', t0).allowed).toBe(true);
		const fourth = rl.hit('k', t0);
		expect(fourth.allowed).toBe(false);
		expect(fourth.retryAfterSecs).toBeGreaterThan(0);
	});

	it('reports how many requests remain', () => {
		const rl = createRateLimiter({ limit: 3, windowMs: 60_000 });
		expect(rl.hit('k', t0).remaining).toBe(2);
		expect(rl.hit('k', t0).remaining).toBe(1);
		expect(rl.hit('k', t0).remaining).toBe(0);
	});

	it('starts a fresh window once the old one elapses', () => {
		const rl = createRateLimiter({ limit: 2, windowMs: 60_000 });
		rl.hit('k', t0);
		rl.hit('k', t0);
		expect(rl.hit('k', at(30)).allowed).toBe(false);
		expect(rl.hit('k', at(61)).allowed).toBe(true);
	});

	it('keeps keys independent', () => {
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000 });
		expect(rl.hit('a', t0).allowed).toBe(true);
		expect(rl.hit('a', t0).allowed).toBe(false);
		expect(rl.hit('b', t0).allowed).toBe(true);
	});

	it('check() reports state without consuming a request', () => {
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000 });
		expect(rl.check('k', t0).allowed).toBe(true);
		expect(rl.check('k', t0).allowed).toBe(true);
		expect(rl.hit('k', t0).allowed).toBe(true);
		expect(rl.check('k', t0).allowed).toBe(false);
	});

	it('reset() clears a key', () => {
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000 });
		rl.hit('k', t0);
		expect(rl.check('k', t0).allowed).toBe(false);
		rl.reset('k');
		expect(rl.check('k', t0).allowed).toBe(true);
	});
});

describe('createRateLimiter — blocking, and the bug this replaces', () => {
	it('holds a block for its FULL duration, past the end of the window', () => {
		// The defect in the old login limiter: a setTimeout armed on the FIRST
		// failure deleted the whole record when the 5-minute window elapsed, which
		// also deleted the 15-minute block set by the fifth failure. The documented
		// lockout therefore lasted at most 5 minutes from the first attempt.
		const rl = createRateLimiter({ limit: 5, windowMs: 300_000, blockMs: 900_000 });
		for (let i = 0; i < 5; i++) rl.hit('ip', t0);

		expect(rl.check('ip', at(299)).allowed).toBe(false); // inside the window
		expect(rl.check('ip', at(301)).allowed).toBe(false); // window gone, block stands
		expect(rl.check('ip', at(899)).allowed).toBe(false); // still blocked at 14m59s
		expect(rl.check('ip', at(901)).allowed).toBe(true); // released after 15 minutes
	});

	it('arms the block on the limit-th event so the NEXT one is refused', () => {
		const rl = createRateLimiter({ limit: 5, windowMs: 300_000, blockMs: 900_000 });
		for (let i = 0; i < 4; i++) expect(rl.hit('ip', t0).allowed).toBe(true);
		// The fifth is still allowed, but it arms the lockout.
		expect(rl.hit('ip', t0).allowed).toBe(true);
		expect(rl.check('ip', t0).allowed).toBe(false);
	});

	it('without blockMs, refusal lasts only to the end of the window', () => {
		const rl = createRateLimiter({ limit: 2, windowMs: 60_000 });
		rl.hit('k', t0);
		rl.hit('k', t0);
		expect(rl.check('k', at(59)).allowed).toBe(false);
		expect(rl.check('k', at(61)).allowed).toBe(true);
	});

	it('reports a retryAfter that shrinks as the block elapses', () => {
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000, blockMs: 120_000 });
		rl.hit('k', t0);
		const early = rl.check('k', at(10)).retryAfterSecs ?? 0;
		const late = rl.check('k', at(100)).retryAfterSecs ?? 0;
		expect(early).toBeGreaterThan(late);
		expect(late).toBeGreaterThan(0);
	});
});

describe('createRateLimiter — bounded memory', () => {
	it('does not grow without limit', () => {
		// The old map had no bound: any number of distinct IPs could grow it, which
		// is a memory-exhaustion vector on a public endpoint.
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000, maxEntries: 50 });
		for (let i = 0; i < 500; i++) rl.hit(`key-${i}`, t0);
		expect(rl.size()).toBeLessThanOrEqual(50);
	});

	it('evicts idle keys before a BLOCKED one', () => {
		// The property that matters: ordinary traffic must not be able to flush
		// somebody's lockout. limit 5 means a single request does not arm a block,
		// so the flood keys are merely idle and are the correct victims.
		const rl = createRateLimiter({ limit: 5, windowMs: 60_000, blockMs: 600_000, maxEntries: 10 });
		for (let i = 0; i < 5; i++) rl.hit('attacker', t0);
		expect(rl.check('attacker', t0).allowed).toBe(false);

		for (let i = 0; i < 200; i++) rl.hit(`flood-${i}`, at(1));

		expect(rl.size()).toBeLessThanOrEqual(10);
		expect(rl.check('attacker', at(2)).allowed).toBe(false);
	});

	it('under all-blocked pressure, evicts the block CLOSEST TO RELEASE', () => {
		// Honest statement of the fallback. When every tracked key is blocked,
		// something has to give, and the least enforcement is lost by dropping the
		// one about to expire anyway. The alternative — refusing to track new keys
		// while full — would leave new keys entirely unlimited, which is worse.
		// This matters less than it sounds for the API limiter, which is keyed by
		// API KEY id: an attacker cannot conjure keys to flood with.
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000, blockMs: 600_000, maxEntries: 3 });
		rl.hit('oldest', t0);
		rl.hit('middle', at(10));
		rl.hit('newest', at(20));
		rl.hit('fresh', at(30));

		expect(rl.size()).toBeLessThanOrEqual(3);
		// The oldest block was closest to expiring, so it was the one dropped.
		expect(rl.check('oldest', at(31)).allowed).toBe(true);
		expect(rl.check('middle', at(31)).allowed).toBe(false);
		expect(rl.check('newest', at(31)).allowed).toBe(false);
	});

	it('prune() drops entries that are neither counting nor blocked', () => {
		const rl = createRateLimiter({ limit: 5, windowMs: 60_000 });
		rl.hit('a', t0);
		rl.hit('b', t0);
		expect(rl.size()).toBe(2);
		expect(rl.prune(at(61))).toBe(2);
		expect(rl.size()).toBe(0);
	});

	it('prune() keeps a key that is still blocked', () => {
		const rl = createRateLimiter({ limit: 1, windowMs: 60_000, blockMs: 600_000 });
		rl.hit('blocked', t0);
		expect(rl.prune(at(61))).toBe(0);
		expect(rl.check('blocked', at(61)).allowed).toBe(false);
	});
});

describe('check() mid-window', () => {
	it('reports the remaining allowance without consuming any', () => {
		const rl = createRateLimiter({ limit: 3, windowMs: 60_000 });
		rl.hit('k', t0);
		const first = rl.check('k', at(1));
		expect(first.allowed).toBe(true);
		expect(first.remaining).toBe(2);
		// Still 2 — check() does not count.
		expect(rl.check('k', at(2)).remaining).toBe(2);
	});
});

describe('clientThrottleKey — the admin-lockout DoS this prevents', () => {
	const h = (entries: Record<string, string>) => new Headers(entries);

	it('prefers CF-Connecting-IP, which only Cloudflare can set here', () => {
		expect(
			clientThrottleKey(
				h({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }),
				'127.0.0.1'
			)
		).toBe('203.0.113.9');
	});

	it('falls back to the LAST X-Forwarded-For hop, the one nginx wrote', () => {
		// A client-supplied prefix cannot win: nginx appends $remote_addr last.
		expect(clientThrottleKey(h({ 'x-forwarded-for': 'spoofed, 198.51.100.4' }), '127.0.0.1')).toBe(
			'198.51.100.4'
		);
	});

	it('handles a single-hop X-Forwarded-For', () => {
		expect(clientThrottleKey(h({ 'x-forwarded-for': '198.51.100.7' }), '127.0.0.1')).toBe(
			'198.51.100.7'
		);
	});

	it('ignores an empty or whitespace-only header rather than keying on it', () => {
		expect(clientThrottleKey(h({ 'cf-connecting-ip': '   ' }), '10.0.0.5')).toBe('10.0.0.5');
		expect(clientThrottleKey(h({ 'x-forwarded-for': ' , ,' }), '10.0.0.5')).toBe('10.0.0.5');
	});

	it('falls back to the peer address when no proxy headers are present', () => {
		expect(clientThrottleKey(h({}), '203.0.113.1')).toBe('203.0.113.1');
	});

	it('gives DIFFERENT keys to different clients behind the same proxy', () => {
		// The whole point. Before this, both resolved to 127.0.0.1 and five wrong
		// passwords from anyone locked the real admin out for fifteen minutes.
		const attacker = clientThrottleKey(h({ 'cf-connecting-ip': '203.0.113.9' }), '127.0.0.1');
		const deborah = clientThrottleKey(h({ 'cf-connecting-ip': '198.51.100.2' }), '127.0.0.1');
		expect(attacker).not.toBe(deborah);

		const rl = createRateLimiter({ limit: 5, windowMs: 300_000, blockMs: 900_000 });
		for (let i = 0; i < 5; i++) rl.hit(attacker, t0);
		expect(rl.check(attacker, t0).allowed).toBe(false);
		expect(rl.check(deborah, t0).allowed).toBe(true);
	});
});

describe('looksLikeProxyAddress', () => {
	it('recognises the addresses that mean the bucket is global', () => {
		for (const a of [
			'127.0.0.1',
			'::1',
			'::ffff:127.0.0.1',
			'10.1.2.3',
			'192.168.1.1',
			'172.17.0.1'
		])
			expect(looksLikeProxyAddress(a)).toBe(true);
	});

	it('does not flag a real public address', () => {
		for (const a of ['203.0.113.9', '198.51.100.2', '8.8.8.8', '172.15.0.1', '172.32.0.1'])
			expect(looksLikeProxyAddress(a)).toBe(false);
	});
});
