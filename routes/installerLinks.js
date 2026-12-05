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
  escapeZcql,
  logActivity,
} = require("../catalyst/datastore");
const { requireAuth, requireStaff, safeStr } = require("../utils/authUtils");
const { nowUtcForCatalyst } = require("../utils/dateUtils");
const { sendEmail } = require("../services/email");

function portalBase() {
  return safeStr(process.env.PORTAL_BASE_URL || "http://localhost:5173").replace(/\/+$/, "");
}

function linkUrl(token) {
  return `${portalBase()}/join-installer/${encodeURIComponent(token)}`;
}

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/installer_links|installers/i.test(msg)) {
    return `${msg}. Add the installer_links and installers tables from datastore-schema.md, then try again.`;
  }
  return msg;
}

function isInactive(row) {
  return !row || String(row.active) === "false" || row.active === false;
}

function createInstallerLinksRouter() {
  const router = express.Router();

  router.get("/api/installer-links", requireAuth, requireStaff, async (req, res) => {
    try {
      const rows = await findMany(req, "installer_links", "", "CREATEDTIME DESC", 100, 0);
      const enriched = [];
      for (const row of rows) {
        let uses = null;
        try {
          const apps = await findMany(
            req,
            "installers",
            `installer_link_rowid='${escapeZcql(row.ROWID)}'`,
            "CREATEDTIME DESC",
            300,
            0,
          );
          uses = apps.length;
        } catch {
          uses = null;
        }
        enriched.push({ ...row, url: linkUrl(row.token), uses });
      }
      return res.json({ ok: true, rows: enriched });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/installer-links", requireAuth, requireStaff, async (req, res) => {
    try {
      const name = safeStr(req.body?.name);
      const note = safeStr(req.body?.note);
      if (!name) return res.status(400).json({ ok: false, error: "Name is required" });
      const token = crypto.randomBytes(12).toString("base64url");
      const row = await insertRow(req, "installer_links", {
        name,
        token,
        referred_by: "",
        note,
        active: true,
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
      });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "installer_link.create",
        entity_type: "installer_link",
        entity_rowid: String(row.ROWID),
        summary: `Created installer invite ${name}`,
      });
      return res.status(201).json({ ok: true, link: { ...row, token, url: linkUrl(row.token || token) } });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/installer-links/:id/active", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_links", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Link not found" });
      const active = !(String(row.active) === "false" || row.active === false);
      await updateRow(req, "installer_links", row.ROWID, { active: !active });
      const updated = await findByRowId(req, "installer_links", row.ROWID);
      return res.json({ ok: true, link: { ...updated, url: linkUrl(updated.token) } });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/installers", requireAuth, requireStaff, async (req, res) => {
    try {
      const rows = await findMany(req, "installers", "", "CREATEDTIME DESC", 200, 0);
      const safe = rows.map((row) => {
        const copy = { ...row };
        delete copy.password_hash;
        return copy;
      });
      return res.json({ ok: true, rows: safe });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/installers/:id/approve", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installers", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Application not found" });
      if (safeStr(row.status).toLowerCase() === "approved") {
        return res.json({ ok: true, installer: row });
      }
      if (safeStr(row.status).toLowerCase() === "rejected") {
        return res.status(400).json({ ok: false, error: "This application was rejected" });
      }
      const email = safeStr(row.email).toLowerCase();
      const existing = await findOne(req, "users", `email='${escapeZcql(email)}'`);
      if (existing) {
        return res.status(409).json({ ok: false, error: "A login already exists for this email" });
      }
      const user = await insertRow(req, "users", {
        email,
        name: safeStr(row.contact_name) || safeStr(row.company_name),
        role: "installer",
        password_hash: safeStr(row.password_hash),
        status: "active",
        created_at: nowUtcForCatalyst(),
      });
      await updateRow(req, "installers", row.ROWID, {
        status: "approved",
        user_rowid: String(user.ROWID),
      });
      const loginUrl = `${portalBase()}/login`;
      sendEmail({
        to: email,
        subject: "Your Manvic installer account is approved",
        html: `<p>Hi ${safeStr(row.contact_name) || "there"},</p><p>Your installer account for <strong>${safeStr(row.company_name)}</strong> is approved. Sign in with the email and password you chose when you applied.</p><p><a href="${loginUrl}">${loginUrl}</a></p>`,
        template: "installer_approved",
        req,
      }).catch((err) => console.error("installer_approve_email_failed", err));
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "installer.approve",
        entity_type: "installer",
        entity_rowid: String(row.ROWID),
        summary: `Approved installer ${email}`,
      });
      const updated = await findByRowId(req, "installers", row.ROWID);
      delete updated.password_hash;
      return res.json({ ok: true, installer: updated });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/installers/:id/reject", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installers", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Application not found" });
      if (safeStr(row.status).toLowerCase() === "approved") {
        return res.status(400).json({ ok: false, error: "An approved installer cannot be rejected here" });
      }
      await updateRow(req, "installers", row.ROWID, { status: "rejected" });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "installer.reject",
        entity_type: "installer",
        entity_rowid: String(row.ROWID),
        summary: `Rejected installer application ${row.email}`,
      });
      const updated = await findByRowId(req, "installers", row.ROWID);
      delete updated.password_hash;
      return res.json({ ok: true, installer: updated });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/join-installer/:token", async (req, res) => {
    try {
      const token = safeStr(req.params.token);
      const link = await findOne(req, "installer_links", `token='${escapeZcql(token)}'`);
      if (isInactive(link)) {
        return res.status(404).json({ ok: false, error: "This installer link is not available" });
      }
      return res.json({
        ok: true,
        link: { name: link.name, note: link.note || "" },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/join-installer/:token", async (req, res) => {
    try {
      const token = safeStr(req.params.token);
      const link = await findOne(req, "installer_links", `token='${escapeZcql(token)}'`);
      if (isInactive(link)) {
        return res.status(404).json({ ok: false, error: "This installer link is not available" });
      }
      const company_name = safeStr(req.body?.company_name);
      const contact_name = safeStr(req.body?.contact_name);
      const email = safeStr(req.body?.email).toLowerCase();
      const phone = safeStr(req.body?.phone);
      const password = safeStr(req.body?.password);
      if (!company_name || !contact_name || !email || !email.includes("@")) {
        return res.status(400).json({ ok: false, error: "Company, contact name, and email are required" });
      }
      if (password.length < 8) {
        return res.status(400).json({ ok: false, error: "Password must be at least 8 characters" });
      }
      const user = await findOne(req, "users", `email='${escapeZcql(email)}'`);
      if (user) return res.status(409).json({ ok: false, error: "An account with this email already exists" });
      const prior = await findMany(req, "installers", `email='${escapeZcql(email)}'`, "CREATEDTIME DESC", 20, 0);
      const openApp = prior.find((row) => safeStr(row.status).toLowerCase() !== "rejected");
      if (openApp) {
        return res.status(409).json({
          ok: false,
          error: "An application for this email is already in progress",
        });
      }
      const password_hash = await bcrypt.hash(password, 10);
      const row = await insertRow(req, "installers", {
        installer_link_rowid: String(link.ROWID),
        referred_by: "",
        company_name,
        contact_name,
        email,
        phone,
        password_hash,
        user_rowid: "",
        status: "pending",
        created_at: nowUtcForCatalyst(),
      });
      await logActivity(req, {
        actor_type: "installer",
        actor_email: email,
        action: "installer.apply",
        entity_type: "installer",
        entity_rowid: String(row.ROWID),
        summary: `Installer application ${company_name} via ${link.name}`,
      });
      return res.status(201).json({ ok: true, status: "pending" });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/installer/me", requireAuth, async (req, res) => {
    try {
      if (safeStr(req.user.role).toLowerCase() !== "installer") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const email = safeStr(req.user.email).toLowerCase();
      const row = await findOne(req, "installers", `email='${escapeZcql(email)}' AND status='approved'`);
      if (!row) return res.status(404).json({ ok: false, error: "Installer profile not found" });
      delete row.password_hash;
      let compliance = null;
      try {
        const { complianceForInstaller } = require("../services/installerCompliance");
        compliance = await complianceForInstaller(req, row.ROWID);
      } catch {
        compliance = null;
      }
      return res.json({ ok: true, installer: row, compliance });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createInstallerLinksRouter };
