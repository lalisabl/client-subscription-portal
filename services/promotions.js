"use strict";

const { findByRowId } = require("../catalyst/datastore");
const { safeStr } = require("../utils/authUtils");
const { todayYmdSa, nextRunFromFrequency, frequencyLabel } = require("../utils/dateUtils");
const { formatZAR } = require("./invoices");

function isTruthyActive(value) {
  return !(String(value) === "false" || value === false);
}

/** True when the offer is active and within optional starts_on / ends_on. */
function isPromotionCurrentlyValid(promo, onYmd = todayYmdSa()) {
  if (!promo || !isTruthyActive(promo.active)) return false;
  const day = safeStr(onYmd) || todayYmdSa();
  const starts = safeStr(promo.starts_on);
  const ends = safeStr(promo.ends_on);
  if (starts && day < starts) return false;
  if (ends && day > ends) return false;
  return true;
}

function promoType(promo) {
  return safeStr(promo?.promo_type).toLowerCase();
}

function freeCycles(promo) {
  return Math.max(0, Math.round(Number(promo?.free_cycles) || 0));
}

function tempAmountCents(promo) {
  return Math.max(0, Math.round(Number(promo?.temp_amount_cents) || 0));
}

function planAmountCents(planOrCents) {
  if (planOrCents == null) return 0;
  if (typeof planOrCents === "object") return Math.max(0, Math.round(Number(planOrCents.amount_cents) || 0));
  return Math.max(0, Math.round(Number(planOrCents) || 0));
}

/** Human-readable offer for clients and staff. */
function promotionSummary(promo, plan) {
  if (!promo) return "";
  const type = promoType(promo);
  const freq = frequencyLabel(plan?.frequency);
  if (type === "free_period") {
    const n = freeCycles(promo);
    if (n < 1) return safeStr(promo.name) || "Free period";
    return n === 1
      ? `First ${freq.toLowerCase()} billing cycle free`
      : `First ${n} ${freq.toLowerCase()} billing cycles free`;
  }
  if (type === "temp_price") {
    const temp = tempAmountCents(promo);
    const regular = planAmountCents(plan);
    if (temp > 0 && regular > 0 && temp < regular) {
      return `Introductory price ${formatZAR(temp)} (normally ${formatZAR(regular)}) / ${freq}`;
    }
    if (temp > 0) return `Promotional price ${formatZAR(temp)} / ${freq}`;
  }
  return safeStr(promo.name) || "Promotion";
}

/**
 * First-invoice / checkout amount when this offer is applied.
 * free_period → R0 for the opening cycle(s); temp_price → temporary amount.
 */
function openingChargeCents(promo, plan) {
  const regular = planAmountCents(plan);
  if (!isPromotionCurrentlyValid(promo)) return regular;
  const type = promoType(promo);
  if (type === "free_period" && freeCycles(promo) >= 1) return 0;
  if (type === "temp_price") {
    const temp = tempAmountCents(promo);
    return temp > 0 ? temp : regular;
  }
  return regular;
}

/**
 * Ongoing subscription.amount_cents after the offer is attached.
 * free_period keeps the plan price (next bills after free cycles).
 * temp_price stores the promotional price until staff clears / changes it.
 */
function subscriptionAmountCents(promo, plan) {
  const regular = planAmountCents(plan);
  if (!isPromotionCurrentlyValid(promo)) return regular;
  if (promoType(promo) === "temp_price") {
    const temp = tempAmountCents(promo);
    return temp > 0 ? temp : regular;
  }
  return regular;
}

/** Push next_run_date forward by free_cycles billing periods. */
function nextRunAfterFreeCycles(frequency, startYmd, cycles) {
  let cursor = safeStr(startYmd) || todayYmdSa();
  const n = Math.max(0, Math.round(Number(cycles) || 0));
  for (let i = 0; i < n; i += 1) {
    cursor = nextRunFromFrequency(frequency, cursor);
  }
  return cursor;
}

function publicPromotionPayload(promo, plan) {
  if (!promo || !isPromotionCurrentlyValid(promo)) return null;
  const type = promoType(promo);
  const regular = planAmountCents(plan);
  const opening = openingChargeCents(promo, plan);
  return {
    name: safeStr(promo.name),
    promo_type: type,
    free_cycles: freeCycles(promo),
    temp_amount_cents: tempAmountCents(promo),
    starts_on: safeStr(promo.starts_on),
    ends_on: safeStr(promo.ends_on),
    note: safeStr(promo.note),
    summary: promotionSummary(promo, plan),
    regular_amount_cents: regular,
    opening_amount_cents: opening,
    savings_cents: Math.max(0, regular - opening),
  };
}

async function loadPromotion(req, promotion_rowid) {
  const id = safeStr(promotion_rowid);
  if (!id) return null;
  return findByRowId(req, "promotions", id);
}

async function resolvePromotionForBilling(req, promotion_rowid, plan) {
  const id = safeStr(promotion_rowid);
  if (!id) {
    return {
      promotion_rowid: "",
      promotion_name: "",
      promo: null,
      amount_cents: planAmountCents(plan),
      opening_amount_cents: planAmountCents(plan),
      summary: "",
      public: null,
    };
  }
  const promo = await loadPromotion(req, id);
  if (!promo || !isPromotionCurrentlyValid(promo)) {
    const err = new Error("Choose an active promotion");
    err.status = 400;
    throw err;
  }
  return {
    promotion_rowid: String(promo.ROWID),
    promotion_name: safeStr(promo.name),
    promo,
    amount_cents: subscriptionAmountCents(promo, plan),
    opening_amount_cents: openingChargeCents(promo, plan),
    summary: promotionSummary(promo, plan),
    public: publicPromotionPayload(promo, plan),
  };
}

module.exports = {
  isPromotionCurrentlyValid,
  promotionSummary,
  openingChargeCents,
  subscriptionAmountCents,
  nextRunAfterFreeCycles,
  publicPromotionPayload,
  loadPromotion,
  resolvePromotionForBilling,
};
