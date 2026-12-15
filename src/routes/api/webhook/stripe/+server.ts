import { error, json } from '@sveltejs/kit';
import { stripe } from '$lib/server/stripe';
import { STRIPE_WEBHOOK_SECRET } from '$env/static/private';
import { getDb, getSettingOn, SETTINGS } from '$lib/server/db';
import {
	sendOrderConfirmation,
	sendOwnerOrderNotification,
	sendPaymentFailed,
	sendSubscriptionConfirmation,
	sendOwnerSubscriptionNotification,
	sendCancellationConfirmation,
	sendReservationConfirmation,
	sendOwnerReservationNotification
} from '$lib/server/email';
import {
	confirmReservation,
	getReservationBySession,
	releaseCapacity
} from '$lib/server/reservations';
import { getSetting } from '$lib/server/db';
import {
	subscriptionPeriodEnd,
	invoiceSubscriptionId,
	invoicePeriodEnd,
	claimEvent,
	completeEvent,
	releaseEvent,
	shouldSetNextDelivery
} from '$lib/server/stripeEvents';
import { todayInChicago, addCalendarDays, formatDeliveryDate } from '$lib/server/dates';

export async function POST({ request }) {
	const body = await request.text();
	const sig = request.headers.get('stripe-signature');

	if (!sig) throw error(400, 'Missing signature');

	let event;
	try {
		event = stripe.webhooks.constructEvent(body, sig, STRIPE_WEBHOOK_SECRET);
	} catch (err) {
		throw error(400, 'Invalid signature');
	}

	const db = getDb();

	// Claim this delivery by event id BEFORE running any handler.
	//
	// Stripe redelivers on any non-2xx and after its own retries, and these handlers
	// are not all idempotent — advancing a delivery date or sending a second
	// confirmation email for one payment is a real outcome. The claim is an atomic
	// INSERT OR IGNORE, so two concurrent deliveries cannot both win.
	if (claimEvent(db, event.id) === 'duplicate') {
		return json({ received: true, duplicate: true });
	}

	try {
		const response = await handleEvent(event, db);
		// Only a COMPLETED event suppresses a later retry. If the process dies
		// between the claim and this line, the claim is left 'in_progress' and
		// becomes reclaimable after STALE_CLAIM_MINUTES, so Stripe's retry still
		// gets through instead of being answered 200 and dropped.
		completeEvent(db, event.id);
		return response;
	} catch (err) {
		// Release the claim so Stripe's retry can have another go. Without this one
		// transient failure would drop a payment event permanently.
		releaseEvent(db, event.id);
		throw err;
	}
}

