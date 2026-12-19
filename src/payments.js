'use strict';
// Order + payment flow, independent of the gateway (see src/providers). What matters here is
// real regardless of provider: server-side price, signed + de-duplicated webhooks, and an
// automatic refund when money arrives after the hold expired.
const crypto = require('crypto');

function createPayments({ db, inventory, config, price, provider, notify = () => {}, log = console }) {
  const asClient = (o) => provider.clientConfig({ providerOrderId: o.payment_id, amount: o.amount });

  /** Create (or return the existing) pending order for a HELD reservation. */
  async function createOrder(reservation, sku) {
    const existing = await db.query(
      `SELECT id, payment_id, amount, status FROM orders
       WHERE reservation_id=$1 AND status='PENDING' LIMIT 1`, [reservation.id]);
    if (existing.rows[0]) {
      const o = existing.rows[0];
      return { orderId: o.id, paymentId: o.payment_id, amount: o.amount, status: o.status, client: asClient(o) };
    }
    const { providerOrderId } = await provider.createOrder({
      amount: price, reservationId: reservation.id, userId: reservation.userId });
    const orderId = crypto.randomUUID();
    await db.query(
      `INSERT INTO orders (id, reservation_id, user_id, sku, amount, payment_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,'PENDING')`,
      [orderId, reservation.id, reservation.userId, sku, price, providerOrderId]);
    const o = { payment_id: providerOrderId, amount: price };
    return { orderId, paymentId: providerOrderId, amount: price, status: 'PENDING', client: asClient(o) };
  }

  /**
   * Handle a gateway event ({eventId, orderId, providerPaymentId, status}).
   * Gateways deliver at-least-once => de-duplicate on eventId.
   */
  async function handleWebhook(evt) {
    try {
      await db.query('INSERT INTO webhook_events (event_id) VALUES ($1)', [evt.eventId]);
    } catch (e) {
      if (e.code === '23505') return 'DUPLICATE_EVENT'; // unique violation => already processed
      throw e;
    }
    try {
      return await processEvent(evt);
    } catch (e) {
      // We crashed half-way (Redis/Postgres blip). Forget that we saw this event, otherwise the
      // gateway's retry would be swallowed as a "duplicate" and a paid customer would never be
      // confirmed or refunded. Everything below is safe to run again.
      await db.query('DELETE FROM webhook_events WHERE event_id=$1', [evt.eventId]).catch(() => {});
      throw e;
    }
  }

  async function refundNow(order, orderId, providerPaymentId) {
    await db.query(`UPDATE orders SET status='REFUNDED', updated_at=now() WHERE id=$1`, [order.id]);
    try {
      await provider.refund({ providerPaymentId: providerPaymentId || orderId, orderId, amount: order.amount });
    } catch (e) {
      log.error(`[payments] REFUND FAILED for ${orderId}: ${e.message}  (needs manual refund)`);
    }
    notify(order.user_id, 'PAYMENT_REFUNDED', { orderId: order.id });
  }

  async function processEvent({ orderId, providerPaymentId, status }) {
    const { rows } = await db.query(
      'SELECT id, reservation_id, user_id, amount, status FROM orders WHERE payment_id=$1', [orderId]);
    const order = rows[0];
    if (!order) return 'UNKNOWN_PAYMENT';
    if (order.status === 'PAID' || order.status === 'REFUNDED') return 'ALREADY_FINAL';

    if (status !== 'success') {
      // keep the hold: the customer may retry payment until the TTL runs out
      await db.query(`UPDATE orders SET status='FAILED', updated_at=now() WHERE id=$1`, [order.id]);
      return 'PAYMENT_FAILED';
    }

    await db.query('UPDATE orders SET provider_payment_id=$2 WHERE id=$1', [order.id, providerPaymentId || orderId]);
    const outcome = await inventory.confirm(order.reservation_id);
    if (outcome === 'EXPIRED') {
      // Paid after the hold lapsed (and the unit may be gone): never keep money without a phone.
      await refundNow(order, orderId, providerPaymentId);
      return 'REFUNDED_LATE_PAYMENT';
    }
    try {
      await db.query(`UPDATE orders SET status='PAID', updated_at=now() WHERE id=$1`, [order.id]);
    } catch (e) {
      // A unique index allows ONE paid order per reservation. A second successful payment for
      // the same cart (e.g. a retried attempt that the gateway captured too) is refunded.
      if (e.code !== '23505') throw e;
      await refundNow(order, orderId, providerPaymentId);
      return 'REFUNDED_DUPLICATE_PAYMENT';
    }
    notify(order.user_id, 'PAID', { orderId: order.id, reservationId: order.reservation_id });
    return 'PAID';
  }

  return { createOrder, handleWebhook };
}

module.exports = { createPayments };
