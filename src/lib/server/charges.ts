/**
 * The money path: invoices, off-session charges and refunds.
 *
 * NOTHING HERE EVER TOUCHES A CARD NUMBER. The API accepts a Stripe customer and
 * a payment-method ID; raw PAN, CVC and expiry are refused outright, at any depth
 * in the body, so the shop never becomes a system that handles card data and
 * never inherits the PCI scope that would come with it. `assertNoCardData` is the
 * first thing every action calls.
 *
 * THE CEILINGS ARE THE POINT OF THIS MODULE. A scoped key is a key somebody else
 * holds; the question is not whether it is used correctly but what it can do at
 * its worst. Two limits, both owner-only settings:
 *   - `max_charge_cents` — the most one charge may move ($200 by default).
 *   - `max_24h_cents`    — the most all charges may move in a rolling 24 hours
 *                          ($500 by default), counted across EVERY key, because
 *                          the limit protects the business and not a key.
 * Both fall back to the locked defaults when the setting is missing or corrupt.
 * The dangerous reading of an unreadable ceiling is "no ceiling", and this fails
 * the other way.
 *
 * ORDER OF OPERATIONS, and why: validate → ceilings → Stripe → record + audit in
 * ONE transaction. Stripe is never called until every local refusal has been
 * exhausted, so a refused request costs nothing and leaves no trace at the
 * provider. The record and its audit row commit together, because a charge that
 * cannot be attributed is worse than one that failed.
 */

import type Database from 'better-sqlite3';
import { insertAuditRow } from './apiauth';
import { ValidationError } from './validators';
import {
	getIntSettingOn,
	SETTINGS,
	MAX_CHARGE_CENTS_DEFAULT,
	MAX_24H_CENTS_DEFAULT,
	MAX_24H_REFUND_CENTS_DEFAULT
} from './db';
import type { WriteMeta } from './catalog';

/** Carries an HTTP status and the offending field, like every other validator here. */
export class ChargeError extends ValidationError {}

/** The rolling window the 24-hour ceiling is measured over. */
const CEILING_WINDOW_HOURS = 24;

export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_STRIPE_ID_LENGTH = 255;

/**
 * Field names that mean someone is trying to send card data.
 *
 * Checked at EVERY depth and case-insensitively, because the shape a client
 * library actually produces is `{payment_method: {card: {number: …}}}` — a
 * top-level check would wave that straight through.
 *
 * `payment_method` itself is NOT here: as a string it is a Stripe token, which is
 * the whole point of tokenisation. Only a nested `card` object is refused.
 */
const CARD_DATA_FIELDS: ReadonlySet<string> = new Set([
	'card',
	'number',
	'card_number',
	'cardnumber',
	'cvc',
	'cvv',
	'security_code',
	'exp_month',
	'exp_year',
	'expiry',
	'exp'
]);

/** How deep to look. Deeper than any legitimate charge body, and bounded. */
const MAX_BODY_DEPTH = 8;

const CARD_DATA_MESSAGE =
	'Card details are never accepted by this API. Send a Stripe customer or payment-method ID instead.';

/** 13-19 digits, allowing the spaces and dashes people actually type. */
const PAN_SHAPED = /(?:\d[ -]?){13,19}/g;

/**
 * Whether a string contains something that passes the Luhn check at card length.
 *
 * A field-NAME check alone let a PAN through in free text: `description` accepts
 * 500 characters, was forwarded to Stripe, and was persisted in plaintext in
 * `api_charges.description`. The module's promise is that no card number is ever
 * handled here, and a promise enforced only for well-named fields is not one.
 *
 * Luhn as well as length, so a bare 16-digit order number is not refused; one
 * that also passes the card checksum is worth refusing even in the rare case it
 * is innocent.
 */
function looksLikeCardNumber(text: string): boolean {
	for (const match of text.matchAll(PAN_SHAPED)) {
		const digits = match[0].replace(/[^0-9]/g, '');
		if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return true;
	}
	return false;
}

function passesLuhn(digits: string): boolean {
	let sum = 0;
	let double = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let d = digits.charCodeAt(i) - 48;
		if (double) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
		double = !double;
	}
	return sum % 10 === 0;
}