async function handleEvent(event: any, db: ReturnType<typeof getDb>) {
	if (event.type === 'checkout.session.completed') {
		const session = event.data.object as any;

		if (session.mode === 'subscription') {
			const productId = session.metadata?.product_id;
			const frequency = session.metadata?.frequency;
			const variant = session.metadata?.variant || null;
			const priceCents = session.metadata?.price_cents
				? Number(session.metadata.price_cents)
				: null;
			const subId = session.subscription;

			// Verify product_id references an actual product in our DB
			if (productId) {
				const product = db.prepare('SELECT id FROM products WHERE id = ?').get(Number(productId));
				if (!product) {
					console.error(`Webhook: product_id ${productId} not found, ignoring subscription`);
					return json({ received: true });
				}
			}

			if (subId) {
				const stripeSub = await stripe.subscriptions.retrieve(subId as string);

				// Extract shipping info — subscription mode uses metadata (not shipping_details)
				// because Stripe doesn't support shipping_address_collection for subscriptions
				let shippingName = session.metadata?.shipping_name || null;
				let shippingAddress = session.metadata?.shipping_address || null;
				// Fallback: also check shipping_details in case Stripe adds support
				if (!shippingAddress && session.shipping_details?.address) {
					const shipping = session.shipping_details;
					shippingName = shipping.name || '';
					shippingAddress = JSON.stringify({
						line1: shipping.address.line1,
						line2: shipping.address.line2 || '',
						city: shipping.address.city,
						state: shipping.address.state,
						postal_code: shipping.address.postal_code,
						country: shipping.address.country
					});
				}

				// First delivery is always ~1 week out (for roasting), regardless of frequency.
				// Computed as a CALENDAR date in Chicago: the container clock is UTC, so a
				// late-evening signup would otherwise be dated a day forward.
				const now = new Date();
				const nextDeliveryDateStr = addCalendarDays(todayInChicago(now), 7);

				db.prepare(
					`INSERT INTO subscriptions (stripe_subscription_id, customer_email, product_id, frequency, status, stripe_price_id, current_period_end, variant, price_cents, shipping_name, shipping_address, next_delivery_date)
					 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
				).run(
					stripeSub.id,
					session.customer_email,
					productId ? Number(productId) : null,
					frequency || null,
					stripeSub.status,
					stripeSub.items.data[0]?.price?.id || null,
					subscriptionPeriodEnd(stripeSub),
					variant,
					priceCents,
					shippingName,
					shippingAddress,
					nextDeliveryDateStr
				);

				// Send subscription confirmation email
				if (session.customer_email) {
					try {
						const product = productId
							? (db.prepare('SELECT name FROM products WHERE id = ?').get(Number(productId)) as any)
							: null;
						const productDisplayName = product?.name || 'Coffee Subscription';
						const shippingCents = session.metadata?.shipping_cents
							? Number(session.metadata.shipping_cents)
							: 0;
						const nextDeliveryFormatted = formatDeliveryDate(nextDeliveryDateStr);
						await sendSubscriptionConfirmation(
							session.customer_email,
							productDisplayName,
							variant || null,
							frequency || 'monthly',
							priceCents || 0,
							shippingCents,
							nextDeliveryFormatted
						);
					} catch (e) {
						console.error('Subscription confirmation email failed:', e);
					}

					// Send owner notification for new subscription
					try {
						const ownerEmail = getSetting('owner_notification_email');
						if (ownerEmail) {
							const product = productId
								? (db
										.prepare('SELECT name FROM products WHERE id = ?')
										.get(Number(productId)) as any)
								: null;
							const productDisplayName = product?.name || 'Coffee Subscription';
							let parsedAddr = null;
							if (shippingAddress) {
								try {
									parsedAddr = JSON.parse(shippingAddress);
								} catch {
									/* ignore */
								}
							}
							await sendOwnerSubscriptionNotification(
								ownerEmail,
								session.customer_email,
								productDisplayName,
								variant || null,
								frequency || 'monthly',
								priceCents || 0,
								shippingName,
								parsedAddr,
								formatDeliveryDate(nextDeliveryDateStr)
							);
						}
					} catch (e) {
						console.error('Owner subscription notification failed:', e);
					}
				}
			}
		} else if (getReservationBySession(db, session.id)) {
			// ---- Drink reservation ----
			//
			// This is the ONLY place a reservation becomes 'confirmed'. It is checked
			// before the generic order path because a drink reservation also has an
			// order row, and it needs the reservation emails rather than the
			// shipping-oriented order ones.
			const confirmed = confirmReservation(db, session.id);

			if (confirmed.outcome === 'already_confirmed') {
				// Duplicate delivery or a Stripe retry. Do not email twice.
				console.log(`Webhook: reservation for ${session.id} already confirmed, skipping`);
				return json({ received: true });
			}
			if (confirmed.outcome === 'not_found') {
				// getReservationBySession matched a moment ago, so this should be
				// unreachable. Log loudly rather than drop a paid event in silence.
				console.error(
					`CRITICAL: paid session ${session.id} matched a reservation that vanished before confirmation`
				);
				return json({ received: true });
			}
			if (confirmed.outcome === 'revived') {
				// The row had been cancelled or expired, yet Stripe says it was PAID.
				// Honour it, because the money is taken — but capacity may now be
				// over-committed and a human has to know.
				console.error(
					`CRITICAL: paid session ${session.id} revived a released reservation ` +
						`(id ${confirmed.row?.id}, ${confirmed.row?.reservation_date} ${confirmed.row?.time_slot}). ` +
						`Capacity may be over-committed for that slot.`
				);
			}

			db.prepare("UPDATE orders SET status = 'confirmed' WHERE stripe_session_id = ?").run(
				session.id
			);

			const row = getReservationBySession(db, session.id) as Record<string, any> | null;
			let drinks: { name: string; quantity: number }[] = [];
			try {
				const parsed = JSON.parse((row?.items as string) || '[]');
				if (Array.isArray(parsed)) {
					drinks = parsed.map((i: any) => ({
						name: String(i.name ?? 'Drink'),
						quantity: Number(i.quantity ?? 1)
					}));
				}
			} catch (e) {
				console.error('Reservation items were not parseable JSON:', e);
			}

			const details = {
				date: String(row?.reservation_date ?? ''),
				timeSlot: String(row?.time_slot ?? ''),
				drinks,
				totalCents: Number(row?.total_cents ?? 0),
				pickupLocation: (row?.pickup_location as string | null) ?? null
			};
			const customerEmail = String(row?.customer_email ?? session.customer_email ?? '');
			const customerName = String(row?.customer_name ?? '');

			// Email failures must never fail the webhook: Stripe would retry and the
			// reservation is already confirmed, so a retry can only cause confusion.
			if (customerEmail) {
				try {
					await sendReservationConfirmation(customerEmail, customerName, details);
				} catch (e) {
					console.error('Reservation confirmation email failed:', e);
				}
			}
			try {
				const ownerEmail = getSetting('owner_notification_email');
				if (ownerEmail) {
					await sendOwnerReservationNotification(
						ownerEmail,
						customerName,
						customerEmail,
						details,
						confirmed.outcome === 'revived'
					);
				}
			} catch (e) {
				console.error('Owner reservation notification failed:', e);
			}
		} else {
			// One-time payment — retrieve full session for shipping details
			const fullSession = (await stripe.checkout.sessions.retrieve(session.id, {
				expand: ['shipping_cost.shipping_rate']
			})) as any;
			const order = db
				.prepare('SELECT * FROM orders WHERE stripe_session_id = ?')
				.get(session.id) as any;
			if (order) {
				const customerEmail =
					session.customer_email ||
					session.customer_details?.email ||
					fullSession.customer_details?.email ||
					fullSession.customer_email ||
					order.customer_email;
				const customerName =
					fullSession.shipping_details?.name ||
					fullSession.customer_details?.name ||
					order.customer_name ||
					'';
				console.log('Webhook checkout.session.completed — email sources:', {
					'session.customer_email': session.customer_email,
					'session.customer_details?.email': session.customer_details?.email,
					'fullSession.customer_details?.email': fullSession.customer_details?.email,
					'fullSession.customer_email': fullSession.customer_email,
					'order.customer_email': order.customer_email,
					resolved: customerEmail
				});
				const shipping = fullSession.shipping_details;
				const shippingCost = fullSession.shipping_cost;
				if (shipping?.address) {
					const addr = JSON.stringify({
						line1: shipping.address.line1,
						line2: shipping.address.line2 || '',
						city: shipping.address.city,
						state: shipping.address.state,
						postal_code: shipping.address.postal_code,
						country: shipping.address.country
					});
					const rateName = (shippingCost?.shipping_rate as any)?.display_name || '';
					const shippingCents = shippingCost?.amount_total || 0;
					db.prepare(
						'UPDATE orders SET status = ?, customer_email = ?, customer_name = ?, shipping_name = ?, shipping_address = ?, shipping_method = ?, shipping_cents = ? WHERE id = ?'
					).run(
						'confirmed',
						customerEmail,
						customerName,
						shipping.name || '',
						addr,
						rateName,
						shippingCents,
						order.id
					);
				} else {
					db.prepare(
						'UPDATE orders SET status = ?, customer_email = ?, customer_name = ? WHERE id = ?'
					).run('confirmed', customerEmail, customerName, order.id);
				}
				// Decrement stock for tracked products + build enriched items for email
				let enrichedItems: {
					productId: number;
					name: string;
					quantity: number;
					price_cents: number;
					variant?: string;
				}[] = [];
				try {
					const orderItems = JSON.parse(order.items) as {
						productId: number;
						quantity: number;
						price_cents: number;
						variant?: string;
					}[];
					for (const item of orderItems) {
						const product = item.productId
							? (db.prepare('SELECT name FROM products WHERE id = ?').get(item.productId) as any)
							: null;
						enrichedItems.push({
							...item,
							name: product?.name || `Item #${item.productId}`
						});
						if (item.productId) {
							db.prepare(
								'UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND stock_quantity IS NOT NULL'
							).run(item.quantity || 1, item.productId);
						}
					}
				} catch (e) {
					console.error('Stock decrement failed:', e);
				}
				const orderData = {
					id: order.id,
					items: enrichedItems,
					totalCents: order.total_cents,
					shippingMethod: (shippingCost?.shipping_rate as any)?.display_name,
					shippingCents: shippingCost?.amount_total || 0,
					// Read per-order: the owner can correct it in admin settings with no deploy.
					pickupAddress: getSettingOn(db, SETTINGS.pickupAddress) || undefined,
					shippingAddress: shipping?.address
						? {
								line1: shipping.address.line1,
								line2: shipping.address.line2 || '',
								city: shipping.address.city,
								state: shipping.address.state,
								postal_code: shipping.address.postal_code
							}
						: undefined
				};
				try {
					await sendOrderConfirmation(customerEmail, customerName, orderData);
				} catch (e) {
					console.error('Email send failed:', e);
				}
				// Send owner notification
				try {
					const ownerEmail = getSetting('owner_notification_email');
					if (ownerEmail) {
						await sendOwnerOrderNotification(ownerEmail, customerName, customerEmail, orderData);
					}
				} catch (e) {
					console.error('Owner notification email failed:', e);
				}
			}
		}
	}

	if (event.type === 'checkout.session.expired') {
		// Release drop inventory for abandoned checkouts
		const session = event.data.object as any;

		// Release drink-slot capacity the same way. releaseCapacity only touches a
		// 'pending' row, so a late 'expired' event cannot cancel a reservation that
		// was already paid for, and calling it twice is a no-op.
		const released = releaseCapacity(db, session.id);
		if (released > 0) {
			db.prepare("UPDATE orders SET status = 'expired' WHERE stripe_session_id = ?").run(
				session.id
			);
			console.log(`Webhook: released drink capacity for abandoned session ${session.id}`);
		}
		const order = db
			.prepare("SELECT * FROM orders WHERE stripe_session_id = ? AND status = 'pending'")
			.get(session.id) as any;
		if (order?.drop_id) {
			try {
				const items = JSON.parse(order.items) as { dropItemId: number; quantity: number }[];
				const release = db.transaction(() => {
					for (const item of items) {
						if (item.dropItemId) {
							db.prepare(
								'UPDATE drop_items SET quantity_sold = MAX(0, quantity_sold - ?) WHERE id = ? AND drop_id = ?'
							).run(item.quantity, item.dropItemId, order.drop_id);
						}
					}
					// Reopen drop if it was marked sold_out
					db.prepare("UPDATE drops SET status = 'live' WHERE id = ? AND status = 'sold_out'").run(
						order.drop_id
					);
				});
				release();
			} catch (e) {
				console.error('Failed to release drop inventory:', e);
			}
			db.prepare("UPDATE orders SET status = 'expired' WHERE id = ?").run(order.id);
		}
	}

	if (event.type === 'customer.subscription.updated') {
		const sub = event.data.object as any;
		// On API version 2026-01-28.clover the period end lives on the subscription
		// ITEM. Reading the old top-level field yielded undefined, and
		// `new Date(undefined * 1000).toISOString()` throws RangeError — a 500 on
		// every delivery, retried for three days until Stripe disables the endpoint.
		// This is why the four subscription/invoice events could not just be enabled.
		const periodEnd = subscriptionPeriodEnd(sub);
		if (!periodEnd) {
			console.error(`customer.subscription.updated ${sub.id}: no readable period end`);
		}
		// COALESCE so an unreadable payload cannot blank a period end we already hold.
		db.prepare(
			`UPDATE subscriptions
			    SET status = ?,
			        current_period_end = COALESCE(?, current_period_end),
			        cancel_at_period_end = ?
			  WHERE stripe_subscription_id = ?`
		).run(sub.status, periodEnd, sub.cancel_at_period_end ? 1 : 0, sub.id);
	}

	// A renewal was paid.
	//
	// There was no handler for this at all, which is why every weekly charge after
	// the first was invisible to the app: `current_period_end` went stale, the owner
	// digest said nothing, and subscription 8 was charged three times while the site
	// still showed the delivery date set at signup.
	if (event.type === 'invoice.payment_succeeded') {
		const invoice = event.data.object as any;
		const subId = invoiceSubscriptionId(invoice);
		if (!subId) {
			console.error('invoice.payment_succeeded: no subscription id on invoice', invoice?.id);
		} else {
			const localSub = db
				.prepare('SELECT * FROM subscriptions WHERE stripe_subscription_id = ?')
				.get(subId) as any;
			if (!localSub) {
				console.error(`invoice.payment_succeeded: no local subscription for ${subId}`);
			} else {
				// Only FILL a missing delivery date; never move one that exists. A future
				// date means the bag has not been handed over yet — billing does not
				// deliver coffee, Caleb does — and a past date is a missed delivery that
				// must stay visible to the overdue digest.
				const nextDelivery = shouldSetNextDelivery(localSub.next_delivery_date)
					? addCalendarDays(todayInChicago(new Date()), 7)
					: localSub.next_delivery_date;
				// `AND status != 'canceled'` matters because Stripe does not guarantee
				// event ordering, and release-on-error makes a late retry more likely.
				// A payment_succeeded redelivered AFTER customer.subscription.deleted
				// would otherwise flip a cancelled subscription back to active, put it
				// back in the daily-digest query, and start mailing delivery reminders
				// to someone who already quit.
				db.prepare(
					`UPDATE subscriptions
					    SET status = 'active',
					        current_period_end = COALESCE(?, current_period_end),
					        next_delivery_date = ?
					  WHERE stripe_subscription_id = ?
					    AND status != 'canceled'`
				).run(invoicePeriodEnd(invoice), nextDelivery, subId);
			}
		}
	}

	if (event.type === 'customer.subscription.deleted') {
		const sub = event.data.object as any;
		db.prepare("UPDATE subscriptions SET status = 'canceled' WHERE stripe_subscription_id = ?").run(
			sub.id
		);

		// Send cancellation email to customer
		const localSub = db
			.prepare(
				'SELECT customer_email, product_id FROM subscriptions WHERE stripe_subscription_id = ?'
			)
			.get(sub.id) as any;
		if (localSub?.customer_email) {
			try {
				const product = localSub.product_id
					? (db.prepare('SELECT name FROM products WHERE id = ?').get(localSub.product_id) as any)
					: null;
				await sendCancellationConfirmation(
					localSub.customer_email,
					product?.name || 'Coffee Subscription'
				);
			} catch (e) {
				console.error('Cancellation email failed:', e);
			}
		}
	}

	if (event.type === 'invoice.payment_failed') {
		const invoice = event.data.object as any;
		// `invoice.subscription` moved under `parent.subscription_details` in clover.
		// Reading the old path returned undefined, the guard below fell through, and
		// the dunning email was never sent — a silent failure rather than a loud one.
		const subId = invoiceSubscriptionId(invoice);
		if (subId) {
			db.prepare(
				"UPDATE subscriptions SET status = 'past_due' WHERE stripe_subscription_id = ?"
			).run(subId);
			const localSub = db
				.prepare('SELECT customer_email FROM subscriptions WHERE stripe_subscription_id = ?')
				.get(subId) as any;
			if (localSub?.customer_email) {
				try {
					await sendPaymentFailed(localSub.customer_email, invoice.hosted_invoice_url || '');
				} catch (e) {
					console.error('Payment failed email error:', e);
				}
			}
		}
	}

	return json({ received: true });
}
