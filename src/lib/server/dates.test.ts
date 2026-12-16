import { describe, it, expect } from 'vitest';
import {
	addCalendarDays,
	addCalendarMonths,
	isBeforeTodayChicago,
	nextDeliveryDate,
	deliveryDateFor,
	formatDeliveryDate,
	formatDigestDate,
	nextTwiceWeeklyDate,
	todayInChicago,
	nextBillingCycleDate
} from './dates';

describe('addCalendarDays', () => {
	it('adds within a month', () => {
		expect(addCalendarDays('2026-12-15', 7)).toBe('2026-12-22');
	});

	it('rolls over a month boundary', () => {
		expect(addCalendarDays('2026-12-28', 7)).toBe('2027-01-04');
	});

	it('rolls over a year boundary', () => {
		expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
	});

	it('handles a leap day', () => {
		expect(addCalendarDays('2028-02-25', 7)).toBe('2028-03-03');
	});

	it('is unaffected by the spring-forward DST boundary', () => {
		// 2027-03-14 is the US DST transition. A calendar date plus one day is a
		// calendar operation, not an elapsed-time one: adding 24h of real time
		// across this boundary would land on the wrong day.
		expect(addCalendarDays('2027-03-13', 1)).toBe('2027-03-14');
		expect(addCalendarDays('2027-03-14', 1)).toBe('2027-03-15');
	});

	it('is unaffected by the fall-back DST boundary', () => {
		expect(addCalendarDays('2027-11-06', 1)).toBe('2027-11-07');
		expect(addCalendarDays('2027-11-07', 1)).toBe('2027-11-08');
	});

	it('subtracts with a negative count', () => {
		expect(addCalendarDays('2027-01-04', -7)).toBe('2026-12-28');
	});

	it('rejects a malformed date rather than guessing', () => {
		expect(() => addCalendarDays('not-a-date', 7)).toThrow();
		expect(() => addCalendarDays('2026-13-01', 7)).toThrow();
		expect(() => addCalendarDays('2026-02-30', 7)).toThrow();
	});
});

describe('addCalendarMonths', () => {
	it('adds a month', () => {
		expect(addCalendarMonths('2026-12-15', 1)).toBe('2027-01-15');
	});

	it('clamps to the end of a shorter month', () => {
		// Jan 31 + 1 month has no Feb 31. Rolling over to Mar 3 would silently
		// skip a delivery month.
		expect(addCalendarMonths('2027-01-31', 1)).toBe('2027-02-28');
		expect(addCalendarMonths('2028-01-31', 1)).toBe('2028-02-29');
	});

	it('rejects a malformed date', () => {
		expect(() => addCalendarMonths('2026-99-01', 1)).toThrow();
	});
});

describe('deliveryDateFor — the UTC off-by-one this project shipped twice', () => {
	it('records an evening CT delivery on the CT date, not the next UTC date', () => {
		// Caleb delivers 7pm CT on Dec 7. In UTC that instant is already Dec 8.
		// new Date().toISOString().split('T')[0] — what the admin fulfil handler
		// did — yields 2026-12-08 and shifts every subsequent delivery.
		const instant = new Date('2026-12-08T01:00:00.000Z');
		expect(instant.toISOString().split('T')[0]).toBe('2026-12-08'); // the bug
		expect(deliveryDateFor(instant)).toBe('2026-12-07'); // the fix
	});

	it('handles a midday CT delivery, where UTC agrees', () => {
		expect(deliveryDateFor(new Date('2026-12-07T18:00:00.000Z'))).toBe('2026-12-07');
	});

	it('handles the last minute of a CT day', () => {
		expect(deliveryDateFor(new Date('2026-12-08T05:59:00.000Z'))).toBe('2026-12-07');
		expect(deliveryDateFor(new Date('2026-12-08T06:00:00.000Z'))).toBe('2026-12-08');
	});

	it('handles CDT, where the offset is five hours not six', () => {
		expect(deliveryDateFor(new Date('2026-07-08T04:59:00.000Z'))).toBe('2026-07-07');
		expect(deliveryDateFor(new Date('2026-07-08T05:00:00.000Z'))).toBe('2026-07-08');
	});
});

describe('nextDeliveryDate', () => {
	it('advances weekly by 7 days', () => {
		expect(nextDeliveryDate('2026-12-15', 'weekly')).toBe('2026-12-22');
	});

	it('advances biweekly by 14 days', () => {
		expect(nextDeliveryDate('2026-12-15', 'biweekly')).toBe('2026-12-29');
	});

	it('advances monthly by one month', () => {
		expect(nextDeliveryDate('2026-12-15', 'monthly')).toBe('2027-01-15');
	});

	it('treats an unknown frequency as monthly, matching the prior handler', () => {
		expect(nextDeliveryDate('2026-12-15', 'whenever')).toBe('2027-01-15');
		expect(nextDeliveryDate('2026-12-15', null)).toBe('2027-01-15');
	});

	it('reproduces the real correction made by hand for subscription 8', () => {
		// Delivered 2026-12-15, weekly -> 2026-12-22. Verified live.
		expect(nextDeliveryDate('2026-12-15', 'weekly')).toBe('2026-12-22');
	});
});

