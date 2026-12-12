const state = {
  mode: 'demo',
  currency: 'INR',
  priceSubunits: 9242,
  liveFx: true,
  razorpayKeyId: null,
  active: [],
  pendingDemoSlot: null,
};

const els = {
  modePill: document.getElementById('mode-pill'),
  subtitlePrice: document.getElementById('subtitle-price'),
  formPrice: document.getElementById('form-price'),
  modalPrice: document.getElementById('modal-price'),
  statTotal: document.getElementById('stat-total'),
  statRevenue: document.getElementById('stat-revenue'),
  bannerAlert: document.getElementById('banner-alert'),
  bannerAlertText: document.getElementById('banner-alert-text'),
  shareXBtn: document.getElementById('share-x-btn'),
  claimForm: document.getElementById('claim-form'),
  nameInput: document.getElementById('name-input'),
  charCount: document.getElementById('char-count'),
  prevName: document.getElementById('prev-name'),
  formError: document.getElementById('form-error'),
  submitBtn: document.getElementById('submit-btn'),
  activeGrid: document.getElementById('active-grid'),
  demoModal: document.getElementById('demo-modal'),
  demoSummary: document.getElementById('demo-summary'),
  demoCancelBtn: document.getElementById('demo-cancel-btn'),
  demoPayBtn: document.getElementById('demo-pay-btn'),
};

function formatMoney(subunits, currency = state.currency) {
  const major = subunits / 100;
  const isWhole = Number.isInteger(major);
  if (currency === 'INR') {
    return `₹${isWhole ? major : major.toFixed(2)}`;
  }
  if (currency === 'USD') {
    return `$${isWhole ? major : major.toFixed(2)}`;
  }
  return `${currency} ${major.toFixed(2)}`;
}

function formatDisplayPrice() {
  const native = formatMoney(state.priceSubunits, state.currency);
  return state.liveFx && state.currency === 'INR' ? `$1 (${native})` : native;
}

function loadRazorpaySdk() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('Failed to load Razorpay Checkout SDK'));
    document.head.appendChild(script);
  });
}

function updatePreview() {
  const name = els.nameInput.value.trim() || 'Your Name';
  els.prevName.textContent = name;
  els.charCount.textContent = `${els.nameInput.value.length} / 40`;
}

function buildSlotCard(slot, isLatest = false) {
  const card = document.createElement('article');
  card.className = isLatest ? 'slot-card is-latest' : 'slot-card';

  const nameEl = document.createElement('div');
  nameEl.className = 'slot-name';
  nameEl.textContent = slot.displayName;

  card.appendChild(nameEl);
  return card;
}

function renderBoard(data) {
  state.active = data.active || [];

  els.statTotal.textContent = String(data.stats?.activeCount || 0);
  els.statRevenue.textContent = formatMoney(
    data.stats?.totalRevenueSubunits ?? 0,
    data.currency || state.currency
  );

  els.activeGrid.innerHTML = '';
  if (state.active.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-board';
    empty.textContent = `No names yet — put yours on top for ${formatDisplayPrice()}!`;
    els.activeGrid.appendChild(empty);
  } else {
    state.active.forEach((slot, idx) => {
      els.activeGrid.appendChild(buildSlotCard(slot, idx === 0));
    });
  }
}

async function refreshSlots() {
  const res = await fetch('/api/slots');
  if (!res.ok) return;
  const data = await res.json();
  renderBoard(data);
}

function showSuccessBanner(slot) {
  els.bannerAlertText.textContent = `"${slot.displayName}" is now on top of The $1 Billboard!`;
  const tweetText = encodeURIComponent(
    `I just put my name ("${slot.displayName}") on top of The $1 Billboard!`
  );
  const pageUrl = encodeURIComponent(window.location.origin);
  els.shareXBtn.href = `https://twitter.com/intent/tweet?text=${tweetText}&url=${pageUrl}`;
  els.shareXBtn.classList.remove('hidden');
  els.bannerAlert.classList.remove('hidden');
}

