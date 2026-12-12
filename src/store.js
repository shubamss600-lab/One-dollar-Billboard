import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_CURRENCY = 'INR';
export const DEFAULT_PRICE_SUBUNITS = 9242;

export function validateSlotInput(input) {
  const displayName = String(input?.displayName ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!displayName) {
    return { ok: false, error: 'Enter a name to display on the billboard (max 40 characters).' };
  }

  return {
    ok: true,
    data: { displayName },
  };
}

export class BillboardStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.currency = String(options.currency || DEFAULT_CURRENCY).toUpperCase();
    this.priceSubunits = Number(options.priceSubunits) || DEFAULT_PRICE_SUBUNITS;
    this.slots = [];
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.slots)) {
          this.slots = parsed.slots;
        }
      }
    } catch {
      this.slots = [];
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ slots: this.slots }, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  createPendingSlot(input, nowMs = Date.now(), pricing = {}) {
    const check = validateSlotInput(input);
    if (!check.ok) return check;

    const slotCurrency = String(pricing.currency || this.currency).toUpperCase();
    const quotedSubunits = Number(pricing.priceSubunits) || this.priceSubunits;

    const slot = {
      id: crypto.randomUUID(),
      displayName: check.data.displayName,
      status: 'pending', // 'pending' | 'active' | 'hidden'
      currency: slotCurrency,
      quotedSubunits,
      paidSubunits: 0,
      paymentRef: null,
      orderId: null,
      createdAt: nowMs,
      activatedAt: null,
    };

    this.slots.push(slot);
    this._save();
    return { ok: true, slot };
  }

  attachOrderId(slotId, orderId) {
    const slot = this.slots.find((s) => s.id === slotId);
    if (!slot) return null;
    slot.orderId = orderId;
    this._save();
    return slot;
  }

  findByOrderId(orderId) {
    return this.slots.find((s) => s.orderId === orderId) || null;
  }

  activateSlot(slotId, paymentRef, nowMs = Date.now()) {
    const slot = this.slots.find((s) => s.id === slotId);
    if (!slot) return { ok: false, error: 'Slot not found' };

    if (slot.activatedAt !== null) {
      return { ok: true, slot, alreadyActivated: true };
    }

    slot.status = 'active';
    slot.currency = slot.currency || this.currency;
    slot.paidSubunits = slot.quotedSubunits || this.priceSubunits;
    slot.paymentRef = String(paymentRef || 'manual');
    slot.activatedAt = nowMs;
    this._save();
    return { ok: true, slot, alreadyActivated: false };
  }

  setHidden(slotId, hidden) {
    const slot = this.slots.find((s) => s.id === slotId);
    if (!slot || slot.activatedAt === null) return null;
    slot.status = hidden ? 'hidden' : 'active';
    this._save();
    return slot;
  }

  listPublic(currentPricing = {}) {
    // Latest paid active name stays at index 0 (newest first) with no time limit
    const active = this.slots
      .filter((s) => s.activatedAt !== null && s.status === 'active')
      .sort((a, b) => b.activatedAt - a.activatedAt);

    const allPaid = this.slots.filter((s) => s.activatedAt !== null);
    const totalRevenueSubunits = allPaid.reduce(
      (sum, s) => sum + (s.paidSubunits ?? s.paidCents ?? 0),
      0
    );

    return {
      currency: currentPricing.currency || this.currency,
      priceSubunits: currentPricing.priceSubunits || this.priceSubunits,
      active,
      stats: {
        activeCount: active.length,
        totalPaidSlots: allPaid.length,
        totalRevenueSubunits,
      },
    };
  }

  listAdmin() {
    const allPaid = this.slots
      .filter((s) => s.activatedAt !== null)
      .sort((a, b) => b.activatedAt - a.activatedAt)
      .map((s) => ({
        ...s,
        isLive: s.status === 'active',
      }));
    const totalRevenueSubunits = allPaid.reduce(
      (sum, s) => sum + (s.paidSubunits ?? s.paidCents ?? 0),
      0
    );
    return {
      currency: this.currency,
      totalPaidSlots: allPaid.length,
      totalRevenueSubunits,
      slots: allPaid,
    };
  }
}