export function assertNoCardData(value: unknown, depth = 0, path = 'body'): void {
	// REFUSES rather than returns. Stopping the walk at the depth limit meant a
	// `cvc` nested one level below it was simply never looked at — a guard that
	// silently gives up is worse than no guard, because it reads as protection.
	if (depth > MAX_BODY_DEPTH) {
		throw new ChargeError(422, path, 'Request body is nested more deeply than this API accepts.');
	}

	if (typeof value === 'string') {
		if (looksLikeCardNumber(value)) throw new ChargeError(422, path, CARD_DATA_MESSAGE);
		return;
	}
	if (value === null || typeof value !== 'object') return;

	if (Array.isArray(value)) {
		value.forEach((item, i) => assertNoCardData(item, depth + 1, `${path}[${i}]`));
		return;
	}

	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		if (CARD_DATA_FIELDS.has(key.toLowerCase())) {
			throw new ChargeError(422, key, CARD_DATA_MESSAGE);
		}
		assertNoCardData(child, depth + 1, key);
	}
}

/* ------------------------------------------------------------ ceilings -- */

/**
 * What the API has charged in the last 24 hours, across every key.
 *
 * Refunds are excluded deliberately. Netting them off would let a compromised key
 * charge, refund, and charge again without ever reaching the ceiling.
 */
export function recentChargeTotalCents(db: Database.Database, now: Date = new Date()): number {
	return totalSince(db, windowStart(now), false);
}

/** What the API has REFUNDED in the last 24 hours, across every key. */
export function recentRefundTotalCents(db: Database.Database, now: Date = new Date()): number {
	return totalSince(db, windowStart(now), true);
}

function windowStart(now: Date): string {
	return new Date(now.getTime() - CEILING_WINDOW_HOURS * 3_600_000)
		.toISOString()
		.slice(0, 19)
		.replace('T', ' ');
}

/**
 * `created_at >= ?` without wrapping the column in `datetime()`.
 *
 * SQLite stores CURRENT_TIMESTAMP as 'YYYY-MM-DD HH:MM:SS', which sorts
 * lexicographically, so a plain comparison is both correct and able to use
 * `idx_api_charges_created`. Wrapping the column in a function made that index
 * unusable and full-scanned the table on every charge.
 *
 * `stripe_status != 'failed'` excludes reservations the provider refused: no
 * money moved, so they must not consume the ceiling. They are kept, not deleted.
 */
function totalSince(db: Database.Database, since: string, refunds: boolean): number {
	const row = db
		.prepare(
			`SELECT COALESCE(SUM(amount_cents), 0) AS total
			   FROM api_charges
			  WHERE kind ${refunds ? '=' : '!='} 'refund'
			    AND stripe_status IS NOT 'failed'
			    AND created_at >= ?`
		)
		.get(since) as { total: number };
	return Number(row.total);
}

/** Both ceilings, plus the sanity of the amount itself. Throws, never returns a flag. */
export function assertWithinCeilings(
	db: Database.Database,
	amountCents: number,
	now: Date = new Date()
): void {
	if (!Number.isInteger(amountCents) || amountCents <= 0) {
		throw new ChargeError(422, 'amount_cents', 'amount_cents must be a positive whole number.');
	}

	const maxCharge = getIntSettingOn(db, SETTINGS.maxChargeCents, MAX_CHARGE_CENTS_DEFAULT);
	if (amountCents > maxCharge) {
		throw new ChargeError(
			422,
			'amount_cents',
			`${formatCents(amountCents)} exceeds the single-charge ceiling of ${formatCents(maxCharge)}.`
		);
	}

	const max24h = getIntSettingOn(db, SETTINGS.max24hCents, MAX_24H_CENTS_DEFAULT);
	const already = recentChargeTotalCents(db, now);
	if (already + amountCents > max24h) {
		throw new ChargeError(
			422,
			'amount_cents',
			`This charge would take the last 24 hours to ${formatCents(already + amountCents)}, over the ceiling of ${formatCents(max24h)}.`
		);
	}
}

/**
 * The rolling REFUND ceiling.
 *
 * A refund is not bound by the charge ceilings — blocking one would trap a
 * customer's money behind a limit meant to protect them — but it is not
 * unbounded either. With no limit at all a leaked `charges:refund` key could
 * issue refunds at the money-bucket rate (10/min, ~14,400/day) against any
 * payment in the account. The default is twice the charge ceiling, so a full
 * day's charges can always be refunded in full and then some.
 */
