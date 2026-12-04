"use strict";

const express = require("express");
const {
  findByRowId,
  findMany,
  countRows,
  insertRow,
  updateRow,
  deleteRow,
  escapeZcql,
  logActivity,
} = require("../catalyst/datastore");
const { requireAuth, requireStaff, safeStr } = require("../utils/authUtils");
const { nowUtcForCatalyst, todayYmdSa, nextRunFromFrequency, addDaysYmd, endOfMonthYmd } = require("../utils/dateUtils");
const {
  checkoutForSubscription,
  preparePaystackCheckout,
  shouldUsePaystackSubscriptionCheckout,
} = require("../services/checkout");
const { createInvoiceForSubscription, markInvoicePaid } = require("../services/invoices");
const { parseListPagination, listMeta } = require("../utils/pagination");
const {
  ensurePaystackPlan,
  preparePaystackForNewSubscription,
  cancelPaystackSubscriptionRemote,
  resumePaystackSubscriptionRemote,
  syncSubscriptionWithPaystack,
  resolveAndPersistPaystackSubscriptionLink,
} = require("../services/paystackSubscriptions");
const { resolvePromotionFields } = require("./offers");
const { nextRunAfterFreeCycles } = require("../services/promotions");
const {
  listSubscriptionAddons,
  recalculateSubscriptionAmount,
} = require("../services/subscriptionAddons");

