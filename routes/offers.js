"use strict";

const express = require("express");
const {
  findByRowId,
  findMany,
  insertRow,
  updateRow,
  escapeZcql,
  logActivity,
} = require("../catalyst/datastore");
const { requireAuth, requireStaff, safeStr } = require("../utils/authUtils");
const { nowUtcForCatalyst, todayYmdSa } = require("../utils/dateUtils");
const { installerProfile } = require("./jobs");
const { resolvePromotionForBilling, nextRunAfterFreeCycles } = require("../services/promotions");
const { createInvoiceForSubscription, markInvoicePaid } = require("../services/invoices");

const PROMO_TYPES = ["free_period", "temp_price"];
const INCENTIVE_STATUSES = ["pending", "approved", "rejected"];

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/promotions|installer_incentives/i.test(msg)) {
    return `${msg}. Add the promotions and installer_incentives tables from datastore-schema.md, then try again.`;
  }
  return msg;
}

/** Resolve optional promotion_rowid into fields for subscriptions / subscriber links. */
async function resolvePromotionFields(req, promotion_rowid, plan = null) {
  const resolved = await resolvePromotionForBilling(req, promotion_rowid, plan);
  return {
    promotion_rowid: resolved.promotion_rowid,
    promotion_name: resolved.promotion_name,
    promo: resolved.promo,
    amount_cents: resolved.amount_cents,
    opening_amount_cents: resolved.opening_amount_cents,
    summary: resolved.summary,
    public: resolved.public,
  };
}

