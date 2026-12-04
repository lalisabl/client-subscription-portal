"use strict";

const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const {
  findByRowId,
  findMany,
  findOne,
  insertRow,
  updateRow,
  deleteRow,
  escapeZcql,
  logActivity,
} = require("../catalyst/datastore");
const { requireAuth, requireStaffOrInstaller, safeStr, signToken, isStaff, isInstaller } = require("../utils/authUtils");
const { nowUtcForCatalyst, todayYmdSa } = require("../utils/dateUtils");
const { createInvoiceForSubscription } = require("../services/invoices");
const { preparePaystackCheckout, shouldUsePaystackSubscriptionCheckout } = require("../services/checkout");
const { preparePaystackForNewSubscription } = require("../services/paystackSubscriptions");
const { sendClientCredentialsEmail } = require("../services/email");
const { CLIENT_TYPES, propertyFromBody } = require("../utils/clientProperty");
const { NOTICE_VERSION, noticesPayload } = require("../content/notices");
const { resolvePromotionFields } = require("./offers");

function portalBase() {
  return safeStr(process.env.PORTAL_BASE_URL || "http://localhost:5173").replace(/\/+$/, "");
}

function linkUrl(token) {
  return `${portalBase()}/subscribe/${encodeURIComponent(token)}`;
}

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/subscriber_links|client_type|subscriber_link_rowid|site_name|property_address|contact_role|consent_records|promotion_rowid|promotion_name|referred_by|installer_rowid/i.test(msg)) {
    return `${msg}. Add the subscriber_links columns (including referred_by / installer_rowid) from datastore-schema.md, then try again.`;
  }
  return msg;
}