function createSubscriptionsRouter() {
  const router = express.Router();

  router.get("/api/subscriptions", requireAuth, requireStaff, async (req, res) => {
    try {
      const status = safeStr(req.query.status);
      const clientId = safeStr(req.query.client_rowid);
      const q = safeStr(req.query.q);
      const nextBill = safeStr(req.query.next_bill).toLowerCase();
      const { limit, offset } = parseListPagination(req);
      let where = "1=1";
      if (status && status !== "all") where += ` AND status='${escapeZcql(status)}'`;
      if (clientId) where += ` AND client_rowid='${escapeZcql(clientId)}'`;
      const today = todayYmdSa();
      if (nextBill === "this_week") {
        where += ` AND next_run_date>='${escapeZcql(today)}' AND next_run_date<='${escapeZcql(addDaysYmd(today, 6))}'`;
      } else if (nextBill === "this_month") {
        where += ` AND next_run_date>='${escapeZcql(today)}' AND next_run_date<='${escapeZcql(endOfMonthYmd(today))}'`;
      } else if (nextBill === "range") {
        const from = safeStr(req.query.next_from);
        const to = safeStr(req.query.next_to);
        if (from) where += ` AND next_run_date>='${escapeZcql(from)}'`;
        if (to) where += ` AND next_run_date<='${escapeZcql(to)}'`;
      }
      if (q) {
        const like = escapeZcql(q);
        const [clientHits, planHits] = await Promise.all([
          findMany(req, "clients", `name LIKE '%${like}%'`, "CREATEDTIME DESC", 300, 0),
          findMany(req, "plans", `name LIKE '%${like}%'`, "CREATEDTIME DESC", 300, 0),
        ]);
        const orParts = [
          ...clientHits.map((c) => `client_rowid='${escapeZcql(c.ROWID)}'`),
          ...planHits.map((p) => `plan_rowid='${escapeZcql(p.ROWID)}'`),
        ];
        if (orParts.length === 0) {
          return res.json({ ok: true, rows: [], ...listMeta(limit, offset, 0) });
        }
        where += ` AND (${orParts.join(" OR ")})`;
      }
      const [rows, total] = await Promise.all([
        findMany(req, "subscriptions", where, "CREATEDTIME DESC", limit, offset),
        countRows(req, "subscriptions", where),
      ]);

      const enriched = [];
      for (const sub of rows) {
        const client = await findByRowId(req, "clients", sub.client_rowid);
        const plan = await findByRowId(req, "plans", sub.plan_rowid);
        enriched.push({ ...sub, client, plan });
      }
      return res.json({ ok: true, rows: enriched, ...listMeta(limit, offset, total) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.get("/api/subscriptions/:id", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const client = await findByRowId(req, "clients", sub.client_rowid);
      const plan = await findByRowId(req, "plans", sub.plan_rowid);
      const invoices = await findMany(
        req,
        "invoices",
        `subscription_rowid='${escapeZcql(req.params.id)}'`,
        "CREATEDTIME DESC",
        50,
        0
      );
      let addons = [];
      let addon_totals = null;
      try {
        addons = await listSubscriptionAddons(req, sub.ROWID);
        addon_totals = await recalculateSubscriptionAmount(req, sub, addons);
      } catch (addonErr) {
        if (!/subscription_addons/i.test(String(addonErr?.message || addonErr))) throw addonErr;
      }
      const fresh = addon_totals
        ? await findByRowId(req, "subscriptions", sub.ROWID)
        : sub;
      return res.json({
        ok: true,
        subscription: { ...fresh, client, plan },
        invoices,
        addons,
        addon_totals,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.post("/api/subscriptions", requireAuth, requireStaff, async (req, res) => {
    try {
      const client_rowid = safeStr(req.body?.client_rowid);
      const plan_rowid = safeStr(req.body?.plan_rowid);
      if (!client_rowid || !plan_rowid) {
        return res.status(400).json({ ok: false, error: "client_rowid and plan_rowid are required" });
      }
      const client = await findByRowId(req, "clients", client_rowid);
      let plan = await findByRowId(req, "plans", plan_rowid);
      if (!client) return res.status(400).json({ ok: false, error: "Client not found" });
      if (!plan) return res.status(400).json({ ok: false, error: "Plan not found" });

      try {
        const ready = await preparePaystackForNewSubscription(req, { client, plan });
        plan = ready.plan;
      } catch (psErr) {
        return res.status(502).json({
          ok: false,
          error: `Cannot create subscription: ${String(psErr?.message || psErr)}`,
        });
      }

      const start_date = safeStr(req.body?.start_date) || todayYmdSa();
      const amount_cents = Math.round(Number(req.body?.amount_cents != null ? req.body.amount_cents : plan.amount_cents));
      const frequency = Number(req.body?.frequency != null ? req.body.frequency : plan.frequency || 3);
      const cycles = Number(req.body?.cycles != null ? req.body.cycles : plan.cycles || 0);

      let promoFields = {
        promotion_rowid: "",
        promotion_name: "",
        amount_cents,
        opening_amount_cents: amount_cents,
        summary: "",
        promo: null,
      };
      try {
        promoFields = await resolvePromotionFields(req, req.body?.promotion_rowid, plan);
      } catch (promoErr) {
        return res.status(promoErr.status || 400).json({ ok: false, error: String(promoErr.message || promoErr) });
      }

      const usePromoAmounts = Boolean(promoFields.promotion_rowid) && req.body?.amount_cents == null;
      const billedAmount = usePromoAmounts ? promoFields.amount_cents : amount_cents;
      const openingAmount = usePromoAmounts ? promoFields.opening_amount_cents : billedAmount;

      let next_run_date = start_date;
      const promoType = String(promoFields.promo?.promo_type || "").toLowerCase();
      if (promoType === "free_period") {
        const freeCycles = Math.max(0, Math.round(Number(promoFields.promo.free_cycles) || 0));
        if (freeCycles >= 1) next_run_date = nextRunAfterFreeCycles(frequency, start_date, freeCycles);
      }

      const sub = await insertRow(req, "subscriptions", {
        client_rowid,
        plan_rowid,
        status: "pending",
        paystack_authorization_code: "",
        amount_cents: billedAmount,
        frequency,
        cycles,
        start_date,
        next_run_date,
        promotion_rowid: promoFields.promotion_rowid,
        promotion_name: promoFields.promotion_name,
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
        updated_at: nowUtcForCatalyst(),
      });

      let invoice;
      try {
        invoice = await createInvoiceForSubscription(req, {
          subscription: { ...sub, ROWID: sub.ROWID, amount_cents: openingAmount },
          client,
          plan,
          status: "sent",
          amountCents: openingAmount,
          lineDescription: promoFields.summary
            ? `${safeStr(plan.name) || "Subscription"} — ${promoFields.summary}`
            : undefined,
        });
        if (openingAmount === 0) {
          await markInvoicePaid(req, invoice, { provider_id: "promo-free" });
          await updateRow(req, "subscriptions", sub.ROWID, {
            status: "active",
            updated_at: nowUtcForCatalyst(),
          });
          sub.status = "active";
        }
      } catch (invErr) {
        await deleteRow(req, "subscriptions", sub.ROWID).catch(() => {});
        return res.status(500).json({
          ok: false,
          error: `Subscription not created: invoice failed (${invErr?.message || invErr})`,
        });
      }

      let paystack_checkout;
      if (openingAmount > 0) {
        try {
          paystack_checkout = await preparePaystackCheckout(req, {
            client,
            plan,
            sub: { ...sub, ROWID: sub.ROWID },
            usePaystackSubscription: shouldUsePaystackSubscriptionCheckout(sub),
          });
        } catch (checkoutErr) {
          await deleteRow(req, "subscriptions", sub.ROWID).catch(() => {});
          if (invoice?.ROWID) {
            await deleteRow(req, "invoices", invoice.ROWID).catch(() => {});
          }
          return res.status(502).json({
            ok: false,
            error: `Subscription not created: ${String(checkoutErr?.message || checkoutErr)}`,
          });
        }
      }

      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.create",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: promoFields.promotion_name
          ? `Created subscription for ${client.name} / ${plan.name} with ${promoFields.promotion_name}`
          : `Created subscription for ${client.name} / ${plan.name}`,
      });

      return res.status(201).json({
        ok: true,
        subscription: sub,
        invoice,
        paystack_plan_code: plan.paystack_plan_code,
        paystack_checkout,
        message:
          openingAmount === 0
            ? "Subscription created. Opening period is covered by the promotion — no payment due yet."
            : "Subscription created. Customer must complete Pay with Paystack once; Paystack will then create the recurring subscription (SUB_…).",
      });
    } catch (err) {
      console.error("subscription_create_error", err);
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  /** Initialize Paystack checkout for this subscription */
  router.post("/api/subscriptions/:id/checkout", requireAuth, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });

      const role = safeStr(req.user.role).toLowerCase();
      if (role === "client" && String(req.user.client_rowid) !== String(sub.client_rowid)) {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      if (role !== "client" && role !== "admin" && role !== "staff") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }

      const checkout = await checkoutForSubscription(req, sub);
      if (
        !checkout.paystack_subscription_checkout &&
        !safeStr(sub.paystack_subscription_code) &&
        safeStr(sub.status).toLowerCase() !== "cancelled"
      ) {
        return res.status(502).json({
          ok: false,
          error:
            "Paystack recurring checkout could not be prepared (missing plan code?). Edit the plan, save to sync Paystack, then try again.",
          checkout,
        });
      }
      return res.json({ ok: true, ...checkout });
    } catch (err) {
      console.error("checkout_error", err);
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.post("/api/subscriptions/:id/pause", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      let paystack = { skipped: true };
      try {
        paystack = await cancelPaystackSubscriptionRemote(req, sub);
      } catch (psErr) {
        console.error("paystack_pause_failed", psErr);
        return res.status(502).json({ ok: false, error: String(psErr?.message || psErr) });
      }
      await updateRow(req, "subscriptions", sub.ROWID, { status: "paused", updated_at: nowUtcForCatalyst() });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.pause",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Paused subscription ${sub.ROWID}`,
      });
      return res.json({
        ok: true,
        subscription: await findByRowId(req, "subscriptions", sub.ROWID),
        paystack,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.post("/api/subscriptions/:id/unpause", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      let paystack = { skipped: true };
      try {
        paystack = await resumePaystackSubscriptionRemote(req, sub);
      } catch (psErr) {
        console.error("paystack_unpause_failed", psErr);
        return res.status(502).json({ ok: false, error: String(psErr?.message || psErr) });
      }
      await updateRow(req, "subscriptions", sub.ROWID, { status: "active", updated_at: nowUtcForCatalyst() });
      return res.json({
        ok: true,
        subscription: await findByRowId(req, "subscriptions", sub.ROWID),
        paystack,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.post("/api/subscriptions/:id/cancel", requireAuth, requireStaff, async (req, res) => {
    try {
      let sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const manualCode = safeStr(req.body?.paystack_subscription_code);
      if (manualCode) {
        await updateRow(req, "subscriptions", sub.ROWID, {
          paystack_subscription_code: manualCode,
          updated_at: nowUtcForCatalyst(),
        });
        sub = await findByRowId(req, "subscriptions", req.params.id);
      }
      sub = await resolveAndPersistPaystackSubscriptionLink(req, sub);
      const alreadyCancelled = safeStr(sub.status).toLowerCase() === "cancelled";
      let paystack = { skipped: true };
      try {
        paystack = await cancelPaystackSubscriptionRemote(req, sub);
      } catch (psErr) {
        console.error("paystack_cancel_failed", psErr);
        return res.status(502).json({
          ok: false,
          error: String(psErr?.message || psErr),
          subscription: await findByRowId(req, "subscriptions", sub.ROWID),
        });
      }
      if (paystack.skipped) {
        return res.status(502).json({
          ok: false,
          error: alreadyCancelled
            ? "Could not disable Paystack subscription. Use Sync billing with code SUB_… from Paystack, or cancel there manually."
            : "No Paystack subscription found for this client/plan — check client email matches Paystack and plan is linked.",
          paystack,
          subscription: await findByRowId(req, "subscriptions", sub.ROWID),
        });
      }
      if (!alreadyCancelled) {
        await updateRow(req, "subscriptions", sub.ROWID, { status: "cancelled", updated_at: nowUtcForCatalyst() });
      }
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.cancel",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Cancelled subscription ${sub.ROWID}`,
      });
      const updated = await findByRowId(req, "subscriptions", sub.ROWID);
      let sync = null;
      try {
        sync = await syncSubscriptionWithPaystack(req, updated, { retryDisable: false });
      } catch (syncErr) {
        console.error("paystack_sync_after_cancel", syncErr);
      }
      return res.json({ ok: true, subscription: updated, paystack, sync });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  /** Staff: align portal with Paystack (re-disable if portal cancelled but Paystack still active). */
  router.post("/api/subscriptions/:id/paystack-sync", requireAuth, requireStaff, async (req, res) => {
    try {
      let sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const manualCode = safeStr(req.body?.paystack_subscription_code);
      if (manualCode) {
        await updateRow(req, "subscriptions", sub.ROWID, {
          paystack_subscription_code: manualCode,
          updated_at: nowUtcForCatalyst(),
        });
        sub = await findByRowId(req, "subscriptions", req.params.id);
      }
      sub = await resolveAndPersistPaystackSubscriptionLink(req, sub);
      const result = await syncSubscriptionWithPaystack(req, sub, { retryDisable: true });
      return res.json({ ok: true, ...result, subscription: await findByRowId(req, "subscriptions", sub.ROWID) });
    } catch (err) {
      return res.status(502).json({ ok: false, error: String(err?.message || err) });
    }
  });

  /**
   * Permanent delete for inactive subscriptions only (pending / cancelled / failed).
   * Invoices/payments stay (subscription_rowid nulls if FK allows). Active/paused must be cancelled first.
   */
  router.delete("/api/subscriptions/:id", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const status = safeStr(sub.status).toLowerCase();
      if (!["pending", "cancelled", "failed"].includes(status)) {
        return res.status(400).json({
          ok: false,
          error: "Only pending, cancelled, or failed subscriptions can be deleted. Cancel an active subscription first.",
        });
      }
      try {
        const jobs = await findMany(
          req,
          "installer_jobs",
          `subscription_rowid='${escapeZcql(sub.ROWID)}'`,
          "CREATEDTIME DESC",
          5,
          0,
        );
        if (jobs.length) {
          return res.status(400).json({
            ok: false,
            error: "This subscription still has installer jobs. Remove those jobs first.",
          });
        }
      } catch (jobErr) {
        if (!/installer_jobs/i.test(String(jobErr?.message || jobErr))) throw jobErr;
      }
      await deleteRow(req, "subscriptions", sub.ROWID);
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.delete",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Permanently deleted ${status} subscription ${sub.ROWID}`,
      });
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  router.put("/api/subscriptions/:id/partners", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const body = req.body || {};
      const updates = { updated_at: nowUtcForCatalyst() };
      ["referred_by", "distributor", "installation_company", "allocation_date", "allocation_status"].forEach((key) => {
        if (body[key] !== undefined) updates[key] = safeStr(body[key]);
      });
      const status = safeStr(updates.allocation_status).toLowerCase();
      if (status && !["", "unassigned", "assigned", "outstanding", "completed"].includes(status)) {
        return res.status(400).json({ ok: false, error: "Allocation status is not valid" });
      }
      await updateRow(req, "subscriptions", sub.ROWID, updates);
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.partners",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Updated partner allocation for subscription ${sub.ROWID}`,
      });
      return res.json({ ok: true, subscription: await findByRowId(req, "subscriptions", sub.ROWID) });
    } catch (err) {
      const msg = String(err?.message || err);
      const error = /referred_by|distributor|installation_company|allocation_/i.test(msg)
        ? `${msg}. Add the partner columns on subscriptions from datastore-schema.md, then try again.`
        : msg;
      return res.status(500).json({ ok: false, error });
    }
  });

  router.post("/api/subscriptions/:id/upgrade", requireAuth, requireStaff, async (req, res) => {
    try {
      const sub = await findByRowId(req, "subscriptions", req.params.id);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const plan_rowid = safeStr(req.body?.plan_rowid);
      const plan = plan_rowid ? await findByRowId(req, "plans", plan_rowid) : null;
      if (!plan) return res.status(400).json({ ok: false, error: "New plan required" });

      const frequency = Number(plan.frequency || 3);
      await updateRow(req, "subscriptions", sub.ROWID, {
        plan_rowid: plan.ROWID,
        amount_cents: Math.round(Number(plan.amount_cents)),
        frequency,
        cycles: Number(plan.cycles || 0),
        updated_at: nowUtcForCatalyst(),
      });
      let updated = await findByRowId(req, "subscriptions", sub.ROWID);
      try {
        await recalculateSubscriptionAmount(req, updated);
        updated = await findByRowId(req, "subscriptions", sub.ROWID);
      } catch (addonErr) {
        if (!/subscription_addons/i.test(String(addonErr?.message || addonErr))) throw addonErr;
      }
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscription.upgrade",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `Changed subscription plan to ${plan.name}`,
      });
      return res.json({ ok: true, subscription: updated });
    } catch (err) {
      return res.status(500).json({ ok: false, error: String(err?.message || err) });
    }
  });

  return router;
}

module.exports = { createSubscriptionsRouter };
