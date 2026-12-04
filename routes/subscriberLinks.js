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
const { createInvoiceForSubscription, markInvoicePaid } = require("../services/invoices");
const { preparePaystackCheckout, shouldUsePaystackSubscriptionCheckout } = require("../services/checkout");
const { preparePaystackForNewSubscription } = require("../services/paystackSubscriptions");
const { sendClientCredentialsEmail } = require("../services/email");
const { CLIENT_TYPES, propertyFromBody } = require("../utils/clientProperty");
const { NOTICE_VERSION, noticesPayload } = require("../content/notices");
const { resolvePromotionFields } = require("./offers");
const {
  loadPromotion,
  publicPromotionPayload,
  nextRunAfterFreeCycles,
} = require("../services/promotions");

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

function installerLabel(installer) {
  if (!installer) return "";
  return safeStr(installer.company_name) || safeStr(installer.contact_name) || safeStr(installer.email);
}

/** Map approved installer emails → rows (for referred_by fallback when the column is missing). */
async function installerByEmailMap(req) {
  const map = new Map();
  try {
    const rows = await findMany(req, "installers", "status='approved'", "CREATEDTIME DESC", 200, 0);
    for (const row of rows) {
      const email = safeStr(row.email).toLowerCase();
      if (email) map.set(email, row);
    }
  } catch {
    // ignore — referred_by enrichment is best-effort
  }
  return map;
}

/**
 * Prefer stored referred_by; otherwise derive from the installer who created the link.
 * Needed when subscriber_links.referred_by is not in Catalyst yet.
 */
function resolveReferredBy(row, installerMap) {
  const stored = safeStr(row?.referred_by);
  if (stored) return stored;
  const email = safeStr(row?.created_by).toLowerCase();
  if (!email || !installerMap) return "";
  return installerLabel(installerMap.get(email));
}

/** Drop order when Catalyst rejects optional fields. Keep referred_by as long as possible. */
const OPTIONAL_LINK_COLUMNS = [
  "installer_rowid",
  "promotion_rowid",
  "promotion_name",
  "note",
  "referred_by",
];

/** Drop blank optional fields — Catalyst often rejects empty strings as INVALID_INPUT. */
function compactLinkPayload(data) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "" && OPTIONAL_LINK_COLUMNS.includes(key)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

async function retryOptionalColumns(err, payload, label) {
  const msg = String(err?.message || err);
  console.error(label, msg, "| keys:", Object.keys(payload));
  let dropped = null;
  for (const col of OPTIONAL_LINK_COLUMNS) {
    if (col in payload && isUnknownColumn(err, col)) {
      dropped = col;
      break;
    }
  }
  if (!dropped && /INVALID_INPUT|Invalid input value/i.test(msg)) {
    for (const col of OPTIONAL_LINK_COLUMNS) {
      if (col in payload) {
        dropped = col;
        break;
      }
    }
  }
  if (!dropped) return false;
  delete payload[dropped];
  return true;
}

/** Insert a link, omitting blank/optional columns Catalyst rejects. */
async function insertSubscriberLink(req, data) {
  const payload = compactLinkPayload(data);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await insertRow(req, "subscriber_links", payload);
    } catch (err) {
      if (!(await retryOptionalColumns(err, payload, "subscriber_link_insert_failed"))) throw err;
    }
  }
  return insertRow(req, "subscriber_links", payload);
}

async function updateSubscriberLink(req, rowId, data) {
  const required = {};
  const optional = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined) continue;
    if (OPTIONAL_LINK_COLUMNS.includes(key)) optional[key] = value == null ? "" : value;
    else if (value !== null) required[key] = value;
  }
  if (Object.keys(required).length) {
    await updateRow(req, "subscriber_links", rowId, required);
  }
  for (const [key, value] of Object.entries(optional)) {
    try {
      await updateRow(req, "subscriber_links", rowId, { [key]: value });
    } catch (err) {
      console.error("subscriber_link_update_optional_skipped", key, String(err?.message || err));
    }
  }
  return findByRowId(req, "subscriber_links", rowId);
}

async function assertCanManageLink(req, row) {
  if (!row) {
    const err = new Error("Link not found");
    err.status = 404;
    throw err;
  }
  if (isInstaller(req.user)) {
    const installer = await approvedInstallerForUser(req);
    if (!installerOwnsLink(installer, row)) {
      const err = new Error("Forbidden");
      err.status = 403;
      throw err;
    }
    return installer;
  }
  if (isStaff(req.user)) {
    if (safeStr(row.created_by).toLowerCase() !== safeStr(req.user.email).toLowerCase()) {
      const err = new Error("Forbidden");
      err.status = 403;
      throw err;
    }
    return null;
  }
  const err = new Error("Forbidden");
  err.status = 403;
  throw err;
}

async function countLinkUses(req, linkRowId) {
  try {
    const subs = await findMany(
      req,
      "subscriptions",
      `subscriber_link_rowid='${escapeZcql(linkRowId)}'`,
      "CREATEDTIME DESC",
      300,
      0,
    );
    return subs.length;
  } catch {
    return null;
  }
}