export function assertWithinRefundCeiling(
	db: Database.Database,
	amountCents: number,
	now: Date = new Date()
): void {
	// Zero is legitimate here: a full refund reserves at zero because the amount is
	// not known until the provider answers. The charge ceilings reject zero because
	// a zero-amount CHARGE is meaningless.
	if (!Number.isInteger(amountCents) || amountCents < 0) {
		throw new ChargeError(422, 'amount_cents', 'A refund amount must be a whole number of cents.');
	}
	const max = getIntSettingOn(db, SETTINGS.max24hRefundCents, MAX_24H_REFUND_CENTS_DEFAULT);
	const already = recentRefundTotalCents(db, now);
	if (already + amountCents > max) {
		throw new ChargeError(
			422,
			'amount_cents',
			`This refund would take the last 24 hours to ${formatCents(already + amountCents)}, over the refund ceiling of ${formatCents(max)}.`
		);
	}
}

function formatCents(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

/* -------------------------------------------------------------- client -- */

export interface InvoiceParams {
	customerId: string;
	amountCents: number;
	currency: string;
	description: string | null;
	idempotencyKey: string;
}

export interface OffSessionParams extends InvoiceParams {
	paymentMethodId: string;
}

export interface RefundParams {
	paymentIntentId: string;
	/** null means refund the whole thing. */
	amountCents: number | null;
	reason: string | null;
	idempotencyKey: string;
}

/**
 * The Stripe surface these actions need, as an interface.
 *
 * `stripe.ts` imports `$env/static/private`, which vitest cannot load, so a
 * module importing it directly would be untestable — unacceptable for the money
 * path. The route injects the real client; tests inject one that records calls.
 */
export interface ChargeClient {
	createInvoice(
		params: InvoiceParams
	): Promise<{ id: string; status: string; hostedUrl: string | null }>;
	createOffSessionPayment(params: OffSessionParams): Promise<{ id: string; status: string }>;
	refund(params: RefundParams): Promise<{ id: string; status: string; amountCents: number }>;
}

export interface ChargeContext {
	now: Date;
	client: ChargeClient;
	idempotencyKey: string;
	/**
	 * Stores the idempotent response. Called INSIDE the settle transaction so the
	 * charge record and the replayable response land together or not at all.
	 */
	completeKey?: (result: ChargeResult) => void;
}

export interface ChargeResult {
	kind: string;
	stripe_id: string;
	stripe_status: string;
	amount_cents: number;
	currency: string;
	hosted_url?: string | null;
}

/* ------------------------------------------------------------- shared -- */

function requireStripeId(body: Record<string, unknown>, field: string): string {
	const raw = body[field];
	if (typeof raw !== 'string' || raw.trim().length === 0) {
		throw new ChargeError(422, field, `${field} is required and must be a Stripe ID.`);
	}
	const value = raw.trim();
	if (value.length > MAX_STRIPE_ID_LENGTH) {
		throw new ChargeError(422, field, `${field} is too long to be a Stripe ID.`);
	}
	return value;
}

function optionalText(body: Record<string, unknown>, field: string): string | null {
	const raw = body[field];
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== 'string') {
		throw new ChargeError(422, field, `${field} must be a string.`);
	}
	const value = raw.trim();
	if (value.length === 0) return null;
	if (value.length > MAX_DESCRIPTION_LENGTH) {
		throw new ChargeError(
			422,
			field,
			`${field} must be at most ${MAX_DESCRIPTION_LENGTH} characters.`
		);
	}
	return value;
}

function requireAmount(body: Record<string, unknown>): number {
	const raw = body.amount_cents;
	if (typeof raw !== 'number' || !Number.isInteger(raw)) {
		throw new ChargeError(422, 'amount_cents', 'amount_cents must be a whole number of cents.');
	}
	return raw;
}

/**
 * The provider's failures, classified and stripped.
 *
 * Two distinctions the first version collapsed and should not have:
 *
 * - **A DECLINE is not an outage.** A `StripeCardError` mapped to 502
 *   `billing_unavailable` told the caller a transient fault had occurred and
 *   invited retries that can never succeed. A decline is 402: the request was
 *   understood, the card said no, and retrying it unchanged will say no again.
 * - **"Nothing was charged" is a claim we often cannot make.** A socket timeout
 *   on a confirmed PaymentIntent looks identical to a refusal from here. The
 *   message now says what is actually known — the request did not COMPLETE — and
 *   points at Stripe, because asserting the money is safe when it may not be is
 *   the more dangerous error.
 *
 * Either way the provider's own text is logged with the request id and never
 * returned: a Stripe message names customers, amounts and internal ids.
 */