async function openRazorpayCheckout(orderData) {
  await loadRazorpaySdk();

  const rzp = new window.Razorpay({
    key: orderData.keyId,
    amount: orderData.amount,
    currency: orderData.currency,
    name: 'The $1 Billboard',
    description: `Put "${orderData.slot.displayName}" on top`,
    order_id: orderData.orderId,
    notes: {
      slotId: orderData.slotId,
    },
    handler: async (response) => {
      const verifyRes = await fetch('/api/razorpay/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slotId: orderData.slotId,
          razorpay_order_id: response.razorpay_order_id,
          razorpay_payment_id: response.razorpay_payment_id,
          razorpay_signature: response.razorpay_signature,
        }),
      });
      const verified = await verifyRes.json();
      if (!verifyRes.ok) {
        els.formError.textContent = verified.error || 'Payment verification failed.';
        els.formError.classList.remove('hidden');
        return;
      }
      els.claimForm.reset();
      updatePreview();
      showSuccessBanner(verified.slot);
      await refreshSlots();
    },
    theme: {
      color: '#38bdf8',
    },
  });

  rzp.on('payment.failed', (resp) => {
    els.formError.textContent = resp?.error?.description || 'Payment failed. Please try again.';
    els.formError.classList.remove('hidden');
  });

  rzp.open();
}

async function init() {
  const cfgRes = await fetch('/api/config');
  if (cfgRes.ok) {
    const cfg = await cfgRes.json();
    state.mode = cfg.mode;
    state.currency = cfg.currency || 'INR';
    state.priceSubunits = cfg.priceSubunits ?? 9242;
    state.liveFx = Boolean(cfg.liveFx);
    state.razorpayKeyId = cfg.razorpayKeyId;

    const priceLabel = formatDisplayPrice();
    document.title = 'The $1 Billboard — Latest Name on Top';
    els.subtitlePrice.textContent = priceLabel;
    els.formPrice.textContent = priceLabel;
    els.modalPrice.textContent = priceLabel;
    els.submitBtn.textContent = `Put My Name on Top for ${priceLabel}`;
    els.demoPayBtn.textContent = `Pay ${priceLabel} (Demo)`;
    els.modePill.textContent =
      cfg.mode === 'razorpay'
        ? `Razorpay Live · ${priceLabel}`
        : `Demo Checkout Mode · ${priceLabel}`;
  }

  await refreshSlots();
  updatePreview();

  els.nameInput.addEventListener('input', updatePreview);

  els.claimForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.formError.classList.add('hidden');
    els.submitBtn.disabled = true;

    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: els.nameInput.value }),
      });
      const data = await res.json();
      if (!res.ok) {
        els.formError.textContent = data.error || 'Please enter a valid name.';
        els.formError.classList.remove('hidden');
        return;
      }

      if (data.mode === 'razorpay') {
        await openRazorpayCheckout(data);
        return;
      }

      state.pendingDemoSlot = data.slot;
      els.demoSummary.textContent = `Put "${data.slot.displayName}" on top of The $1 Billboard.`;
      els.demoModal.classList.remove('hidden');
    } catch (err) {
      els.formError.textContent = err?.message || 'Network error. Please try again.';
      els.formError.classList.remove('hidden');
    } finally {
      els.submitBtn.disabled = false;
    }
  });

  els.demoCancelBtn.addEventListener('click', () => {
    state.pendingDemoSlot = null;
    els.demoModal.classList.add('hidden');
  });

  els.demoPayBtn.addEventListener('click', async () => {
    if (!state.pendingDemoSlot) return;
    els.demoPayBtn.disabled = true;
    try {
      const res = await fetch('/api/demo/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: state.pendingDemoSlot.id }),
      });
      const data = await res.json();
      if (res.ok && data.slot) {
        els.demoModal.classList.add('hidden');
        els.claimForm.reset();
        updatePreview();
        showSuccessBanner(data.slot);
        await refreshSlots();
      }
    } finally {
      els.demoPayBtn.disabled = false;
      state.pendingDemoSlot = null;
    }
  });
}

init();