function createOffersRouter() {
  const router = express.Router();

  router.get("/api/promotions", requireAuth, requireStaff, async (req, res) => {
    try {
      const rows = await findMany(req, "promotions", "", "CREATEDTIME DESC", 200, 0);
      return res.json({ ok: true, rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/promotions", requireAuth, requireStaff, async (req, res) => {
    try {
      const name = safeStr(req.body?.name);
      const promo_type = safeStr(req.body?.promo_type).toLowerCase();
      const free_cycles = Math.max(0, Number(req.body?.free_cycles) || 0);
      const temp_amount_cents = Math.max(0, Math.round(Number(req.body?.temp_amount_cents) || 0));
      const starts_on = safeStr(req.body?.starts_on) || todayYmdSa();
      const ends_on = safeStr(req.body?.ends_on);
      const note = safeStr(req.body?.note);
      if (!name) return res.status(400).json({ ok: false, error: "Name is required" });
      if (!PROMO_TYPES.includes(promo_type)) {
        return res.status(400).json({ ok: false, error: "Choose free period or temporary price" });
      }
      if (promo_type === "free_period" && free_cycles < 1) {
        return res.status(400).json({ ok: false, error: "Free period needs at least one cycle" });
      }
      if (promo_type === "temp_price" && temp_amount_cents < 1) {
        return res.status(400).json({ ok: false, error: "Temporary price needs an amount in cents" });
      }
      const row = await insertRow(req, "promotions", {
        name,
        promo_type,
        free_cycles,
        temp_amount_cents,
        starts_on,
        ends_on,
        note,
        active: true,
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
      });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "promotion.create",
        entity_type: "promotion",
        entity_rowid: String(row.ROWID),
        summary: `Created promotion ${name}`,
      });
      return res.status(201).json({ ok: true, promotion: row });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.patch("/api/promotions/:id", requireAuth, requireStaff, async (req, res) => {
    try {
      const existing = await findByRowId(req, "promotions", req.params.id);
      if (!existing) return res.status(404).json({ ok: false, error: "Promotion not found" });

      const name = safeStr(req.body?.name);
      const promo_type = safeStr(req.body?.promo_type).toLowerCase();
      const free_cycles = Math.max(0, Number(req.body?.free_cycles) || 0);
      const temp_amount_cents = Math.max(0, Math.round(Number(req.body?.temp_amount_cents) || 0));
      const starts_on = safeStr(req.body?.starts_on) || todayYmdSa();
      const ends_on = safeStr(req.body?.ends_on);
      const note = safeStr(req.body?.note);
      if (!name) return res.status(400).json({ ok: false, error: "Name is required" });
      if (!PROMO_TYPES.includes(promo_type)) {
        return res.status(400).json({ ok: false, error: "Choose free period or temporary price" });
      }
      if (promo_type === "free_period" && free_cycles < 1) {
        return res.status(400).json({ ok: false, error: "Free period needs at least one cycle" });
      }
      if (promo_type === "temp_price" && temp_amount_cents < 1) {
        return res.status(400).json({ ok: false, error: "Temporary price needs an amount in cents" });
      }

      await updateRow(req, "promotions", existing.ROWID, {
        name,
        promo_type,
        free_cycles,
        temp_amount_cents,
        starts_on,
        ends_on,
        note,
      });
      const promotion = await findByRowId(req, "promotions", existing.ROWID);
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "promotion.update",
        entity_type: "promotion",
        entity_rowid: String(existing.ROWID),
        summary: `Updated promotion ${name}`,
      });
      return res.json({ ok: true, promotion });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/promotions/:id/active", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "promotions", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Promotion not found" });
      const active = !(String(row.active) === "false" || row.active === false);
      await updateRow(req, "promotions", row.ROWID, { active: !active });
      return res.json({ ok: true, promotion: await findByRowId(req, "promotions", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriptions/:id/promotion", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const plan = sub.plan_rowid ? await findByRowId(req, "plans", sub.plan_rowid) : null;
      const promotion_rowid = safeStr(req.body?.promotion_rowid);
      if (!promotion_rowid) {
        const restore = plan ? Math.round(Number(plan.amount_cents) || 0) : Math.round(Number(sub.amount_cents) || 0);
        await updateRow(req, "subscriptions", sub.ROWID, {
          promotion_rowid: "",
          promotion_name: "",
          amount_cents: restore,
          updated_at: nowUtcForCatalyst(),
        });
        return res.json({ ok: true, subscription: await findByRowId(req, "subscriptions", sub.ROWID) });
      }
      const resolved = await resolvePromotionFields(req, promotion_rowid, plan);
      const updates = {
        promotion_rowid: resolved.promotion_rowid,
        promotion_name: resolved.promotion_name,
        amount_cents: resolved.amount_cents,
        updated_at: nowUtcForCatalyst(),
      };
      const type = safeStr(resolved.promo?.promo_type).toLowerCase();
      if (type === "free_period") {
        const cycles = Math.max(0, Math.round(Number(resolved.promo.free_cycles) || 0));
        if (cycles >= 1) {
          updates.next_run_date = nextRunAfterFreeCycles(
            sub.frequency || plan?.frequency,
            sub.start_date || todayYmdSa(),
            cycles,
          );
        }
      }
      await updateRow(req, "subscriptions", sub.ROWID, updates);

      // Replace unpaid opening invoice with the promotional charge when still pending payment.
      try {
        const unpaid = await findMany(
          req,
          "invoices",
          `subscription_rowid='${escapeZcql(String(sub.ROWID))}' AND status!='paid'`,
          "CREATEDTIME DESC",
          1,
          0,
        );
        if (unpaid[0] && String(sub.status || "").toLowerCase() === "pending") {
          const client = await findByRowId(req, "clients", sub.client_rowid);
          const opening = resolved.opening_amount_cents;
          if (Math.round(Number(unpaid[0].total_cents) || 0) !== opening) {
            await updateRow(req, "invoices", unpaid[0].ROWID, {
              status: "failed",
            }).catch(() => {});
            const invoice = await createInvoiceForSubscription(req, {
              subscription: { ...sub, amount_cents: opening, ROWID: sub.ROWID },
              client,
              plan,
              status: "sent",
              amountCents: opening,
              lineDescription:
                type === "free_period"
                  ? `${safeStr(plan?.name) || "Subscription"} — ${resolved.summary || "Free period"}`
                  : undefined,
            });
            if (opening === 0) {
              await markInvoicePaid(req, invoice, { provider_id: "promo-free" });
              await updateRow(req, "subscriptions", sub.ROWID, {
                status: "active",
                updated_at: nowUtcForCatalyst(),
              });
            }
          }
        }
      } catch (invoiceErr) {
        console.error("subscription_promotion_invoice_adjust", String(invoiceErr?.message || invoiceErr));
      }

      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.promotion",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Applied promotion ${resolved.promotion_name}${resolved.summary ? ` (${resolved.summary})` : ""}`,
      });
      return res.json({ ok: true, subscription: await findByRowId(req, "subscriptions", sub.ROWID) });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/incentives", requireAuth, requireStaff, async (req, res) => {
    try {
      const status = safeStr(req.query.status).toLowerCase();
      let where = "";
      if (status && INCENTIVE_STATUSES.includes(status)) {
        where = `status='${escapeZcql(status)}'`;
      }
      const rows = await findMany(req, "installer_incentives", where, "CREATEDTIME DESC", 200, 0);
      return res.json({ ok: true, rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  /** Installer: list incentives created for the logged-in installer profile. */
  router.get("/api/installer/incentives", requireAuth, async (req, res) => {
    try {
      if (safeStr(req.user.role).toLowerCase() !== "installer") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const me = await installerProfile(req);
      if (!me) return res.status(404).json({ ok: false, error: "Installer profile not found" });
      const status = safeStr(req.query.status).toLowerCase();
      let where = `installer_rowid='${escapeZcql(me.ROWID)}'`;
      if (status && INCENTIVE_STATUSES.includes(status)) {
        where += ` AND status='${escapeZcql(status)}'`;
      }
      const rows = await findMany(req, "installer_incentives", where, "CREATEDTIME DESC", 200, 0);
      const all = status
        ? await findMany(
            req,
            "installer_incentives",
            `installer_rowid='${escapeZcql(me.ROWID)}'`,
            "CREATEDTIME DESC",
            200,
            0,
          )
        : rows;
      const counts = {
        pending: all.filter((r) => safeStr(r.status).toLowerCase() === "pending").length,
        approved: all.filter((r) => safeStr(r.status).toLowerCase() === "approved").length,
        rejected: all.filter((r) => safeStr(r.status).toLowerCase() === "rejected").length,
      };
      return res.json({ ok: true, rows, counts });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/incentives", requireAuth, requireStaff, async (req, res) => {
    try {
      const installer_rowid = safeStr(req.body?.installer_rowid);
      const title = safeStr(req.body?.title);
      const amount_cents = Math.max(0, Math.round(Number(req.body?.amount_cents) || 0));
      const note = safeStr(req.body?.note);
      if (!installer_rowid || !title) {
        return res.status(400).json({ ok: false, error: "Installer and title are required" });
      }
      if (amount_cents < 1) {
        return res.status(400).json({ ok: false, error: "Amount must be greater than zero" });
      }
      const installer = await findByRowId(req, "installers", installer_rowid);
      if (!installer || safeStr(installer.status).toLowerCase() !== "approved") {
        return res.status(400).json({ ok: false, error: "Choose an approved installer" });
      }
      // Omit empty DateTime / blank optionals — Catalyst rejects "" for reviewed_at.
      const row = await insertRow(req, "installer_incentives", {
        installer_rowid: String(installer.ROWID),
        installer_name: safeStr(installer.company_name) || safeStr(installer.contact_name),
        title,
        amount_cents,
        ...(note ? { note } : {}),
        status: "pending",
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
      });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "incentive.create",
        entity_type: "installer_incentive",
        entity_rowid: String(row.ROWID),
        summary: `Incentive pending for ${row.installer_name}: ${title}`,
      });
      return res.status(201).json({ ok: true, incentive: row });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/incentives/:id/decide", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_incentives", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Incentive not found" });
      if (safeStr(row.status).toLowerCase() !== "pending") {
        return res.status(400).json({ ok: false, error: "Only a pending incentive can be decided" });
      }
      const decision = safeStr(req.body?.decision).toLowerCase();
      if (decision !== "approved" && decision !== "rejected") {
        return res.status(400).json({ ok: false, error: "Choose approved or rejected" });
      }
      await updateRow(req, "installer_incentives", row.ROWID, {
        status: decision,
        reviewed_by: safeStr(req.user.email),
        reviewed_at: nowUtcForCatalyst(),
        note: safeStr(req.body?.note) || safeStr(row.note),
      });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "incentive.decide",
        entity_type: "installer_incentive",
        entity_rowid: String(row.ROWID),
        summary: `${decision} incentive ${row.title}`,
      });
      return res.json({ ok: true, incentive: await findByRowId(req, "installer_incentives", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createOffersRouter, resolvePromotionFields };
