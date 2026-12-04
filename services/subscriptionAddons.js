"use strict";

const {
  findByRowId,
  findMany,
  updateRow,
  escapeZcql,
} = require("../catalyst/datastore");
const { nowUtcForCatalyst } = require("../utils/dateUtils");

function isActiveAddon(row) {
  return String(row?.status || "active").toLowerCase() !== "removed";
}

function isRecurringAddon(row) {
  return String(row?.billing_type || "recurring").toLowerCase() !== "once_off";
}

async function listSubscriptionAddons(req, subscriptionRowId, { includeRemoved = true } = {}) {
  const rows = await findMany(
    req,
    "subscription_addons",
    `subscription_rowid='${escapeZcql(subscriptionRowId)}'`,
    "CREATEDTIME DESC",
    200,
    0,
  );
  if (includeRemoved) return rows;
  return rows.filter(isActiveAddon);
}

function sumRecurringAddonsCents(addons) {
  return (addons || [])
    .filter((row) => isActiveAddon(row) && isRecurringAddon(row))
    .reduce((sum, row) => sum + Math.round(Number(row.line_amount_cents) || 0), 0);
}

function sumOnceOffActiveCents(addons) {
  return (addons || [])
    .filter((row) => isActiveAddon(row) && !isRecurringAddon(row))
    .reduce((sum, row) => sum + Math.round(Number(row.line_amount_cents) || 0), 0);
}

async function basePlanAmountCents(req, sub) {
  const plan = sub?.plan_rowid ? await findByRowId(req, "plans", sub.plan_rowid) : null;
  if (plan) return Math.round(Number(plan.amount_cents) || 0);
  return Math.round(Number(sub?.amount_cents) || 0);
}

async function recalculateSubscriptionAmount(req, sub, addons) {
  const list = addons || (await listSubscriptionAddons(req, sub.ROWID));
  const base_cents = await basePlanAmountCents(req, sub);
  const addons_recurring_cents = sumRecurringAddonsCents(list);
  const amount_cents = base_cents + addons_recurring_cents;
  if (Math.round(Number(sub.amount_cents) || 0) !== amount_cents) {
    await updateRow(req, "subscriptions", sub.ROWID, {
      amount_cents,
      updated_at: nowUtcForCatalyst(),
    });
  }
  return {
    base_cents,
    addons_recurring_cents,
    addons_once_off_cents: sumOnceOffActiveCents(list),
    amount_cents,
  };
}

function previewTotals({ base_cents, existingAddons, draft }) {
  const active = (existingAddons || []).filter(isActiveAddon);
  let recurring = sumRecurringAddonsCents(active);
  let onceOff = sumOnceOffActiveCents(active);
  const line = Math.round(Number(draft?.line_amount_cents) || 0);
  const billing = String(draft?.billing_type || "recurring").toLowerCase();
  if (billing === "once_off") onceOff += line;
  else recurring += line;
  const base = Math.round(Number(base_cents) || 0);
  return {
    base_cents: base,
    addons_recurring_cents: recurring,
    addons_once_off_cents: onceOff,
    additional_cents: line,
    new_recurring_total_cents: base + recurring,
  };
}

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/subscription_addons/i.test(msg)) {
    return `${msg}. Add the subscription_addons table from datastore-schema.md, then try again.`;
  }
  return msg;
}

module.exports = {
  listSubscriptionAddons,
  sumRecurringAddonsCents,
  sumOnceOffActiveCents,
  basePlanAmountCents,
  recalculateSubscriptionAmount,
  previewTotals,
  isActiveAddon,
  isRecurringAddon,
  schemaHint,
};
