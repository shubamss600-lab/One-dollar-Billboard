import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BillboardStore, validateSlotInput } from '../src/store.js';
import {
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from '../src/razorpay.js';
import { createBillboardServer } from '../src/server.js';

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billboard-test-'));
  return path.join(dir, 'slots.json');
}

test('validateSlotInput enforces non-empty name and trims/caps at 40 chars', () => {
  assert.equal(validateSlotInput({ displayName: '   ' }).ok, false);
  const valid = validateSlotInput({ displayName: '  Aarav   Sharma  ' });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.displayName, 'Aarav Sharma');
  assert.equal(validateSlotInput({ displayName: 'A'.repeat(60) }).data.displayName.length, 40);
});

test('latest paid name stays on top with no expiration and idempotent activation', () => {
  const store = new BillboardStore(tmpDataFile(), {
    currency: 'USD',
    priceSubunits: 100,
  });
  const t0 = 1_700_000_000_000;

  const firstSlot = store.createPendingSlot({ displayName: 'First Name' }, t0);
  const secondSlot = store.createPendingSlot({ displayName: 'Latest Name' }, t0 + 1000);
  assert.equal(store.listPublic().active.length, 0);

  const act1 = store.activateSlot(firstSlot.slot.id, 'pay_1', t0 + 2000);
  assert.equal(act1.ok, true);
  assert.equal(act1.alreadyActivated, false);

  // Duplicate activation does not overwrite timestamp or double-count revenue
  const dup = store.activateSlot(firstSlot.slot.id, 'pay_1', t0 + 9000);
  assert.equal(dup.alreadyActivated, true);
  assert.equal(dup.slot.activatedAt, t0 + 2000);

  // Second name activated later appears first (on top), and first stays permanently
  store.activateSlot(secondSlot.slot.id, 'pay_2', t0 + 100_000_000);
  const list = store.listPublic();
  assert.equal(list.active.length, 2);
  assert.equal(list.active[0].displayName, 'Latest Name');
  assert.equal(list.active[1].displayName, 'First Name');
  assert.equal(list.stats.totalRevenueSubunits, 200);
});

test('Razorpay payment & webhook HMAC signature verification rejects tampering', () => {
  const secret = 'rzp_secret_test';
  const orderId = 'order_ABC123';
  const paymentId = 'pay_XYZ789';
  const validSig = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  assert.equal(
    verifyRazorpayPaymentSignature({ orderId, paymentId, signature: validSig, keySecret: secret }),
    true
  );
  assert.equal(
    verifyRazorpayPaymentSignature({
      orderId,
      paymentId: 'pay_TAMPERED',
      signature: validSig,
      keySecret: secret,
    }),
    false
  );

  const webhookSecret = 'whsec_rzp_test';
  const rawBody = JSON.stringify({ event: 'order.paid' });
  const whSig = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  assert.equal(verifyRazorpayWebhookSignature(rawBody, whSig, webhookSecret), true);
  assert.equal(verifyRazorpayWebhookSignature(rawBody + ' ', whSig, webhookSecret), false);
});

test('HTTP API verifies Razorpay payment signature and activates slot', async () => {
  const dataPath = tmpDataFile();
  const keySecret = 'rzp_test_secret_key';
  const webhookSecret = 'rzp_whsec_test';
  const { server, store } = createBillboardServer({
    dataPath,
    razorpayKeyId: 'rzp_test_12345',
    razorpayKeySecret: keySecret,
    razorpayWebhookSecret: webhookSecret,
    currency: 'USD',
    priceSubunits: 100,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cfg = await (await fetch(`${baseUrl}/api/config`)).json();
    assert.equal(cfg.mode, 'razorpay');
    assert.equal(cfg.currency, 'USD');
    assert.equal(cfg.priceSubunits, 100);

    const demoBlocked = await fetch(`${baseUrl}/api/demo/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotId: 'none' }),
    });
    assert.equal(demoBlocked.status, 403);

    const created = store.createPendingSlot({ displayName: 'Priya Nair' });
    const orderId = 'order_test_999';
    store.attachOrderId(created.slot.id, orderId);
    const paymentId = 'pay_test_888';
    const sig = crypto
      .createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    const badVerify = await fetch(`${baseUrl}/api/razorpay/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotId: created.slot.id,
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: '0'.repeat(64),
      }),
    });
    assert.equal(badVerify.status, 400);

    const okVerify = await fetch(`${baseUrl}/api/razorpay/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotId: created.slot.id,
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: sig,
      }),
    });
    assert.equal(okVerify.status, 200);

    const slots = await (await fetch(`${baseUrl}/api/slots`)).json();
    assert.equal(slots.active.length, 1);
    assert.equal(slots.active[0].displayName, 'Priya Nair');
    assert.equal(slots.stats.totalRevenueSubunits, 100);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HTTP API supports Demo Checkout with live USD->INR pricing and places latest name on top', async () => {
  const dataPath = tmpDataFile();
  const adminToken = 'super-secret-admin';
  const { server } = createBillboardServer({
    dataPath,
    razorpayKeyId: '',
    razorpayKeySecret: '',
    adminToken,
    currency: 'INR',
    liveUsdInr: true,
    getUsdInrQuote: async () => ({ rate: 92.5, paise: 9250, source: 'mock' }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cfg = await (await fetch(`${baseUrl}/api/config`)).json();
    assert.equal(cfg.currency, 'INR');
    assert.equal(cfg.priceSubunits, 9250);
    assert.equal(cfg.liveFx, true);

    for (const name of ['First Person', 'Second Person']) {
      const checkoutRes = await fetch(`${baseUrl}/api/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: name }),
      });
      const checkoutJson = await checkoutRes.json();
      await fetch(`${baseUrl}/api/demo/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: checkoutJson.slotId }),
      });
    }

    const after = await (await fetch(`${baseUrl}/api/slots`)).json();
    assert.equal(after.active.length, 2);
    assert.equal(after.active[0].displayName, 'Second Person');
    assert.equal(after.active[1].displayName, 'First Person');
    assert.equal(after.stats.totalRevenueSubunits, 18500);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