function createSubscriberLinksRouter() {
  const router = express.Router();

  router.get("/api/subscriber-links", requireAuth, requireStaffOrInstaller, async (req, res) => {
    try {
      const installerMap = await installerByEmailMap(req);
      let rows;
      if (isInstaller(req.user)) {
        const installer = await approvedInstallerForUser(req);
        if (!installer) return res.status(403).json({ ok: false, error: "Installer profile not found" });
        rows = await findInstallerLinks(req, installer);
      } else {
        // Each staff user only sees links they created.
        const email = safeStr(req.user.email).toLowerCase();
        rows = await findMany(
          req,
          "subscriber_links",
          `created_by='${escapeZcql(email)}'`,
          "CREATEDTIME DESC",
          100,
          0,
        );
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
          referred_by: resolveReferredBy(row, installerMap),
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
      try {
        promoFields = await resolvePromotionFields(req, req.body?.promotion_rowid);
      } catch (promoErr) {
        return res.status(promoErr.status || 400).json({ ok: false, error: String(promoErr.message || promoErr) });
      }

      const token = crypto.randomBytes(12).toString("base64url");
      // Keep the insert lean: blank optional fields and missing Catalyst columns
      // (installer_rowid / promotion_*) cause INVALID_INPUT. Installer ownership uses created_by.
      const linkData = {
        name,
        token,
        plan_rowid: String(plan.ROWID),
        active: true,
        created_by: safeStr(req.user.email).toLowerCase(),
        created_at: nowUtcForCatalyst(),
      };
      if (note) linkData.note = note;
      if (referred_by) linkData.referred_by = referred_by;
      if (isStaff(req.user) && installer_rowid) linkData.installer_rowid = installer_rowid;
      if (promoFields.promotion_rowid) {
        linkData.promotion_rowid = promoFields.promotion_rowid;
        linkData.promotion_name = promoFields.promotion_name;
      }
      const row = await insertSubscriberLink(req, linkData);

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
        link: {
          ...row,
          // Echo referrer even when the Catalyst column was missing and could not be stored.
          referred_by: safeStr(row.referred_by) || referred_by,
          url: linkUrl(row.token || token),
        },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/subscriber-links/:id/active", requireAuth, requireStaffOrInstaller, async (req, res) => {
    try {
      const row = await findByRowId(req, "subscriber_links", req.params.id);
      await assertCanManageLink(req, row);
      const active = !(String(row.active) === "false" || row.active === false);
      await updateRow(req, "subscriber_links", row.ROWID, { active: !active });
      const updated = await findByRowId(req, "subscriber_links", row.ROWID);
      return res.json({ ok: true, link: { ...updated, url: linkUrl(updated.token) } });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, error: schemaHint(err) });
    }
  });

  /** Edit an unused link (0 subscriptions). Token / URL stay the same. */
  router.patch("/api/subscriber-links/:id", requireAuth, requireStaffOrInstaller, async (req, res) => {
    try {
      const row = await findByRowId(req, "subscriber_links", req.params.id);
      await assertCanManageLink(req, row);
      const uses = await countLinkUses(req, row.ROWID);
      if (uses == null) {
        return res.status(400).json({ ok: false, error: "Could not verify link usage; try again" });
      }
      if (uses > 0) {
        return res.status(400).json({ ok: false, error: "This link already has subscribers and cannot be edited" });
      }

      const name = safeStr(req.body?.name);
      const plan_rowid = safeStr(req.body?.plan_rowid);
      const note = safeStr(req.body?.note);
      if (!name) return res.status(400).json({ ok: false, error: "Name is required" });
      const plan = plan_rowid ? await findByRowId(req, "plans", plan_rowid) : null;
      if (!plan) return res.status(400).json({ ok: false, error: "Plan is required" });
      if (String(plan.active) === "false") {
        return res.status(400).json({ ok: false, error: "Choose an active plan" });
      }

      const updates = {
        name,
        plan_rowid: String(plan.ROWID),
      };
      if (req.body?.note !== undefined) updates.note = note;

      if (isInstaller(req.user)) {
        const installer = await approvedInstallerForUser(req);
        const referred_by = installerLabel(installer);
        if (referred_by) updates.referred_by = referred_by;
      } else if (isStaff(req.user)) {
        let referred_by = safeStr(req.body?.referred_by);
        const installer_rowid = safeStr(req.body?.installer_rowid);
        if (installer_rowid && !referred_by) {
          const installer = await findByRowId(req, "installers", installer_rowid);
          if (installer) referred_by = installerLabel(installer);
        }
        if (req.body?.referred_by !== undefined || req.body?.installer_rowid !== undefined) {
          updates.referred_by = referred_by;
          if (installer_rowid) updates.installer_rowid = installer_rowid;
        }
      }
      if (req.body?.promotion_rowid !== undefined) {
        try {
          const promoFields = await resolvePromotionFields(req, req.body?.promotion_rowid);
          updates.promotion_rowid = promoFields.promotion_rowid;
          updates.promotion_name = promoFields.promotion_name;
        } catch (promoErr) {
          return res.status(promoErr.status || 400).json({ ok: false, error: String(promoErr.message || promoErr) });
        }
      }

      const updated = await updateSubscriberLink(req, row.ROWID, updates);
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "subscriber_link.update",
        entity_type: "subscriber_link",
        entity_rowid: String(row.ROWID),
        summary: `Updated subscriber link ${name}`,
      });
      return res.json({
        ok: true,
        link: {
          ...updated,
          referred_by: safeStr(updated?.referred_by) || safeStr(updates.referred_by) || resolveReferredBy(updated, await installerByEmailMap(req)),
          url: linkUrl(updated.token),
        },
      });
    } catch (err) {
      return res.status(err.status || 500).json({ ok: false, error: schemaHint(err) });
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
      let promotion = null;
      if (safeStr(link.promotion_rowid)) {
        const promo = await loadPromotion(req, link.promotion_rowid).catch(() => null);
        promotion = publicPromotionPayload(promo, plan);
      }
      return res.json({
        ok: true,
        link: {
          name: link.name,
          note: link.note || "",
          promotion_name: promotion?.name || safeStr(link.promotion_name),
          promotion,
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
      let referred_by = safeStr(link.referred_by);
      if (!referred_by) {
        const creatorEmail = safeStr(link.created_by).toLowerCase();
        if (creatorEmail) {
          const creatorInstaller = await findOne(
            req,
            "installers",
            `email='${escapeZcql(creatorEmail)}' AND status='approved'`,
          ).catch(() => null);
          referred_by = installerLabel(creatorInstaller);
        }
      }

      let promoResolved = {
        promotion_rowid: "",
        promotion_name: "",
        amount_cents: Math.round(Number(plan.amount_cents) || 0),
        opening_amount_cents: Math.round(Number(plan.amount_cents) || 0),
        summary: "",
        promo: null,
      };
      if (safeStr(link.promotion_rowid)) {
        try {
          promoResolved = await resolvePromotionFields(req, link.promotion_rowid, plan);
        } catch {
          // Link may still carry a stale name if the offer was deactivated — keep the stamp, charge full price.
          promoResolved.promotion_rowid = safeStr(link.promotion_rowid);
          promoResolved.promotion_name = safeStr(link.promotion_name);
        }
      }

      const frequency = Number(plan.frequency || 3);
      let next_run_date = start_date;
      let status = "pending";
      const promoType = safeStr(promoResolved.promo?.promo_type).toLowerCase();
      if (promoType === "free_period") {
        const cycles = Math.max(0, Math.round(Number(promoResolved.promo.free_cycles) || 0));
        if (cycles >= 1) next_run_date = nextRunAfterFreeCycles(frequency, start_date, cycles);
      }

      const sub = await insertRow(req, "subscriptions", {
        client_rowid: String(client.ROWID),
        plan_rowid: String(plan.ROWID),
        subscriber_link_rowid: String(link.ROWID),
        status,
        paystack_authorization_code: "",
        amount_cents: promoResolved.amount_cents,
        frequency,
        cycles: Number(plan.cycles || 0),
        start_date,
        next_run_date,
        referred_by,
        promotion_rowid: promoResolved.promotion_rowid || safeStr(link.promotion_rowid),
        promotion_name: promoResolved.promotion_name || safeStr(link.promotion_name),
        created_by: `link:${link.token}`,
        created_at: nowUtcForCatalyst(),
        updated_at: nowUtcForCatalyst(),
      });
      created.subId = String(sub.ROWID);

      const opening = Math.max(0, Math.round(Number(promoResolved.opening_amount_cents) || 0));
      const invoice = await createInvoiceForSubscription(req, {
        subscription: { ...sub, ROWID: sub.ROWID, amount_cents: opening },
        client,
        plan,
        status: "sent",
        amountCents: opening,
        lineDescription: promoResolved.summary
          ? `${safeStr(plan.name) || "Subscription"} — ${promoResolved.summary}`
          : undefined,
      });
      created.invoiceId = String(invoice.ROWID);

      if (opening === 0) {
        await markInvoicePaid(req, invoice, { provider_id: "promo-free" });
        await updateRow(req, "subscriptions", sub.ROWID, {
          status: "active",
          updated_at: nowUtcForCatalyst(),
        });
        sub.status = "active";
      } else {
        await preparePaystackCheckout(req, {
          client,
          plan,
          sub: { ...sub, ROWID: sub.ROWID },
          usePaystackSubscription: shouldUsePaystackSubscriptionCheckout(sub),
        });
      }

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
        subscription: {
          ROWID: sub.ROWID,
          status: sub.status,
          amount_cents: promoResolved.amount_cents,
          promotion_name: promoResolved.promotion_name || safeStr(link.promotion_name),
          promotion_summary: promoResolved.summary || "",
          opening_amount_cents: opening,
        },
        promotion: promoResolved.public || null,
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