interface ProviderErrorShape {
	type?: unknown;
	code?: unknown;
	decline_code?: unknown;
}

function isDecline(err: unknown): boolean {
	if (err === null || typeof err !== 'object') return false;
	const e = err as ProviderErrorShape;
	return (
		e.type === 'StripeCardError' || e.code === 'card_declined' || typeof e.decline_code === 'string'
	);
}

async function callProvider<T>(label: string, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (err) {
		console.error(`charge call ${label} failed:`, err);
		if (isDecline(err)) {
			throw new ChargeError(
				402,
				'provider',
				'The card was declined. Nothing was charged; retrying this request will not change that.'
			);
		}
		throw new ChargeError(
			502,
			'provider',
			'The payment provider did not complete the request. Check the charge in Stripe before retrying.'
		);
	}
}

interface ReservationInput {
	kind: string;
	amountCents: number;
	currency: string;
	customerRef: string | null;
	description: string | null;
	idempotencyKey: string;
}

/**
 * RESERVE the amount, atomically with the ceiling check, BEFORE calling Stripe.
 *
 * ⚠️ THIS IS THE CEILING. Reading the 24-hour total and then awaiting Stripe
 * before recording the row made every in-flight request see a denominator that
 * excluded all the others: five concurrent $200 charges all passed a $500 cap and
 * recorded $1,000, and at the money bucket's 10/min a single key could move about
 * $2,000 a minute past a $500/day limit. A check that each caller can satisfy
 * simultaneously is not a limit.
 *
 * The read and the insert are now in ONE transaction, so SQLite serialises them
 * and the second caller sees the first caller's reservation. The row goes in as
 * `pending` and is settled or failed afterwards.
 *
 * NO audit row here, deliberately: the reservation must survive an audit failure.
 * Previously the charge row and its audit shared a transaction, so a failed audit
 * rolled the charge away after Stripe had taken the money — the ceiling's
 * denominator went back to zero and the only trace was a console line.
 */
function reserveCharge(
	db: Database.Database,
	meta: WriteMeta,
	row: ReservationInput,
	now: Date,
	checkCeiling: (db: Database.Database, amountCents: number, now: Date) => void
): number {
	const reserve = db.transaction((): number => {
		checkCeiling(db, row.amountCents, now);
		const result = db
			.prepare(
				`INSERT INTO api_charges
				   (api_key_id, kind, amount_cents, currency, stripe_id, stripe_status,
				    customer_ref, description, request_id, idempotency_key)
				 VALUES (?,?,?,?,NULL,'pending',?,?,?,?)`
			)
			.run(
				meta.keyId,
				row.kind,
				row.amountCents,
				row.currency,
				row.customerRef,
				row.description,
				meta.requestId,
				row.idempotencyKey
			);
		return Number(result.lastInsertRowid);
	});
	return reserve();
}

/**
 * Mark a reservation the provider refused.
 *
 * Marked, never deleted — the attempt stays on the record — but excluded from the
 * ceiling, because no money moved. If even this write fails there is nothing
 * useful left to do but say so loudly in the log; the reservation then stands,
 * which errs toward a ceiling that is too tight rather than too loose.
 */
function failReservation(db: Database.Database, id: number): void {
	try {
		db.prepare("UPDATE api_charges SET stripe_status = 'failed' WHERE id = ?").run(id);
	} catch (err) {
		console.error(`could not release charge reservation ${id}:`, err);
	}
}

/**
 * Attach the provider's result to the reservation, write the audit row, and
 * store the idempotent response — all in ONE transaction.
 *
 * `completeKey` runs in here because storing it afterwards left a window where a
 * crash or a SQLITE_BUSY between the charge record and the key completion
 * stranded the claim with a NULL response: every retry then answered 409 "still
 * in progress" until the 7-day prune, so the caller could never learn the outcome
 * and could never reuse the key.
 */
