"use strict";

const express = require("express");
const path = require("path");
const multer = require("multer");
const { findByRowId, findMany, insertRow, updateRow, escapeZcql, logActivity } = require("../catalyst/datastore");
const { requireAuth, requireStaff, isStaff, safeStr } = require("../utils/authUtils");
const { nowUtcForCatalyst } = require("../utils/dateUtils");
const { putBuffer, getObjectBuffer, safeFileName, bucketName } = require("../services/stratusStorage");
const { installerProfile } = require("./jobs");
const {
  normalizeType,
  complianceForInstaller,
  summarizeCompliance,
  REQUIRED_TYPES,
} = require("../services/installerCompliance");

const TABLE = "installer_documents";
const STATUSES = ["pending", "received", "approved", "resubmit"];
const ALLOWED_EXT = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/installer_documents/i.test(msg)) {
    return `${msg}. Add the installer_documents table from datastore-schema.md (section 17), then try again.`;
  }
  if (/bucket|stratus|STRATUS_BUCKET|app credentials|initialize the app|domain suffix/i.test(msg)) {
    return `${msg}. Set STRATUS_BUCKET and STRATUS_BUCKET_URL (copy the Development bucket URL from Catalyst → Stratus), then restart catalyst serve.`;
  }
  return msg;
}

function installerLabel(installer) {
  if (!installer) return "";
  return safeStr(installer.company_name) || safeStr(installer.contact_name) || safeStr(installer.email);
}

function objectKey(installerId, filename) {
  return `installers/${installerId}/${Date.now()}-${safeFileName(filename)}`;
}

async function insertDocumentRow(req, payload) {
  try {
    return await insertRow(req, TABLE, payload);
  } catch (err) {
    const msg = String(err?.message || err);
    if (/document_type|expiry_date/i.test(msg)) {
      const lean = { ...payload };
      delete lean.document_type;
      delete lean.expiry_date;
      return insertRow(req, TABLE, lean);
    }
    throw err;
  }
}

async function assertInstallerCanAccess(req, installerRowid) {
  const role = safeStr(req.user.role).toLowerCase();
  if (isStaff(req.user)) return true;
  if (role !== "installer") return false;
  const me = await installerProfile(req);
  return Boolean(me && String(me.ROWID) === String(installerRowid));
}

