'use strict';
// Simulated payment gateway for local demos and tests.
const crypto = require('crypto');
const { verifySignature } = require('../middleware');

function createMockProvider({ config, log = console }) {
  return {
    name: 'mock',

    async createOrder() {
      return { providerOrderId: `pay_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}` };
    },

    /** What the browser needs to start paying. */
    clientConfig: ({ providerOrderId, amount }) => ({ provider: 'mock', paymentId: providerOrderId, amount }),

    verifyWebhook: (rawBody, headers) => verifySignature(config.paymentWebhookSecret, rawBody, headers['x-signature']),

    parseWebhook(body) {
      if (!body || !body.eventId || !body.paymentId || !body.status) return null;
      return { eventId: body.eventId, orderId: body.paymentId, providerPaymentId: body.paymentId,
        status: body.status === 'success' ? 'success' : 'failed' };
    },

    async refund({ providerPaymentId, amount }) {
      log.log(`[gateway:mock] refund issued for ${providerPaymentId}: ₹${amount}`);
      return { ok: true };
    },
  };
}

module.exports = { createMockProvider };