function settleCharge(
	db: Database.Database,
	meta: WriteMeta,
	id: number,
	settled: { stripeId: string; stripeStatus: string; amountCents: number },
	completeKey?: () => void
): void {
	const write = db.transaction(() => {
		db.prepare(
			'UPDATE api_charges SET stripe_id = ?, stripe_status = ?, amount_cents = ? WHERE id = ?'
		).run(settled.stripeId, settled.stripeStatus, settled.amountCents, id);

		insertAuditRow(db, {
			keyId: meta.keyId,
			method: meta.method,
			path: meta.path,
			scopeUsed: meta.scopeUsed,
			targetTable: 'api_charges',
			targetId: id,
			requestId: meta.requestId,
			statusCode: 200,
			before: null,
			after: {
				amount_cents: settled.amountCents,
				stripe_id: settled.stripeId,
				stripe_status: settled.stripeStatus
			}
		});

		if (completeKey) completeKey();
	});

	try {
		write();
	} catch (err) {
		// The money HAS moved. Nothing below may swallow that, so it is logged
		// unconditionally and outside the transaction before the error propagates —
		// the reservation row still stands, still counts against the ceiling, and
		// still names the key and request that caused it.
		console.error(
			`CHARGE SETTLED AT PROVIDER BUT NOT RECORDED [${meta.requestId}] reservation=${id} stripe_id=${settled.stripeId} amount_cents=${settled.amountCents}:`,
			err
		);
		throw err;
	}
}

const DEFAULT_CURRENCY = 'usd';

/* ------------------------------------------------------------ invoice -- */

/**
 * Invoice an existing Stripe customer. The customer pays when they choose, from
 * a hosted page — no card is stored, presented or charged by us.
 */
export async function createInvoiceCharge(
	db: Database.Database,
	meta: WriteMeta,
	body: Record<string, unknown>,
	ctx: ChargeContext
): Promise<ChargeResult> {
	assertNoCardData(body);
	const customerId = requireStripeId(body, 'customer');
	const amountCents = requireAmount(body);
	const description = optionalText(body, 'description');

	const reservationId = reserveCharge(
		db,
		meta,
		{
			kind: 'invoice',
			amountCents,
			currency: DEFAULT_CURRENCY,
			customerRef: customerId,
			description,
			idempotencyKey: ctx.idempotencyKey
		},
		ctx.now,
		assertWithinCeilings
	);

	let invoice: { id: string; status: string; hostedUrl: string | null };
	try {
		invoice = await callProvider('createInvoice', () =>
			ctx.client.createInvoice({
				customerId,
				amountCents,
				currency: DEFAULT_CURRENCY,
				description,
				idempotencyKey: ctx.idempotencyKey
			})
		);
	} catch (err) {
		failReservation(db, reservationId);
		throw err;
	}

	const result: ChargeResult = {
		kind: 'invoice',
		stripe_id: invoice.id,
		stripe_status: invoice.status,
		amount_cents: amountCents,
		currency: DEFAULT_CURRENCY,
		hosted_url: invoice.hostedUrl
	};

	settleCharge(
		db,
		meta,
		reservationId,
		{ stripeId: invoice.id, stripeStatus: invoice.status, amountCents },
		ctx.completeKey && (() => ctx.completeKey!(result))
	);

	return result;
}

/* --------------------------------------------------------- off-session -- */

/**
 * Charge a stored card with nobody present.
 *
 * Behind its own scope, never granted by default. It is the highest
 * chargeback-risk operation in the system: it depends on a mandate the customer
 * agreed to at checkout, and if that mandate does not cover this charge the
 * customer's recourse is a dispute. `charges:create` deliberately does NOT imply
 * it — a delegate who can invoice still cannot reach into a saved card.
 */
export async function createOffSessionCharge(
	db: Database.Database,
	meta: WriteMeta,
	body: Record<string, unknown>,
	ctx: ChargeContext
): Promise<ChargeResult> {
	assertNoCardData(body);
	const customerId = requireStripeId(body, 'customer');
	const paymentMethodId = requireStripeId(body, 'payment_method');
	const amountCents = requireAmount(body);
	const description = optionalText(body, 'description');

	const reservationId = reserveCharge(
		db,
		meta,
		{
			kind: 'offsession',
			amountCents,
			currency: DEFAULT_CURRENCY,
			customerRef: customerId,
			description,
			idempotencyKey: ctx.idempotencyKey
		},
		ctx.now,
		assertWithinCeilings
	);

	let intent: { id: string; status: string };
	try {
		intent = await callProvider('createOffSessionPayment', () =>
			ctx.client.createOffSessionPayment({
				customerId,
				paymentMethodId,
				amountCents,
				currency: DEFAULT_CURRENCY,
				description,
				idempotencyKey: ctx.idempotencyKey
			})
		);
	} catch (err) {
		failReservation(db, reservationId);
		throw err;
	}

	const result: ChargeResult = {
		kind: 'offsession',
		stripe_id: intent.id,
		stripe_status: intent.status,
		amount_cents: amountCents,
		currency: DEFAULT_CURRENCY
	};

	settleCharge(
		db,
		meta,
		reservationId,
		{ stripeId: intent.id, stripeStatus: intent.status, amountCents },
		ctx.completeKey && (() => ctx.completeKey!(result))
	);

	return result;
}