function createDocumentsRouter() {
  const router = express.Router();

  router.get("/api/documents", requireAuth, async (req, res) => {
    try {
      const role = safeStr(req.user.role).toLowerCase();
      if (role !== "admin" && role !== "staff" && role !== "installer") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      let where = "";
      if (!isStaff(req.user)) {
        const me = await installerProfile(req);
        if (!me) return res.status(403).json({ ok: false, error: "Approved installer profile required" });
        where = `installer_rowid='${escapeZcql(me.ROWID)}'`;
      } else if (safeStr(req.query.installer_rowid)) {
        where = `installer_rowid='${escapeZcql(req.query.installer_rowid)}'`;
      }
      const status = safeStr(req.query.status).toLowerCase();
      if (status && STATUSES.includes(status)) {
        where = where ? `${where} AND status='${escapeZcql(status)}'` : `status='${escapeZcql(status)}'`;
      }
      const rows = await findMany(req, TABLE, where, "CREATEDTIME DESC", 200, 0);
      let compliance = null;
      if (!isStaff(req.user)) {
        const me = await installerProfile(req);
        if (me) compliance = summarizeCompliance(rows);
      }
      return res.json({ ok: true, rows, compliance });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/documents/compliance", requireAuth, async (req, res) => {
    try {
      const role = safeStr(req.user.role).toLowerCase();
      let installerRowid = safeStr(req.query.installer_rowid);
      if (!isStaff(req.user)) {
        if (role !== "installer") return res.status(403).json({ ok: false, error: "Forbidden" });
        const me = await installerProfile(req);
        if (!me) return res.status(403).json({ ok: false, error: "Approved installer profile required" });
        installerRowid = String(me.ROWID);
      }
      if (!installerRowid) {
        return res.status(400).json({ ok: false, error: "installer_rowid is required for staff" });
      }
      const compliance = await complianceForInstaller(req, installerRowid);
      return res.json({ ok: true, compliance, catalog: REQUIRED_TYPES });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/documents/compliance-summary", requireAuth, requireStaff, async (req, res) => {
    try {
      const installers = await findMany(req, "installers", "status='approved'", "CREATEDTIME DESC", 300, 0);
      const summaries = {};
      for (const inst of installers) {
        const compliance = await complianceForInstaller(req, inst.ROWID);
        summaries[String(inst.ROWID)] = {
          ...compliance,
          installer_name: installerLabel(inst),
        };
      }
      return res.json({ ok: true, summaries });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/documents", requireAuth, (req, res, next) => {
    upload.single("file")(req, res, (err) => {
      if (err) {
        return res.status(400).json({ ok: false, error: "Use a PDF or image under 8 MB" });
      }
      return next();
    });
  }, async (req, res) => {
    try {
      if (safeStr(req.user.role).toLowerCase() !== "installer") {
        return res.status(403).json({ ok: false, error: "Only installers can upload licence documents" });
      }
      const installer = await installerProfile(req);
      if (!installer) {
        return res.status(403).json({ ok: false, error: "Your installer account must be approved before uploading" });
      }
      const file = req.file;
      if (!file?.buffer?.length) return res.status(400).json({ ok: false, error: "Choose a file to upload" });
      const filename = safeFileName(file.originalname);
      const ext = path.extname(filename).toLowerCase();
      if (!ALLOWED_EXT.has(ext)) {
        return res.status(400).json({ ok: false, error: "Upload a PDF, PNG, JPG, or WEBP file" });
      }

      const key = objectKey(installer.ROWID, filename);
      const stored = await putBuffer(req, {
        key,
        buffer: file.buffer,
        contentType: safeStr(file.mimetype) || "application/octet-stream",
      });

      const document_type = normalizeType(req.body?.document_type);
      const expiry_date = safeStr(req.body?.expiry_date);
      const typeMeta = REQUIRED_TYPES.find((t) => t.id === document_type);
      const title =
        safeStr(req.body?.title) ||
        (typeMeta ? typeMeta.label : "") ||
        filename;
      const label = installerLabel(installer);
      const row = await insertDocumentRow(req, {
        installer_rowid: String(installer.ROWID),
        installer_name: label,
        document_type,
        expiry_date,
        title,
        file_name: filename,
        bucket_name: stored.bucket_name,
        object_key: stored.object_key,
        content_type: safeStr(file.mimetype) || "application/octet-stream",
        status: "pending",
        note: "",
        uploaded_by: safeStr(req.user.email),
        reviewed_by: "",
        created_at: nowUtcForCatalyst(),
        reviewed_at: "",
      });

      await logActivity(req, {
        actor_type: "installer",
        actor_email: req.user.email,
        action: "installer_document.upload",
        entity_type: "installer_document",
        entity_rowid: String(row.ROWID),
        summary: `${label} uploaded ${title}`,
      });

      return res.status(201).json({ ok: true, document: row });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/documents/:id/file", requireAuth, async (req, res) => {
    try {
      const row = await findByRowId(req, TABLE, req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Document not found" });
      if (!(await assertInstallerCanAccess(req, row.installer_rowid))) {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const key = safeStr(row.object_key);
      if (!key) return res.status(404).json({ ok: false, error: "This file is no longer available" });
      const data = await getObjectBuffer(req, safeStr(row.bucket_name) || bucketName(), key);
      const filename = safeFileName(row.file_name || "document");
      res.setHeader("Content-Type", safeStr(row.content_type) || "application/octet-stream");
      const inline =
        safeStr(req.query.disposition).toLowerCase() === "inline" || safeStr(req.query.preview) === "1";
      res.setHeader(
        "Content-Disposition",
        `${inline ? "inline" : "attachment"}; filename="${filename}"`,
      );
      return res.send(data);
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/documents/:id/status", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, TABLE, req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Document not found" });
      const status = safeStr(req.body?.status).toLowerCase();
      const note = safeStr(req.body?.note);
      if (!STATUSES.includes(status)) {
        return res.status(400).json({ ok: false, error: "Choose pending, received, approved, or resubmit" });
      }
      if (status === "resubmit" && !note) {
        return res.status(400).json({ ok: false, error: "Add a note explaining what to resubmit" });
      }
      await updateRow(req, TABLE, row.ROWID, {
        status,
        note,
        reviewed_by: safeStr(req.user.email),
        reviewed_at: nowUtcForCatalyst(),
      });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "installer_document.status",
        entity_type: "installer_document",
        entity_rowid: String(row.ROWID),
        summary: `Marked ${row.title || row.file_name} as ${status} (${row.installer_name || "installer"})`,
      });
      return res.json({ ok: true, document: await findByRowId(req, TABLE, row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createDocumentsRouter };