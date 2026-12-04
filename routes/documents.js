"use strict";

const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const multer = require("multer");
const { Stratus } = require("@zcatalyst/stratus");
const { findByRowId, findMany, insertRow, updateRow, escapeZcql, logActivity } = require("../catalyst/datastore");
const { requireAuth, requireStaff, isStaff, safeStr } = require("../utils/authUtils");
const { nowUtcForCatalyst } = require("../utils/dateUtils");

const STATUSES = ["pending", "received", "approved", "resubmit"];
const ALLOWED_EXT = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/client_documents|consent_records/i.test(msg)) {
    return `${msg}. Add the client_documents and consent_records tables from datastore-schema.md, then try again.`;
  }
  if (/bucket|stratus|STRATUS_BUCKET/i.test(msg)) {
    return `${msg}. In Catalyst, open Stratus and use Create Bucket, then set STRATUS_BUCKET to that bucket name.`;
  }
  return msg;
}

function safeFileName(name) {
  const base = path.basename(String(name || "document")).replace(/[^\w.\-]+/g, "_").slice(0, 80);
  return base || "document";
}

function clientScope(req) {
  return safeStr(req.user?.client_rowid || req.user?.clientRowId);
}

function bucketName() {
  const name = safeStr(process.env.STRATUS_BUCKET);
  if (!name) {
    throw new Error("STRATUS_BUCKET is not set. Create a bucket in Catalyst Stratus, then set STRATUS_BUCKET to its name.");
  }
  return name;
}

function objectKey(clientId, filename) {
  return `clients/${clientId}/${Date.now()}-${safeFileName(filename)}`;
}

function documentsBucket(name) {
  return new Stratus().bucket(name || bucketName());
}

function createDocumentsRouter() {
  const router = express.Router();

  router.get("/api/documents", requireAuth, async (req, res) => {
    try {
      const role = safeStr(req.user.role).toLowerCase();
      if (role !== "admin" && role !== "staff" && role !== "client") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      let where = "";
      if (!isStaff(req.user)) {
        const id = clientScope(req);
        if (!id) return res.status(403).json({ ok: false, error: "Client account not linked" });
        where = `client_rowid='${escapeZcql(id)}'`;
      } else if (safeStr(req.query.client_rowid)) {
        where = `client_rowid='${escapeZcql(req.query.client_rowid)}'`;
      }
      const status = safeStr(req.query.status).toLowerCase();
      if (status && STATUSES.includes(status)) {
        where = where ? `${where} AND status='${escapeZcql(status)}'` : `status='${escapeZcql(status)}'`;
      }
      const rows = await findMany(req, "client_documents", where, "CREATEDTIME DESC", 200, 0);
      return res.json({ ok: true, rows });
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
    const tmpPath = path.join(os.tmpdir(), `manvic-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    try {
      if (safeStr(req.user.role).toLowerCase() !== "client") {
        return res.status(403).json({ ok: false, error: "Only the subscriber can upload a document" });
      }
      const clientId = clientScope(req);
      if (!clientId) return res.status(403).json({ ok: false, error: "Client account not linked" });
      const file = req.file;
      if (!file?.buffer?.length) return res.status(400).json({ ok: false, error: "Choose a file to upload" });
      const filename = safeFileName(file.originalname);
      const ext = path.extname(filename).toLowerCase();
      if (!ALLOWED_EXT.has(ext)) {
        return res.status(400).json({ ok: false, error: "Upload a PDF, PNG, JPG, or WEBP file" });
      }
      const client = await findByRowId(req, "clients", clientId);
      if (!client) return res.status(404).json({ ok: false, error: "Client not found" });

      const key = objectKey(clientId, filename);
      const storedBucket = bucketName();
      fs.writeFileSync(tmpPath, file.buffer);
      await documentsBucket(storedBucket).putObject(key, fs.createReadStream(tmpPath), {
        contentType: safeStr(file.mimetype) || "application/octet-stream",
        contentLength: file.buffer.length,
      });

      const title = safeStr(req.body?.title) || filename;
      const row = await insertRow(req, "client_documents", {
        client_rowid: clientId,
        client_name: safeStr(client.name),
        title,
        file_name: filename,
        bucket_name: storedBucket,
        object_key: key,
        content_type: safeStr(file.mimetype) || "application/octet-stream",
        status: "pending",
        note: "",
        uploaded_by: safeStr(req.user.email),
        reviewed_by: "",
        created_at: nowUtcForCatalyst(),
        reviewed_at: "",
      });

      await logActivity(req, {
        actor_type: "client",
        actor_email: req.user.email,
        action: "document.upload",
        entity_type: "client_document",
        entity_rowid: String(row.ROWID),
        summary: `${client.name} uploaded ${title}`,
      });

      return res.status(201).json({ ok: true, document: row });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    } finally {
      fs.unlink(tmpPath, () => {});
    }
  });

  router.get("/api/documents/:id/file", requireAuth, async (req, res) => {
    try {
      const row = await findByRowId(req, "client_documents", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Document not found" });
      if (!isStaff(req.user) && String(row.client_rowid) !== clientScope(req)) {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const key = safeStr(row.object_key);
      const name = safeStr(row.bucket_name) || bucketName();
      if (!key) return res.status(404).json({ ok: false, error: "This file is no longer available" });
      const data = await documentsBucket(name).getObject(key);
      const filename = safeFileName(row.file_name || "document");
      res.setHeader("Content-Type", safeStr(row.content_type) || "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      if (data && typeof data.pipe === "function") return data.pipe(res);
      return res.send(Buffer.isBuffer(data) ? data : Buffer.from(data));
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/documents/:id/status", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "client_documents", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Document not found" });
      const status = safeStr(req.body?.status).toLowerCase();
      const note = safeStr(req.body?.note);
      if (!STATUSES.includes(status)) {
        return res.status(400).json({ ok: false, error: "Choose pending, received, approved, or resubmit" });
      }
      if (status === "resubmit" && !note) {
        return res.status(400).json({ ok: false, error: "Add a note explaining what to resubmit" });
      }
      await updateRow(req, "client_documents", row.ROWID, {
        status,
        note,
        reviewed_by: safeStr(req.user.email),
        reviewed_at: nowUtcForCatalyst(),
      });
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "document.status",
        entity_type: "client_document",
        entity_rowid: String(row.ROWID),
        summary: `Marked ${row.title || row.file_name} as ${status}`,
      });
      return res.json({ ok: true, document: await findByRowId(req, "client_documents", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createDocumentsRouter };