describe('isBeforeTodayChicago', () => {
	const now = new Date('2026-12-15T18:00:00.000Z'); // noon CT on the 15th

	it('is true for a past date', () => {
		expect(isBeforeTodayChicago('2026-12-02', now)).toBe(true);
	});

	it('is false for today', () => {
		expect(isBeforeTodayChicago('2026-12-15', now)).toBe(false);
	});

	it('is false for a future date', () => {
		expect(isBeforeTodayChicago('2026-12-22', now)).toBe(false);
	});

	it('is false for a null or empty date rather than treating it as overdue', () => {
		expect(isBeforeTodayChicago(null, now)).toBe(false);
		expect(isBeforeTodayChicago('', now)).toBe(false);
	});

	it('uses the CT date, not the UTC date, at the boundary', () => {
		// 00:30 UTC on the 16th is still 18:30 CT on the 15th.
		const lateUtc = new Date('2026-12-16T00:30:00.000Z');
		expect(isBeforeTodayChicago('2026-12-15', lateUtc)).toBe(false);
	});
});

describe('todayInChicago re-export', () => {
	it('is the same implementation used by the reservation cutoffs', () => {
		expect(todayInChicago(new Date('2026-12-08T01:00:00.000Z'))).toBe('2026-12-07');
	});
});

describe('formatDeliveryDate', () => {
	it('formats a delivery date for a customer email', () => {
		expect(formatDeliveryDate('2026-12-22')).toBe('Tuesday, December 22');
	});

	it('does not slip to the previous day when formatted', () => {
		// The anchor is UTC midnight; formatting in a negative-offset zone would
		// render the 21st.
		expect(formatDeliveryDate('2026-12-22')).toContain('22');
		expect(formatDeliveryDate('2027-01-01')).toBe('Friday, January 1');
	});

	it('rejects a malformed date', () => {
		expect(() => formatDeliveryDate('2026-02-30')).toThrow();
	});
});

describe('nextTwiceWeeklyDate — Mon & Fri, the literal promise on the product card', () => {
	it('goes Monday -> Friday', () => {
		expect(nextTwiceWeeklyDate('2026-12-14')).toBe('2026-12-18'); // Mon -> Fri
	});

	it('goes Friday -> Monday across the weekend', () => {
		expect(nextTwiceWeeklyDate('2026-12-18')).toBe('2026-12-21'); // Fri -> Mon
	});

	it('moves a midweek date to the coming Friday', () => {
		expect(nextTwiceWeeklyDate('2026-12-15')).toBe('2026-12-18'); // Tue -> Fri
		expect(nextTwiceWeeklyDate('2026-12-16')).toBe('2026-12-18'); // Wed -> Fri
	});

	it('moves a weekend date to the coming Monday', () => {
		expect(nextTwiceWeeklyDate('2026-12-19')).toBe('2026-12-21'); // Sat -> Mon
		expect(nextTwiceWeeklyDate('2026-12-20')).toBe('2026-12-21'); // Sun -> Mon
	});

	it('always lands strictly in the future, never on the same day', () => {
		for (const d of [
			'2026-12-14',
			'2026-12-15',
			'2026-12-16',
			'2026-12-17',
			'2026-12-18',
			'2026-12-19',
			'2026-12-20'
		]) {
			expect(nextTwiceWeeklyDate(d) > d).toBe(true);
		}
	});

	it('crosses a year boundary', () => {
		expect(nextTwiceWeeklyDate('2026-12-31')).toBe('2027-01-01'); // Thu -> Fri
	});
});

describe('nextDeliveryDate — twice_weekly regression', () => {
	it('does NOT schedule a weekly-billed customer a month out', () => {
		// The bug: twice_weekly matched neither arm and fell through to monthly, so
		// someone charged 2x every week was given a delivery 30 days later.
		expect(nextDeliveryDate('2026-12-15', 'twice_weekly')).not.toBe('2027-01-15');
		expect(nextDeliveryDate('2026-12-15', 'twice_weekly')).toBe('2026-12-18');
	});

	it('still handles monthly explicitly', () => {
		expect(nextDeliveryDate('2026-12-15', 'monthly')).toBe('2027-01-15');
	});
});

describe('formatDigestDate', () => {
	it('keeps the year, which the owner digest archive needs', () => {
		expect(formatDigestDate('2026-12-15')).toBe('Tuesday, December 15, 2026');
	});

	it('differs from the customer-facing format only by the year', () => {
		expect(formatDeliveryDate('2026-12-15')).toBe('Tuesday, December 15');
	});
});

describe('nextBillingCycleDate', () => {
	it('advances twice_weekly by a WEEK, not to the next delivery day', () => {
		// Stripe bills twice_weekly weekly at double quantity. Skipping one billing
		// cycle must skip BOTH of that week's deliveries, or the customer gets coffee
		// inside a cycle they were not charged for.
		expect(nextBillingCycleDate('2026-12-22', 'twice_weekly')).toBe('2026-12-29');
		// For contrast, the DELIVERY date moves only to the next Friday.
		expect(nextDeliveryDate('2026-12-22', 'twice_weekly')).toBe('2026-12-25');
	});

	it('agrees with nextDeliveryDate for every other frequency', () => {
		for (const freq of ['weekly', 'biweekly', 'monthly']) {
			expect(nextBillingCycleDate('2026-12-22', freq)).toBe(nextDeliveryDate('2026-12-22', freq));
		}
	});

	it('advances weekly by seven days', () => {
		expect(nextBillingCycleDate('2026-12-22', 'weekly')).toBe('2026-12-29');
	});

	it('advances biweekly by fourteen days', () => {
		expect(nextBillingCycleDate('2026-12-22', 'biweekly')).toBe('2027-01-05');
	});

	it('advances monthly by a calendar month', () => {
		expect(nextBillingCycleDate('2026-12-22', 'monthly')).toBe('2027-01-22');
	});

	it('falls back to monthly for an unknown frequency', () => {
		expect(nextBillingCycleDate('2026-12-22', 'whenever')).toBe('2027-01-22');
		expect(nextBillingCycleDate('2026-12-22', null)).toBe('2027-01-22');
	});
});
