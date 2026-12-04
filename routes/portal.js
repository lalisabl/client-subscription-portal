"use strict";

const express = require("express");
const { findByRowId, findMany, findOne, updateRow, escapeZcql } = require("../catalyst/datastore");
const { requireAuth, requireClientScope, isStaff, safeStr } = require("../utils/authUtils");
const { formatZAR } = require("../services/invoices");
const { generateSubscriptionManageLink } = require("../services/paystack");
const {
  cancelPaystackSubscriptionRemote,
  resolveAndPersistPaystackSubscriptionLink,
} = require("../services/paystackSubscriptions");
const { nowUtcForCatalyst } = require("../utils/dateUtils");
const { propertyFromBody } = require("../utils/clientProperty");
const { logActivity } = require("../catalyst/datastore");
const {
  listSubscriptionAddons,
  isActiveAddon,
} = require("../services/subscriptionAddons");

function createPortalRouter() {
  const router = express.Router();

  function clientId(req) {
    if (isStaff(req.user)) return safeStr(req.query.client_rowid || req.user.client_rowid);
    return safeStr(req.user.client_rowid);
  }

  router.get("/api/portal/me", requireAuth, requireClientScope, async (req, res) => {
    try {
      const id = clientId(req);
      if (!id) return res.status(400).json({ ok: false, error: "No client linked" });
      const client = await findByRowId(req, "clients", id);
      if (!client) return res.status(404).json({ ok: false, error: "Client not found" });
      return res.json({ ok: true, client });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  /** Client updates their own contact details. Login email stays with staff. */
  router.put("/api/portal/me", requireAuth, requireClientScope, async (req, res) => {
    try {
      const id = clientId(req);
      if (!id) return res.status(400).json({ ok: false, error: "No client linked" });
      const client = await findByRowId(req, "clients", id);
      if (!client) return res.status(404).json({ ok: false, error: "Client not found" });
      if (isStaff(req.user) && String(req.user.client_rowid || "") !== String(id)) {
        return res.status(403).json({ ok: false, error: "Use the staff client screen to edit this account" });
      }

      const body = req.body || {};
      const updates = {};
      ["name", "contact_person", "phone", "billing_address"].forEach((key) => {
        if (body[key] !== undefined) updates[key] = safeStr(body[key]);
      });
      if (client.client_type) {
        const property = propertyFromBody(
          { ...body, client_type: client.client_type },
          { required: true },
        );
        if (property.error) return res.status(400).json({ ok: false, error: property.error });
        Object.assign(updates, property.columns);
      }
      if (!updates.name && body.name !== undefined) {
        return res.status(400).json({ ok: false, error: "Name is required" });
      }
      if (Object.keys(updates).length) {
        await updateRow(req, "clients", id, updates);
      }
      if (updates.contact_person || updates.name) {
        const portalUser = await findOne(req, "users", `client_rowid='${escapeZcql(id)}' AND role='client'`);
        if (portalUser) {
          await updateRow(req, "users", portalUser.ROWID, {
            name: updates.contact_person || updates.name || portalUser.name,
          });
        }
      }
      return res.json({ ok: true, client: await findByRowId(req, "clients", id) });
    } catch (err) {
      const msg = String(err?.message || err);
      const error = /site_name|property_address|contact_role|client_type/i.test(msg)
        ? `${msg}. Add site_name, property_address, unit, and contact_role on the clients table from datastore-schema.md, then try again.`
        : msg;
      return res.status(500).json({ ok: false, error });
    }
  });

  router.get("/api/portal/subscriptions/:id", requireAuth, requireClientScope, async (req, res) => {
    try {
      const clientIdVal = clientId(req);
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      if (String(sub.client_rowid) !== String(clientIdVal)) {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const plan = sub.plan_rowid ? await findByRowId(req, "plans", sub.plan_rowid) : null;
      const client = await findByRowId(req, "clients", clientIdVal);
      const invoices = await findMany(
        req,
        "invoices",
        `subscription_rowid='${escapeZcql(req.params.id)}'`,
        "CREATEDTIME DESC",
        50,
        0,
      );
      let addons = [];
      try {
        const all = await listSubscriptionAddons(req, sub.ROWID);
        addons = all.filter(isActiveAddon);
      } catch (addonErr) {
        if (!/subscription_addons/i.test(String(addonErr?.message || addonErr))) throw addonErr;
      }
      let promotion = null;
      if (safeStr(sub.promotion_rowid)) {
        try {
          const { loadPromotion, publicPromotionPayload } = require("../services/promotions");
          const promo = await loadPromotion(req, sub.promotion_rowid);
          promotion = publicPromotionPayload(promo, plan) || {
            name: safeStr(sub.promotion_name),
            summary: safeStr(sub.promotion_name),
          };
        } catch {
          if (safeStr(sub.promotion_name)) {
            promotion = { name: safeStr(sub.promotion_name), summary: safeStr(sub.promotion_name) };
          }
        }
      } else if (safeStr(sub.promotion_name)) {
        promotion = { name: safeStr(sub.promotion_name), summary: safeStr(sub.promotion_name) };
      }
      return res.json({
        ok: true,
        subscription: {
          ...sub,
          plan,
          client: client ? { ROWID: client.ROWID, name: client.name, email: client.email } : null,
          amount_label: formatZAR(sub.amount_cents),
          promotion,
        },
        invoices,
        addons,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  /** Client cancels own subscription; disables Paystack recurring when linked. */
  router.post("/api/portal/subscriptions/:id/cancel", requireAuth, requireClientScope, async (req, res) => {
    try {
      const clientIdVal = clientId(req);
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      if (String(sub.client_rowid) !== String(clientIdVal)) {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      if (safeStr(sub.status).toLowerCase() === "cancelled") {
        return res.json({ ok: true, subscription: sub, paystack: { skipped: true, reason: "Already cancelled" } });
      }

      let paystack = { skipped: true };
      try {
        paystack = await cancelPaystackSubscriptionRemote(req, sub);
      } catch (psErr) {
        console.error("portal_paystack_cancel_failed", psErr);
        return res.status(502).json({
          ok: false,
          error: "We could not update your billing profile. Please try again or contact Manvic support.",
        });
      }

      await updateRow(req, "subscriptions", sub.ROWID, { status: "cancelled", updated_at: nowUtcForCatalyst() });
      await logActivity(req, {
        actor_type: "client",
        actor_email: safeStr(req.user.email),
        action: "subscription.cancel",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Client cancelled subscription ${sub.ROWID}`,
      });

      const updated = await findByRowId(req, "subscriptions", sub.ROWID);
      return res.json({ ok: true, subscription: updated, paystack });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.get("/api/portal/subscriptions", requireAuth, requireClientScope, async (req, res) => {
    try {
      const id = clientId(req);
      const rows = await findMany(
        req,
        "subscriptions",
        `client_rowid='${escapeZcql(id)}'`,
        "CREATEDTIME DESC",
        100,
        0
      );
      const { loadPromotion, publicPromotionPayload } = require("../services/promotions");
      const enriched = [];
      for (const sub of rows) {
        const plan = await findByRowId(req, "plans", sub.plan_rowid);
        let promotion = null;
        if (safeStr(sub.promotion_rowid)) {
          try {
            const promo = await loadPromotion(req, sub.promotion_rowid);
            promotion = publicPromotionPayload(promo, plan);
          } catch {
            promotion = null;
          }
        }
        if (!promotion && safeStr(sub.promotion_name)) {
          promotion = { name: safeStr(sub.promotion_name), summary: safeStr(sub.promotion_name) };
        }
        enriched.push({ ...sub, plan, amount_label: formatZAR(sub.amount_cents), promotion });
      }
      return res.json({ ok: true, rows: enriched });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  /** Client: Paystack hosted page to update card on a linked subscription. */
  router.post("/api/portal/payment/manage-link", requireAuth, requireClientScope, async (req, res) => {
    try {
      const clientIdVal = clientId(req);
      if (!clientIdVal) return res.status(400).json({ ok: false, error: "No client linked" });

      const requestedSubId = safeStr(req.body?.subscription_rowid);
      let sub = null;
      if (requestedSubId) {
        sub = await findByRowId(req, "subscriptions", requestedSubId);
        if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
        if (String(sub.client_rowid) !== String(clientIdVal)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      } else {
        const rows = await findMany(
          req,
          "subscriptions",
          `client_rowid='${escapeZcql(clientIdVal)}'`,
          "CREATEDTIME DESC",
          50,
          0,
        );
        const eligible = rows.filter((r) => {
          const st = safeStr(r.status).toLowerCase();
          return st !== "cancelled" && st !== "pending";
        });
        sub = eligible.find((r) => safeStr(r.paystack_subscription_code)) || eligible[0] || null;
      }

      if (!sub) {
        return res.status(404).json({
          ok: false,
          error: "No active subscription found. Complete your first payment from My Subscriptions first.",
        });
      }

      sub = await resolveAndPersistPaystackSubscriptionLink(req, sub);
      const psCode = safeStr(sub.paystack_subscription_code);
      if (!psCode) {
        return res.status(400).json({
          ok: false,
          error: "Recurring billing is not linked yet. Use Pay now on your subscription, then try again.",
        });
      }

      const link = await generateSubscriptionManageLink(psCode);
      await logActivity(req, {
        actor_type: isStaff(req.user) ? safeStr(req.user.role) : "client",
        actor_email: safeStr(req.user.email),
        action: "subscription.payment_manage_link",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Opened payment management for subscription ${sub.ROWID}`,
      });

      return res.json({
        ok: true,
        link,
        subscription_rowid: String(sub.ROWID),
        paystack_subscription_code: psCode,
      });
    } catch (err) {
      console.error("portal_payment_manage_link", err);
      return res.status(502).json({
        ok: false,
        error: "Could not open payment management. Please try again or contact Manvic support.",
      });
    }
  });

  router.get("/api/portal/invoices", requireAuth, requireClientScope, async (req, res) => {
    try {
      const id = clientId(req);
      const rows = await findMany(req, "invoices", `client_rowid='${escapeZcql(id)}'`, "CREATEDTIME DESC", 100, 0);
      return res.json({
        ok: true,
        rows: rows.map((inv) => ({ ...inv, total_label: formatZAR(inv.total_cents) })),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  return router;
}

module.exports = { createPortalRouter };
