'use strict';
// Razorpay adapter (INR). Written against Razorpay's public REST + webhook contract:
//   POST /v1/orders                      create an order (amount in paise)
//   POST /v1/payments/:id/refund         refund a captured payment
//   webhook header  X-Razorpay-Signature = hex HMAC-SHA256(rawBody, webhookSecret)
//   webhook events  payment.captured | order.paid  => success,  payment.failed => failed
// It is exercised by tests against a local fake of those endpoints. It has NOT been run
// against Razorpay's live/test servers (that needs your account keys).
const crypto = require('crypto');

function createRazorpayProvider({ config, log = console }) {
  const base = config.razorpayBaseUrl.replace(/\/$/, '');
  const auth = `Basic ${Buffer.from(`${config.razorpayKeyId}:${config.razorpayKeySecret}`).toString('base64')}`;

  async function call(path, body) {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`razorpay ${path} -> ${r.status} ${(json.error && json.error.description) || ''}`);
    return json;
  }

  return {
    name: 'razorpay',

    async createOrder({ amount, reservationId, userId }) {
      const o = await call('/v1/orders', {
        amount: amount * 100, currency: 'INR',
        receipt: String(reservationId).slice(0, 40),
        notes: { reservationId, userId },
      });
      return { providerOrderId: o.id };
    },

    clientConfig: ({ providerOrderId, amount }) => ({
      provider: 'razorpay', keyId: config.razorpayKeyId, orderId: providerOrderId,
      amount: amount * 100, currency: 'INR',
    }),

    verifyWebhook(rawBody, headers) {
      const sig = headers['x-razorpay-signature'];
      if (!sig || !rawBody) return false;
      const expected = crypto.createHmac('sha256', config.paymentWebhookSecret).update(rawBody).digest('hex');
      const a = Buffer.from(expected); const b = Buffer.from(String(sig));
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    },

    parseWebhook(body, headers) {
      const ev = body && body.event;
      const pay = body && body.payload && body.payload.payment && body.payload.payment.entity;
      if (!ev || !pay || !pay.order_id) return null;
      let status = 'ignore';
      if (ev === 'payment.captured' || ev === 'order.paid') status = 'success';
      else if (ev === 'payment.failed') status = 'failed';
      return {
        eventId: headers['x-razorpay-event-id'] || `${ev}:${pay.id}`,
        orderId: pay.order_id, providerPaymentId: pay.id, status,
      };
    },

    async refund({ providerPaymentId, amount }) {
      await call(`/v1/payments/${providerPaymentId}/refund`, { amount: amount * 100 });
      log.log(`[gateway:razorpay] refund requested for ${providerPaymentId}`);
      return { ok: true };
    },
  };
}

module.exports = { createRazorpayProvider };
