"use strict";

const express = require("express");
const {
  findByRowId,
  insertRow,
  updateRow,
  logActivity,
} = require("../catalyst/datastore");
const { requireAuth, requireStaff, safeStr } = require("../utils/authUtils");
const { nowUtcForCatalyst } = require("../utils/dateUtils");
const {
  listSubscriptionAddons,
  basePlanAmountCents,
  recalculateSubscriptionAmount,
  previewTotals,
  schemaHint,
} = require("../services/subscriptionAddons");

const BILLING_TYPES = ["recurring", "once_off"];
const ITEM_TYPES = ["plan", "product", "custom"];

function createSubscriptionAddonsRouter() {
  const router = express.Router();

  router.get("/api/subscriptions/:id/addons", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const addons = await listSubscriptionAddons(req, sub.ROWID);
      const totals = await recalculateSubscriptionAmount(req, sub, addons);
      return res.json({
        ok: true,
        rows: addons,
        totals: {
          ...totals,
          current_amount_cents: Math.round(Number(sub.amount_cents) || 0),
        },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriptions/:id/addons/preview", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const draft = await buildAddonDraft(req, req.body || {});
      const addons = await listSubscriptionAddons(req, sub.ROWID);
      const base_cents = await basePlanAmountCents(req, sub);
      const preview = previewTotals({ base_cents, existingAddons: addons, draft });
      return res.json({
        ok: true,
        draft,
        preview,
        current_amount_cents: Math.round(Number(sub.amount_cents) || 0),
      });
    } catch (err) {
      const status = err.status || 500;
      return res.status(status).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriptions/:id/addons", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      if (String(sub.status || "").toLowerCase() === "cancelled") {
        return res.status(400).json({ ok: false, error: "Cannot add items to a cancelled subscription" });
      }

      const draft = await buildAddonDraft(req, req.body || {});
      // Omit removed_at until soft-remove — Catalyst rejects empty strings on DateTime.
      const row = await insertRow(req, "subscription_addons", {
        subscription_rowid: String(sub.ROWID),
        item_type: draft.item_type,
        plan_rowid: draft.plan_rowid,
        product_rowid: draft.product_rowid,
        name: draft.name,
        note: draft.note,
        quantity: draft.quantity,
        unit_amount_cents: draft.unit_amount_cents,
        line_amount_cents: draft.line_amount_cents,
        billing_type: draft.billing_type,
        status: "active",
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
      });

      const addons = await listSubscriptionAddons(req, sub.ROWID);
      const totals = await recalculateSubscriptionAmount(req, sub, addons);
      const subscription = await findByRowId(req, "subscriptions", sub.ROWID);

      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.addon.add",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Added ${draft.name} (${draft.billing_type}) +${draft.line_amount_cents}c to subscription`,
      });

      return res.status(201).json({
        ok: true,
        addon: row,
        rows: addons,
        totals,
        subscription,
      });
    } catch (err) {
      const status = err.status || 500;
      return res.status(status).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriptions/:id/addons/:addonId/remove", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const addon = await findByRowId(req, "subscription_addons", req.params.addonId);
      if (!addon || String(addon.subscription_rowid) !== String(sub.ROWID)) {
        return res.status(404).json({ ok: false, error: "Add-on not found on this subscription" });
      }
      if (String(addon.status || "").toLowerCase() === "removed") {
        return res.status(400).json({ ok: false, error: "This item was already removed" });
      }

      await updateRow(req, "subscription_addons", addon.ROWID, {
        status: "removed",
        removed_at: nowUtcForCatalyst(),
        removed_by: safeStr(req.user.email),
      });

      const addons = await listSubscriptionAddons(req, sub.ROWID);
      const totals = await recalculateSubscriptionAmount(req, sub, addons);
      const subscription = await findByRowId(req, "subscriptions", sub.ROWID);

      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.addon.remove",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Removed ${addon.name} from subscription (billing history kept)`,
      });

      return res.json({
        ok: true,
        addon: await findByRowId(req, "subscription_addons", addon.ROWID),
        rows: addons,
        totals,
        subscription,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

async function buildAddonDraft(req, body) {
  let item_type = safeStr(body.item_type).toLowerCase() || "plan";
  if (!ITEM_TYPES.includes(item_type)) {
    const err = new Error("item_type must be plan, product, or custom");
    err.status = 400;
    throw err;
  }

  const billing_type = safeStr(body.billing_type).toLowerCase() || "recurring";
  if (!BILLING_TYPES.includes(billing_type)) {
    const err = new Error("billing_type must be recurring or once_off");
    err.status = 400;
    throw err;
  }

  const quantity = Math.max(1, Math.round(Number(body.quantity) || 1));
  let plan_rowid = "";
  let product_rowid = "";
  let name = safeStr(body.name);
  let note = safeStr(body.note);
  let unit_amount_cents = Math.round(Number(body.unit_amount_cents) || 0);

  if (item_type === "plan") {
    plan_rowid = safeStr(body.plan_rowid);
    const plan = plan_rowid ? await findByRowId(req, "plans", plan_rowid) : null;
    if (!plan || String(plan.active) === "false" || plan.active === false) {
      const err = new Error("Choose an active plan to add");
      err.status = 400;
      throw err;
    }
    name = name || safeStr(plan.name);
    unit_amount_cents = unit_amount_cents > 0 ? unit_amount_cents : Math.round(Number(plan.amount_cents) || 0);
    product_rowid = safeStr(plan.product_rowid);
  } else if (item_type === "product") {
    product_rowid = safeStr(body.product_rowid);
    const product = product_rowid ? await findByRowId(req, "products", product_rowid) : null;
    if (!product || String(product.active) === "false" || product.active === false) {
      const err = new Error("Choose an active product to add");
      err.status = 400;
      throw err;
    }
    name = name || safeStr(product.name);
    if (unit_amount_cents < 1) {
      const err = new Error("Enter a unit price for this product or licence");
      err.status = 400;
      throw err;
    }
  } else {
    if (!name) {
      const err = new Error("Name is required for a custom add-on");
      err.status = 400;
      throw err;
    }
    if (unit_amount_cents < 1) {
      const err = new Error("Enter a unit price");
      err.status = 400;
      throw err;
    }
  }

  if (!name) {
    const err = new Error("Name is required");
    err.status = 400;
    throw err;
  }
  if (unit_amount_cents < 1) {
    const err = new Error("Unit price must be greater than zero");
    err.status = 400;
    throw err;
  }

  return {
    item_type,
    plan_rowid,
    product_rowid,
    name,
    note,
    quantity,
    unit_amount_cents,
    line_amount_cents: unit_amount_cents * quantity,
    billing_type,
  };
}

module.exports = { createSubscriptionAddonsRouter };
