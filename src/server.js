import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  BillboardStore,
  DEFAULT_CURRENCY,
  DEFAULT_PRICE_SUBUNITS,
} from './store.js';
import {
  createRazorpayOrder,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from './razorpay.js';
import { createUsdInrRateProvider } from './fx.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function safeTokenEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export function createBillboardServer(config = {}) {
  const dataPath = config.dataPath || path.join(ROOT_DIR, 'data', 'slots.json');
  const publicDir = config.publicDir || path.join(ROOT_DIR, 'public');
  const razorpayKeyId = config.razorpayKeyId ?? process.env.RAZORPAY_KEY_ID ?? '';
  const razorpayKeySecret = config.razorpayKeySecret ?? process.env.RAZORPAY_KEY_SECRET ?? '';
  const razorpayWebhookSecret =
    config.razorpayWebhookSecret ?? process.env.RAZORPAY_WEBHOOK_SECRET ?? '';
  const adminToken = config.adminToken ?? process.env.ADMIN_TOKEN ?? 'change-me-to-a-strong-secret';
  const currency = String(
    config.currency ?? process.env.SLOT_CURRENCY ?? DEFAULT_CURRENCY
  ).toUpperCase();
  const staticPriceSubunits = Number(
    config.priceSubunits ?? process.env.SLOT_PRICE_SUBUNITS ?? DEFAULT_PRICE_SUBUNITS
  );
  const liveUsdInr =
    config.liveUsdInr ??
    (process.env.LIVE_USD_INR !== undefined
      ? process.env.LIVE_USD_INR !== 'false'
      : currency === 'INR');

  const getUsdInrQuote = config.getUsdInrQuote || createUsdInrRateProvider();
  const store = new BillboardStore(dataPath, { currency, priceSubunits: staticPriceSubunits });
  const isRazorpayConfigured = Boolean(
    razorpayKeyId && razorpayKeyId.startsWith('rzp_') && razorpayKeySecret
  );

  async function resolveCurrentPricing() {
    if (currency === 'INR' && liveUsdInr) {
      const quote = await getUsdInrQuote();
      return {
        currency: 'INR',
        priceSubunits: quote.paise,
        liveFx: true,
        usdInrRate: quote.rate,
        fxSource: quote.source,
      };
    }
    return {
      currency,
      priceSubunits: staticPriceSubunits,
      liveFx: false,
      usdInrRate: null,
      fxSource: null,
    };
  }

  // Sliding-window rate limit per IP for checkout creation
  const rateBuckets = new Map();
  function allowCheckout(ip) {
    const now = Date.now();
    const recent = (rateBuckets.get(ip) || []).filter((ts) => now - ts < 60_000);
    if (recent.length >= 20) return false;
    recent.push(now);
    rateBuckets.set(ip, recent);
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/config') {
        const pricing = await resolveCurrentPricing();
        return sendJson(res, 200, {
          mode: isRazorpayConfigured ? 'razorpay' : 'demo',
          currency: pricing.currency,
          priceSubunits: pricing.priceSubunits,
          liveFx: pricing.liveFx,
          usdInrRate: pricing.usdInrRate,
          fxSource: pricing.fxSource,
          razorpayKeyId: isRazorpayConfigured ? razorpayKeyId : null,
        });
      }

      if (req.method === 'GET' && pathname === '/api/slots') {
        const pricing = await resolveCurrentPricing();
        return sendJson(res, 200, store.listPublic(pricing));
      }

      if (req.method === 'POST' && pathname === '/api/checkout') {
        const ip = req.socket?.remoteAddress || 'unknown';
        if (!allowCheckout(ip)) {
          return sendJson(res, 429, { error: 'Too many requests. Please wait a minute.' });
        }

        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON payload' });
        }

        const pricing = await resolveCurrentPricing();
        const created = store.createPendingSlot(body, Date.now(), pricing);
        if (!created.ok) {
          return sendJson(res, 400, { error: created.error });
        }

        if (isRazorpayConfigured) {
          const order = await createRazorpayOrder({
            keyId: razorpayKeyId,
            keySecret: razorpayKeySecret,
            amount: pricing.priceSubunits,
            currency: pricing.currency,
            receipt: `slot_${created.slot.id.slice(0, 28)}`,
            notes: {
              slotId: created.slot.id,
              displayName: created.slot.displayName,
            },
          });
          store.attachOrderId(created.slot.id, order.id);
          return sendJson(res, 200, {
            mode: 'razorpay',
            slotId: created.slot.id,
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            keyId: razorpayKeyId,
            slot: created.slot,
          });
        }

        return sendJson(res, 200, {
          mode: 'demo',
          slotId: created.slot.id,
          slot: created.slot,
        });
      }

      if (req.method === 'POST' && pathname === '/api/demo/complete') {
        if (isRazorpayConfigured) {
          return sendJson(res, 403, { error: 'Demo checkout is disabled when Razorpay is enabled.' });
        }
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON payload' });
        }
        const activated = store.activateSlot(body.slotId, `demo_${Date.now()}`);
        if (!activated.ok) {
          return sendJson(res, 404, { error: activated.error });
        }
        return sendJson(res, 200, { ok: true, slot: activated.slot });
      }

      if (req.method === 'POST' && pathname === '/api/razorpay/verify') {
        if (!isRazorpayConfigured) {
          return sendJson(res, 400, { error: 'Razorpay is not configured on the server.' });
        }
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON payload' });
        }

        const {
          slotId,
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
        } = body;

        const valid = verifyRazorpayPaymentSignature({
          orderId,
          paymentId,
          signature,
          keySecret: razorpayKeySecret,
        });
        if (!valid) {
          return sendJson(res, 400, { error: 'Invalid Razorpay payment signature.' });
        }

        const matchedSlot = store.findByOrderId(orderId);
        const targetId = matchedSlot?.id || slotId;
        if (!targetId || (matchedSlot && slotId && matchedSlot.id !== slotId)) {
          return sendJson(res, 404, { error: 'Order does not match a pending slot.' });
        }

        const activated = store.activateSlot(targetId, paymentId);
        if (!activated.ok) {
          return sendJson(res, 404, { error: activated.error });
        }
        return sendJson(res, 200, { ok: true, slot: activated.slot });
      }

      if (req.method === 'POST' && pathname === '/api/razorpay/webhook') {
        const rawBody = await readBody(req, 256 * 1024);
        if (!razorpayWebhookSecret) {
          return sendJson(res, 400, { error: 'Razorpay webhook secret not configured' });
        }
        const sig = req.headers['x-razorpay-signature'];
        if (!verifyRazorpayWebhookSignature(rawBody, sig, razorpayWebhookSecret)) {
          return sendJson(res, 400, { error: 'Invalid Razorpay webhook signature' });
        }

        const event = JSON.parse(rawBody);
        if (event.event === 'payment.captured' || event.event === 'order.paid') {
          const paymentEntity = event.payload?.payment?.entity;
          const orderEntity = event.payload?.order?.entity;
          const orderId = orderEntity?.id || paymentEntity?.order_id;
          const notesSlotId = paymentEntity?.notes?.slotId || orderEntity?.notes?.slotId;
          const slot = (orderId && store.findByOrderId(orderId)) || null;
          const slotId = slot?.id || notesSlotId;
          if (slotId) {
            store.activateSlot(slotId, paymentEntity?.id || orderId);
          }
        }
        return sendJson(res, 200, { received: true });
      }

      if (pathname.startsWith('/api/admin/')) {
        const token = req.headers['x-admin-token'];
        if (!safeTokenEqual(token, adminToken)) {
          return sendJson(res, 401, { error: 'Invalid admin token' });
        }
        if (req.method === 'GET' && pathname === '/api/admin/slots') {
          return sendJson(res, 200, store.listAdmin());
        }
        if (req.method === 'POST' && pathname === '/api/admin/moderate') {
          const raw = await readBody(req);
          const body = JSON.parse(raw || '{}');
          const updated = store.setHidden(body.slotId, Boolean(body.hidden));
          if (!updated) return sendJson(res, 404, { error: 'Paid slot not found' });
          return sendJson(res, 200, { ok: true, slot: updated });
        }
      }

      // Static file serving from public/
      if (req.method === 'GET') {
        let relPath = pathname;
        if (pathname === '/') relPath = '/index.html';
        else if (pathname === '/admin') relPath = '/admin.html';
        else if (pathname === '/policies') relPath = '/policies.html';

        const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
        const filePath = path.join(publicDir, safePath);
        if (filePath.startsWith(publicDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Internal server error' });
    }
  });

  return { server, store };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDotEnv(path.join(ROOT_DIR, '.env'));
  const port = Number(process.env.PORT) || 4174;
  const { server } = createBillboardServer();
  server.listen(port, () => {
    const hasRzp = process.env.RAZORPAY_KEY_ID?.startsWith('rzp_') && process.env.RAZORPAY_KEY_SECRET;
    const mode = hasRzp ? 'Razorpay Live/Test' : 'Demo Checkout';
    console.log(`The $1 Billboard listening on http://localhost:${port} (${mode})`);
  });
}