/** Catalyst often misspells "Unknown" as "Unkown" in ZCQL errors. */
function isUnknownColumn(err, column) {
  const msg = String(err?.message || err);
  const col = String(column || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:Unk(?:n)?own\\s+Column|Invalid column name)\\s+${col}|\\b${col}\\b.*(?:Unk(?:n)?own|Invalid)`,
    "i",
  ).test(msg);
}

async function approvedInstallerForUser(req) {
  const email = safeStr(req.user?.email).toLowerCase();
  if (!email) return null;
  return findOne(req, "installers", `email='${escapeZcql(email)}' AND status='approved'`);
}

function installerOwnsLink(installer, row) {
  if (!installer || !row) return false;
  if (safeStr(row.installer_rowid) && String(row.installer_rowid) === String(installer.ROWID)) return true;
  return safeStr(row.created_by).toLowerCase() === safeStr(installer.email).toLowerCase();
}

/**
 * List links owned by this installer via created_by (always present).
 * Do not filter on installer_rowid — that optional column is often missing in Catalyst.
 */
async function findInstallerLinks(req, installer) {
  const email = safeStr(installer.email).toLowerCase();
  return findMany(
    req,
    "subscriber_links",
    `created_by='${escapeZcql(email)}'`,
    "CREATEDTIME DESC",
    100,
    0,
  );
}

/** Insert a link, dropping optional columns that are not in Catalyst yet. */
async function insertSubscriberLink(req, data) {
  const payload = { ...data };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await insertRow(req, "subscriber_links", payload);
    } catch (err) {
      if (isUnknownColumn(err, "installer_rowid") && "installer_rowid" in payload) {
        delete payload.installer_rowid;
        continue;
      }
      if (isUnknownColumn(err, "referred_by") && "referred_by" in payload) {
        delete payload.referred_by;
        continue;
      }
      if (
        (isUnknownColumn(err, "promotion_rowid") || isUnknownColumn(err, "promotion_name")) &&
        ("promotion_rowid" in payload || "promotion_name" in payload)
      ) {
        delete payload.promotion_rowid;
        delete payload.promotion_name;
        continue;
      }
      throw err;
    }
  }
  return insertRow(req, "subscriber_links", payload);
}

function createSubscriberLinksRouter() {
  const router = express.Router();

  router.get("/api/subscriber-links", requireAuth, requireStaffOrInstaller, async (req, res) => {
    try {
      let rows;
      if (isInstaller(req.user)) {
        const installer = await approvedInstallerForUser(req);
        if (!installer) return res.status(403).json({ ok: false, error: "Installer profile not found" });
        rows = await findInstallerLinks(req, installer);
      } else {
        rows = await findMany(req, "subscriber_links", "", "CREATEDTIME DESC", 100, 0);
      }
      const enriched = [];
      for (const row of rows) {
        const plan = row.plan_rowid ? await findByRowId(req, "plans", row.plan_rowid) : null;
        let uses = null;
        try {
          const subs = await findMany(
            req,
            "subscriptions",
            `subscriber_link_rowid='${escapeZcql(row.ROWID)}'`,
            "CREATEDTIME DESC",
            300,
            0,
          );
          uses = subs.length;
        } catch {
          uses = null;
        }
        enriched.push({
          ...row,
          plan: plan ? { ROWID: plan.ROWID, name: plan.name, amount_cents: plan.amount_cents, frequency: plan.frequency } : null,
          url: linkUrl(row.token),
          uses,
        });
      }
      return res.json({ ok: true, rows: enriched });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriber-links", requireAuth, requireStaffOrInstaller, async (req, res) => {
    try {
      const name = safeStr(req.body?.name);
      const plan_rowid = safeStr(req.body?.plan_rowid);
      const note = safeStr(req.body?.note);
      if (!name) return res.status(400).json({ ok: false, error: "Name is required" });
      const plan = plan_rowid ? await findByRowId(req, "plans", plan_rowid) : null;
      if (!plan) return res.status(400).json({ ok: false, error: "Plan is required" });
      if (String(plan.active) === "false") {
        return res.status(400).json({ ok: false, error: "Choose an active plan" });
      }

      let installer_rowid = "";
      let referred_by = "";
      if (isInstaller(req.user)) {
        const installer = await approvedInstallerForUser(req);
        if (!installer) return res.status(403).json({ ok: false, error: "Installer profile not found" });
        installer_rowid = String(installer.ROWID);
        referred_by = safeStr(installer.company_name) || safeStr(installer.contact_name) || safeStr(installer.email);
      } else if (isStaff(req.user)) {
        referred_by = safeStr(req.body?.referred_by);
        installer_rowid = safeStr(req.body?.installer_rowid);
        if (installer_rowid && !referred_by) {
          const installer = await findByRowId(req, "installers", installer_rowid);
          if (installer) {
            referred_by = safeStr(installer.company_name) || safeStr(installer.contact_name);
          }
        }
      }

      let promoFields = { promotion_rowid: "", promotion_name: "" };
      if (isStaff(req.user)) {
        try {
          promoFields = await resolvePromotionFields(req, req.body?.promotion_rowid);
        } catch (promoErr) {
          return res.status(promoErr.status || 400).json({ ok: false, error: String(promoErr.message || promoErr) });
        }
      }

      const token = crypto.randomBytes(12).toString("base64url");
      const row = await insertSubscriberLink(req, {
        name,
        token,
        plan_rowid: String(plan.ROWID),
        note,
        referred_by,
        installer_rowid,
        promotion_rowid: promoFields.promotion_rowid,
        promotion_name: promoFields.promotion_name,
        active: true,
        created_by: safeStr(req.user.email).toLowerCase(),
        created_at: nowUtcForCatalyst(),
      });

      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscriber_link.create",
        entity_type: "subscriber_link",
        entity_rowid: String(row.ROWID),
        summary: referred_by
          ? `Created subscriber link ${name} (referred by ${referred_by})`
          : `Created subscriber link ${name}`,
      });

      return res.status(201).json({
        ok: true,
        link: { ...row, url: linkUrl(row.token || token) },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriber-links/:id/active", requireAuth, requireStaffOrInstaller, async (req, res) => {
    try {
      const row = await findByRowId(req, "subscriber_links", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Link not found" });
      if (isInstaller(req.user)) {
        const installer = await approvedInstallerForUser(req);
        if (!installerOwnsLink(installer, row)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      }
      const active = !(String(row.active) === "false" || row.active === false);
      await updateRow(req, "subscriber_links", row.ROWID, { active: !active });
      const updated = await findByRowId(req, "subscriber_links", row.ROWID);
      return res.json({ ok: true, link: { ...updated, url: linkUrl(updated.token) } });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  /** Public: plan and client-type choices for a subscriber link. */
  router.get("/api/subscribe/:token", async (req, res) => {
    try {
      const token = safeStr(req.params.token);
      const link = await findOne(req, "subscriber_links", `token='${escapeZcql(token)}'`);
      if (!link || String(link.active) === "false" || link.active === false) {
        return res.status(404).json({ ok: false, error: "This subscriber link is not available" });
      }
      const plan = await findByRowId(req, "plans", link.plan_rowid);
      if (!plan || String(plan.active) === "false") {
        return res.status(404).json({ ok: false, error: "This plan is no longer available" });
      }
      return res.json({
        ok: true,
        link: {
          name: link.name,
          note: link.note || "",
          promotion_name: safeStr(link.promotion_name),
        },
        plan: {
          name: plan.name,
          amount_cents: plan.amount_cents,
          frequency: plan.frequency,
          currency: plan.currency || "ZAR",
        },
        client_types: CLIENT_TYPES,
        notices: noticesPayload(),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  /** Public: start a new subscriber from the link. */
  router.post("/api/subscribe/:token", async (req, res) => {
    const created = { clientId: "", userId: "", subId: "", invoiceId: "", consentId: "" };
    try {
      const token = safeStr(req.params.token);
      const link = await findOne(req, "subscriber_links", `token='${escapeZcql(token)}'`);
      if (!link || String(link.active) === "false" || link.active === false) {
        return res.status(404).json({ ok: false, error: "This subscriber link is not available" });
      }

      const name = safeStr(req.body?.name);
      const contact_person = safeStr(req.body?.contact_person);
      const email = safeStr(req.body?.email).toLowerCase();
      const phone = safeStr(req.body?.phone);
      const password = safeStr(req.body?.password);
      const property = propertyFromBody(req.body, { required: true });
      if (property.error) {
        return res.status(400).json({ ok: false, error: property.error });
      }
      if (!name || !email || !email.includes("@")) {
        return res.status(400).json({ ok: false, error: "Name and a valid email are required" });
      }
      if (password.length < 8) {
        return res.status(400).json({ ok: false, error: "Password must be at least 8 characters" });
      }
      const accepted = req.body?.accept_notices === true || req.body?.accept_notices === "true";
      if (!accepted) {
        return res.status(400).json({ ok: false, error: "Accept the terms and the POPIA notice to continue" });
      }

      const existing = await findOne(req, "users", `email='${escapeZcql(email)}'`);
      if (existing) {
        return res.status(409).json({
          ok: false,
          error: "An account with this email already exists. Sign in, or use a different email.",
        });
      }

      let plan = await findByRowId(req, "plans", link.plan_rowid);
      if (!plan || String(plan.active) === "false") {
        return res.status(404).json({ ok: false, error: "This plan is no longer available" });
      }

      const client = await insertRow(req, "clients", {
        name,
        contact_person: contact_person || name,
        email,
        phone,
        vat_number: "",
        ...property.columns,
        subscriber_link_rowid: String(link.ROWID),
        status: "active",
        created_at: nowUtcForCatalyst(),
      });
      created.clientId = String(client.ROWID);

      try {
        const ready = await preparePaystackForNewSubscription(req, { client, plan });
        plan = ready.plan;
      } catch (psErr) {
        throw new Error(`Cannot start this subscription: ${psErr?.message || psErr}`);
      }

      const password_hash = await bcrypt.hash(password, 10);
      const user = await insertRow(req, "users", {
        email,
        name: contact_person || name,
        role: "client",
        password_hash,
        client_rowid: String(client.ROWID),
        status: "active",
        created_at: nowUtcForCatalyst(),
      });
      created.userId = String(user.ROWID);

      const consent = await insertRow(req, "consent_records", {
        client_rowid: String(client.ROWID),
        user_rowid: String(user.ROWID),
        notice_version: NOTICE_VERSION,
        accepted_at: nowUtcForCatalyst(),
        subscriber_link_rowid: String(link.ROWID),
      });
      created.consentId = String(consent.ROWID);

      const start_date = todayYmdSa();
      const referred_by = safeStr(link.referred_by);
      const sub = await insertRow(req, "subscriptions", {
        client_rowid: String(client.ROWID),
        plan_rowid: String(plan.ROWID),
        subscriber_link_rowid: String(link.ROWID),
        status: "pending",
        paystack_authorization_code: "",
        amount_cents: Math.round(Number(plan.amount_cents) || 0),
        frequency: Number(plan.frequency || 3),
        cycles: Number(plan.cycles || 0),
        start_date,
        next_run_date: start_date,
        referred_by,
        promotion_rowid: safeStr(link.promotion_rowid),
        promotion_name: safeStr(link.promotion_name),
        created_by: `link:${link.token}`,
        created_at: nowUtcForCatalyst(),
        updated_at: nowUtcForCatalyst(),
      });
      created.subId = String(sub.ROWID);

      const invoice = await createInvoiceForSubscription(req, {
        subscription: { ...sub, ROWID: sub.ROWID },
        client,
        plan,
        status: "sent",
      });
      created.invoiceId = String(invoice.ROWID);

      await preparePaystackCheckout(req, {
        client,
        plan,
        sub: { ...sub, ROWID: sub.ROWID },
        usePaystackSubscription: shouldUsePaystackSubscriptionCheckout(sub),
      });

      const tokenJwt = signToken(
        {
          id: user.ROWID,
          email,
          name: contact_person || name,
          role: "client",
          client_rowid: String(client.ROWID),
        },
        true,
      );

      const loginUrl = `${portalBase()}/login`;
      sendClientCredentialsEmail({
        to: email,
        name: contact_person || name,
        email,
        password,
        loginUrl,
        req,
      }).catch((mailErr) => console.error("subscriber_link_email_failed", mailErr));

      await logActivity(req, {
        actor_type: "client",
        actor_email: email,
        action: "subscriber_link.redeem",
        entity_type: "subscription",
        entity_rowid: String(sub.ROWID),
        summary: `New subscriber ${name} via ${link.name}`,
      });

      return res.status(201).json({
        ok: true,
        token: tokenJwt,
        user: {
          id: user.ROWID,
          email,
          name: contact_person || name,
          role: "client",
          client_rowid: String(client.ROWID),
          status: "active",
        },
        subscription: { ROWID: sub.ROWID },
      });
    } catch (err) {
      if (created.consentId) await deleteRow(req, "consent_records", created.consentId).catch(() => {});
      if (created.invoiceId) await deleteRow(req, "invoices", created.invoiceId).catch(() => {});
      if (created.subId) await deleteRow(req, "subscriptions", created.subId).catch(() => {});
      if (created.userId) await deleteRow(req, "users", created.userId).catch(() => {});
      if (created.clientId) await deleteRow(req, "clients", created.clientId).catch(() => {});
      const status = /cannot start|paystack/i.test(String(err?.message || err)) ? 502 : 500;
      return res.status(status).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createSubscriberLinksRouter, CLIENT_TYPES };
