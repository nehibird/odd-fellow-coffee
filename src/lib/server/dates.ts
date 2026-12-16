/**
 * Calendar-date arithmetic for subscription deliveries.
 *
 * Two rules this module exists to enforce:
 *
 * 1. A delivery date is a CALENDAR date in America/Chicago, never a UTC
 *    timestamp sliced with `.toISOString().split('T')[0]`. The VPS runs UTC, so
 *    an evening delivery in Tonkawa is already tomorrow in UTC — that off-by-one
 *    shipped twice in this project (the datasync cron, then the admin fulfil
 *    handler) and silently walks every subsequent delivery date forward.
 *
 * 2. Advancing a delivery is calendar arithmetic, not elapsed time. Adding
 *    7 * 24h of real time across a DST boundary lands on the wrong day; adding
 *    7 calendar days does not.
 *
 * `todayInChicago` is deliberately re-exported from `./reservations` rather than
 * reimplemented. There is exactly one America/Chicago offset parser in this
 * codebase and it stays that way.
 */
import { todayInChicago, parseCalendarDate } from './reservations';

export { todayInChicago };

const MS_PER_DAY = 86_400_000;

/**
 * Every frequency the checkout can actually produce. Keep in sync with
 * `VALID_FREQUENCIES` in `./validation.ts` and `FREQUENCY_MAP` in `./stripe.ts`.
 */
export const TWICE_WEEKLY = 'twice_weekly';
export const WEEKLY = 'weekly';
export const BIWEEKLY = 'biweekly';
export const MONTHLY = 'monthly';

/**
 * Twice-weekly delivers Monday and Friday — that is the literal promise on the
 * product card ("Twice Weekly (Mon & Fri)"), and Stripe bills it as a WEEKLY
 * charge at double quantity. 0 = Sunday.
 */
const TWICE_WEEKLY_DELIVERY_DAYS = { monday: 1, friday: 5 } as const;

function requireCalendarDate(dateStr: string): { y: number; m: number; d: number; utc: Date } {
	const parsed = parseCalendarDate(dateStr);
	if (!parsed) {
		// Throwing beats defaulting. A silently-wrong delivery date is the exact
		// failure mode this module exists to prevent.
		throw new Error(`Invalid calendar date: ${JSON.stringify(dateStr)}`);
	}
	return parsed;
}

/** `YYYY-MM-DD` of a Date, read in UTC. Only ever called on UTC-midnight instants. */
function formatCalendarDate(utc: Date): string {
	return utc.toISOString().split('T')[0];
}

/**
 * Add (or subtract, with a negative count) calendar days.
 *
 * Safe to do with millisecond arithmetic because the anchor is UTC midnight and
 * UTC has no DST — the same sum against a local-time Date would not be.
 */
export function addCalendarDays(dateStr: string, days: number): string {
	const { utc } = requireCalendarDate(dateStr);
	return formatCalendarDate(new Date(utc.getTime() + days * MS_PER_DAY));
}

/**
 * Add calendar months, clamping to the end of a shorter target month.
 *
 * Jan 31 + 1 month is Feb 28, not Mar 3. `Date.UTC` would roll over and skip a
 * delivery month outright.
 */
export function addCalendarMonths(dateStr: string, months: number): string {
	const { y, m, d } = requireCalendarDate(dateStr);
	const monthIndex = m - 1 + months;
	const year = y + Math.floor(monthIndex / 12);
	const month = ((monthIndex % 12) + 12) % 12;
	// Day 0 of the following month is the last day of this one.
	const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	return formatCalendarDate(new Date(Date.UTC(year, month, Math.min(d, lastDayOfMonth))));
}

/**
 * The calendar date on which a delivery made at `instant` actually happened,
 * from the roaster's point of view. This is the function the fulfil handler
 * needs instead of slicing an ISO string.
 */
export function deliveryDateFor(instant: Date): string {
	return todayInChicago(instant);
}

/**
 * The next Monday or Friday strictly after `fromDate`.
 *
 * Computed arithmetically rather than by scanning, so there is no unreachable
 * branch: every 7-day window contains both days, and `|| 7` turns "zero days
 * away" into "the same weekday next week" so the result is always in the future.
 */