/* ------------------------------------------------------------- refund -- */

/**
 * Refund a payment, in full by default.
 *
 * NOT bound by the charge ceilings: a refund returns money, and a ceiling that
 * blocked one would trap a customer's money behind a limit designed to protect
 * them. The amount recorded is what STRIPE says it refunded, not what the caller
 * asked for.
 */
export async function refundCharge(
	db: Database.Database,
	meta: WriteMeta,
	body: Record<string, unknown>,
	ctx: ChargeContext
): Promise<ChargeResult> {
	assertNoCardData(body);
	const paymentIntentId = requireStripeId(body, 'payment_intent');
	const reason = optionalText(body, 'reason');

	let amountCents: number | null = null;
	if (body.amount_cents !== undefined && body.amount_cents !== null) {
		amountCents = requireAmount(body);
		if (amountCents <= 0) {
			throw new ChargeError(422, 'amount_cents', 'A refund amount must be positive.');
		}
	}

	// A full refund's amount is not known until Stripe answers, so the reservation
	// is made at zero and corrected at settle time. The consequence is explicit: a
	// burst of simultaneous FULL refunds can overshoot the refund ceiling by the
	// sum of those in flight. Passing amount_cents makes the reservation exact, and
	// the API docs recommend it for that reason.
	const reservationId = reserveCharge(
		db,
		meta,
		{
			kind: 'refund',
			amountCents: amountCents ?? 0,
			currency: DEFAULT_CURRENCY,
			customerRef: paymentIntentId,
			description: reason,
			idempotencyKey: ctx.idempotencyKey
		},
		ctx.now,
		(d, amount, now) => assertWithinRefundCeiling(d, amount, now)
	);

	let refund: { id: string; status: string; amountCents: number };
	try {
		refund = await callProvider('refund', () =>
			ctx.client.refund({
				paymentIntentId,
				amountCents,
				reason,
				idempotencyKey: ctx.idempotencyKey
			})
		);
	} catch (err) {
		failReservation(db, reservationId);
		throw err;
	}

	const result: ChargeResult = {
		kind: 'refund',
		stripe_id: refund.id,
		stripe_status: refund.status,
		amount_cents: refund.amountCents,
		currency: DEFAULT_CURRENCY
	};

	settleCharge(
		db,
		meta,
		reservationId,
		{ stripeId: refund.id, stripeStatus: refund.status, amountCents: refund.amountCents },
		ctx.completeKey && (() => ctx.completeKey!(result))
	);

	return result;
}

/* ----------------------------------------------------------- registry -- */

/**
 * The only money actions the route will dispatch, and what each one costs.
 *
 * Every one is `money: true`, so they draw on the tight 10/min budget rather than
 * the ordinary 120/min one. No legitimate caller charges ten times a minute.
 */
export const CHARGE_ACTIONS = Object.freeze({
	invoice: Object.freeze({
		scope: 'charges:create',
		money: true,
		run: createInvoiceCharge
	}),
	offsession: Object.freeze({
		scope: 'charges:offsession',
		money: true,
		run: createOffSessionCharge
	}),
	refund: Object.freeze({
		scope: 'charges:refund',
		money: true,
		run: refundCharge
	})
});

export type ChargeAction = keyof typeof CHARGE_ACTIONS;

/** The action, or null — never a lookup on a raw URL segment. */
export function getChargeAction(name: string): (typeof CHARGE_ACTIONS)[ChargeAction] | null {
	return Object.prototype.hasOwnProperty.call(CHARGE_ACTIONS, name)
		? CHARGE_ACTIONS[name as ChargeAction]
		: null;
}