export function nextTwiceWeeklyDate(fromDate: string): string {
	const { utc } = requireCalendarDate(fromDate);
	const day = utc.getUTCDay();
	const daysToMonday = (TWICE_WEEKLY_DELIVERY_DAYS.monday - day + 7) % 7 || 7;
	const daysToFriday = (TWICE_WEEKLY_DELIVERY_DAYS.friday - day + 7) % 7 || 7;
	return addCalendarDays(fromDate, Math.min(daysToMonday, daysToFriday));
}

/**
 * The next delivery date after `fromDate` for a subscription's frequency.
 *
 * `twice_weekly` has an explicit arm because it is a REAL, selectable frequency
 * (`ProductCard.svelte:225`, `validation.ts:54`, `stripe.ts:85`) that Stripe
 * bills WEEKLY at double quantity. Without this arm it fell through to the
 * monthly fallback, so a customer paying every week was scheduled a delivery
 * 30 days out — roughly eight paid-for deliveries never scheduled. The old
 * inline handler had the same hole; it is fixed here rather than ported.
 *
 * The fallback now covers only genuinely unknown values, and says so.
 */
export function nextDeliveryDate(fromDate: string, frequency: string | null | undefined): string {
	if (frequency === TWICE_WEEKLY) return nextTwiceWeeklyDate(fromDate);
	if (frequency === WEEKLY) return addCalendarDays(fromDate, 7);
	if (frequency === BIWEEKLY) return addCalendarDays(fromDate, 14);
	if (frequency !== MONTHLY) {
		console.error(
			`nextDeliveryDate: unknown frequency ${JSON.stringify(frequency)}; using monthly`
		);
	}
	return addCalendarMonths(fromDate, 1);
}

/**
 * The next date one BILLING cycle after `fromDate` — which is not always the next
 * delivery date.
 *
 * `twice_weekly` is why this function exists. Stripe bills it WEEKLY at double
 * quantity (`stripe.ts` FREQUENCY_MAP), while its DELIVERIES fall on the next
 * Monday or Friday. Advancing a skip by `nextDeliveryDate` would void a whole
 * week of billing and skip only one of that week's two deliveries, so the
 * customer still gets a delivery inside the cycle they were not charged for.
 *
 * Every other frequency has a billing interval equal to its delivery interval,
 * so for them this agrees with `nextDeliveryDate` exactly.
 */
export function nextBillingCycleDate(
	fromDate: string,
	frequency: string | null | undefined
): string {
	if (frequency === TWICE_WEEKLY || frequency === WEEKLY) return addCalendarDays(fromDate, 7);
	if (frequency === BIWEEKLY) return addCalendarDays(fromDate, 14);
	if (frequency !== MONTHLY) {
		console.error(
			`nextBillingCycleDate: unknown frequency ${JSON.stringify(frequency)}; using monthly`
		);
	}
	return addCalendarMonths(fromDate, 1);
}

/**
 * Whether a stored delivery date is already past in Chicago.
 *
 * A null or empty date is NOT overdue: an unscheduled subscription is not a
 * missed delivery, and reporting it as one would put a permanent false alarm in
 * the owner's digest.
 */
export function isBeforeTodayChicago(dateStr: string | null | undefined, now: Date): boolean {
	if (!dateStr) return false;
	return dateStr < todayInChicago(now);
}

/**
 * Human-readable delivery date for customer emails: "Tuesday, December 22".
 *
 * `timeZone: 'UTC'` is load-bearing. The anchor is UTC midnight, so formatting
 * it in the server's local zone — or in Chicago — renders the PREVIOUS day.
 */
export function formatDeliveryDate(dateStr: string): string {
	const { utc } = requireCalendarDate(dateStr);
	return new Intl.DateTimeFormat('en-US', {
		timeZone: 'UTC',
		weekday: 'long',
		month: 'long',
		day: 'numeric'
	}).format(utc);
}

/**
 * Same, with the year — for the owner's daily digest, which is an archive she
 * scrolls back through. A customer reading "your delivery is Tuesday, December
 * 22" does not need the year; a digest sitting in a mailbox two years later does.
 */
export function formatDigestDate(dateStr: string): string {
	const { utc } = requireCalendarDate(dateStr);
	return new Intl.DateTimeFormat('en-US', {
		timeZone: 'UTC',
		weekday: 'long',
		month: 'long',
		day: 'numeric',
		year: 'numeric'
	}).format(utc);
}
