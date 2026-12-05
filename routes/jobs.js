"use strict";

const express = require("express");
const path = require("path");
const multer = require("multer");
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
const { nowUtcForCatalyst, todayYmdSa } = require("../utils/dateUtils");
const { putBuffer, getObjectBuffer, safeFileName, bucketName } = require("../services/stratusStorage");
const { complianceForInstaller } = require("../services/installerCompliance");

const JOB_STATUSES = ["unassigned", "assigned", "outstanding", "completed"];
const ALLOWED_EXT = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/installer_jobs|job_evidence|due_date|location|needs_info|outstanding_action/i.test(msg)) {
    return `${msg}. Add the installer_jobs columns and job_evidence table from datastore-schema.md, then try again.`;
  }
  if (/bucket|stratus|STRATUS_BUCKET|app credentials|initialize the app|domain suffix/i.test(msg)) {
    return `${msg}. Set STRATUS_BUCKET and STRATUS_BUCKET_URL (copy the Development bucket URL from Catalyst → Stratus), then restart catalyst serve.`;
  }
  return msg;
}

/** Drop these first when Catalyst returns INVALID_INPUT / unknown column. */
const OPTIONAL_JOB_COLUMNS = [
  "completed_at",
  "due_date",
  "needs_info",
  "outstanding_action",
  "location",
  "installer_note",
  "note",
  "staff_message",
  "installer_rowid",
  "installer_name",
  "created_at",
  "updated_at",
];

function isUnknownJobColumn(err, column) {
  const msg = String(err?.message || err);
  const col = String(column || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    new RegExp(`(?:Unk(?:n)?own\\s+Column|Invalid column name)\\s+${col}`, "i").test(msg) ||
    (new RegExp(`\\b${col}\\b`, "i").test(msg) && /Unk(?:n)?own|Invalid column|INVALID_INPUT|Invalid input value/i.test(msg))
  );
}

/**
 * Catalyst rejects empty strings on Date / DateTime / some Var Char columns with
 * "Invalid input value for column name" (no column named). Omit blanks entirely.
 */
function compactJobPayload(data) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    out[key] = value;
  }
  return out;
}

function isInvalidJobInput(err) {
  return /INVALID_INPUT|Invalid input value|Invalid column name|Unk(?:n)?own\s+Column/i.test(
    String(err?.message || err),
  );
}

async function retryDropOptionalJobColumn(err, payload, label) {
  const msg = String(err?.message || err);
  console.error(label, msg, "| keys:", Object.keys(payload));
  let dropped = null;
  for (const col of OPTIONAL_JOB_COLUMNS) {
    if (col in payload && isUnknownJobColumn(err, col)) {
      dropped = col;
      break;
    }
  }
  if (!dropped && isInvalidJobInput(err)) {
    for (const col of OPTIONAL_JOB_COLUMNS) {
      if (col in payload) {
        dropped = col;
        break;
      }
    }
  }
  if (!dropped) return false;
  console.error(label, "dropping column", dropped);
  delete payload[dropped];
  return true;
}

/** Update installer_jobs, dropping optional columns Catalyst rejects. */
async function updateJobRow(req, rowId, data) {
  const payload = compactJobPayload(data);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await updateRow(req, "installer_jobs", rowId, payload);
      return;
    } catch (err) {
      if (!(await retryDropOptionalJobColumn(err, payload, "job_update_failed"))) throw err;
    }
  }
  await updateRow(req, "installer_jobs", rowId, payload);
}

/** Insert installer_jobs, omitting blanks and optional columns Catalyst rejects. */
async function insertJobRow(req, data) {
  const payload = compactJobPayload(data);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      return await insertRow(req, "installer_jobs", payload);
    } catch (err) {
      if (!(await retryDropOptionalJobColumn(err, payload, "job_insert_failed"))) throw err;
    }
  }
  return insertRow(req, "installer_jobs", payload);
}

async function installerProfile(req) {
  const email = safeStr(req.user?.email).toLowerCase();
  if (!email) return null;
  return findOne(req, "installers", `email='${escapeZcql(email)}' AND status='approved'`);
}

function clientLocation(client) {
  if (!client) return "";
  return (
    safeStr(client.property_address) ||
    safeStr(client.billing_address) ||
    [safeStr(client.site_name), safeStr(client.unit)].filter(Boolean).join(" · ")
  );
}

function inDateRange(row, from, to, field) {
  const value = safeStr(row?.[field] || row?.allocation_date || row?.CREATEDTIME).slice(0, 10);
  if (!value) return true;
  if (from && value < from) return false;
  if (to && value > to) return false;
  return true;
}

async function evidenceForJobs(req, jobs) {
  const out = {};
  for (const job of jobs) {
    try {
      out[String(job.ROWID)] = await findMany(
        req,
        "job_evidence",
        `job_rowid='${escapeZcql(job.ROWID)}'`,
        "CREATEDTIME DESC",
        50,
        0,
      );
    } catch {
      out[String(job.ROWID)] = [];
    }
  }
  return out;
}

function createJobsRouter() {
  const router = express.Router();

  router.get("/api/jobs", requireAuth, requireStaff, async (req, res) => {
    try {
      const status = safeStr(req.query.status).toLowerCase();
      let where = "";
      if (status && JOB_STATUSES.includes(status)) {
        where = `status='${escapeZcql(status)}'`;
      }
      const rows = await findMany(req, "installer_jobs", where, "CREATEDTIME DESC", 200, 0);
      const evidence = await evidenceForJobs(req, rows);
      return res.json({
        ok: true,
        rows: rows.map((row) => ({ ...row, evidence: evidence[String(row.ROWID)] || [] })),
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/jobs/:id", requireAuth, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_jobs", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Job not found" });
      const role = safeStr(req.user.role).toLowerCase();
      if (role === "installer") {
        const me = await installerProfile(req);
        if (!me || !row.installer_rowid || String(me.ROWID) !== String(row.installer_rowid)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      } else if (role !== "admin" && role !== "staff") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const evidenceMap = await evidenceForJobs(req, [row]);
      return res.json({
        ok: true,
        job: { ...row, evidence: evidenceMap[String(row.ROWID)] || [] },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/jobs", requireAuth, requireStaff, async (req, res) => {
    try {
      const subscription_rowid = safeStr(req.body?.subscription_rowid);
      const installer_rowid = safeStr(req.body?.installer_rowid);
      const note = safeStr(req.body?.note);
      const outstanding_action = safeStr(req.body?.outstanding_action);
      const allocation_date = safeStr(req.body?.allocation_date) || todayYmdSa();
      const due_date = safeStr(req.body?.due_date);
      let location = safeStr(req.body?.location);
      if (!subscription_rowid) {
        return res.status(400).json({ ok: false, error: "Subscription is required" });
      }
      const sub = await findByRowId(req, "subscriptions", subscription_rowid);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });

      let installer = null;
      if (installer_rowid) {
        installer = await findByRowId(req, "installers", installer_rowid);
        if (!installer || safeStr(installer.status).toLowerCase() !== "approved") {
          return res.status(400).json({ ok: false, error: "Choose an approved installer" });
        }
        const compliance = await complianceForInstaller(req, installer.ROWID);
        if (!compliance.ready_for_jobs) {
          return res.status(400).json({
            ok: false,
            error:
              "This installer has not completed licence compliance yet. Approve PSIRA, company registration, and responsible-person ID under Installer licences.",
            compliance,
          });
        }
      }

      const client = await findByRowId(req, "clients", sub.client_rowid);
      if (!location) location = clientLocation(client);
      const status = installer ? "assigned" : "unassigned";
      const clientRowId = safeStr(sub.client_rowid);
      if (!clientRowId) {
        return res.status(400).json({ ok: false, error: "Subscription has no client linked" });
      }
      // Omit empty strings / false defaults — Catalyst Date/DateTime reject "".
      const row = await insertJobRow(req, {
        subscription_rowid,
        client_rowid: clientRowId,
        client_name: safeStr(client?.name) || "Client",
        ...(installer
          ? {
              installer_rowid: String(installer.ROWID),
              installer_name: safeStr(installer.company_name) || safeStr(installer.contact_name),
            }
          : {}),
        status,
        allocation_date,
        ...(due_date ? { due_date } : {}),
        ...(location ? { location } : {}),
        outstanding_action: outstanding_action || "Confirm site visit and complete installation",
        ...(note ? { note } : {}),
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
        updated_at: nowUtcForCatalyst(),
      });
      await updateRow(req, "subscriptions", sub.ROWID, {
        installation_company: installer ? safeStr(installer.company_name) : "",
        allocation_date,
        allocation_status: status,
        updated_at: nowUtcForCatalyst(),
      }).catch(() => {});
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "job.create",
        entity_type: "installer_job",
        entity_rowid: String(row.ROWID),
        summary: installer
          ? `Created job for ${row.client_name}, assigned to ${row.installer_name}`
          : `Created unassigned job for ${row.client_name}`,
      });
      return res.status(201).json({ ok: true, job: row });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  /** Staff: edit job details (due, location, outstanding action, notes). */
  router.patch("/api/jobs/:id", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_jobs", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Job not found" });
      if (safeStr(row.status).toLowerCase() === "completed") {
        return res.status(400).json({ ok: false, error: "A completed job cannot be edited" });
      }
      const updates = { updated_at: nowUtcForCatalyst() };
      if (req.body?.allocation_date !== undefined) {
        updates.allocation_date = safeStr(req.body.allocation_date) || safeStr(row.allocation_date);
      }
      if (req.body?.due_date !== undefined) updates.due_date = safeStr(req.body.due_date);
      if (req.body?.location !== undefined) updates.location = safeStr(req.body.location);
      if (req.body?.outstanding_action !== undefined) {
        updates.outstanding_action = safeStr(req.body.outstanding_action);
      }
      if (req.body?.note !== undefined) updates.note = safeStr(req.body.note);
      if (req.body?.installer_note !== undefined) {
        updates.installer_note = safeStr(req.body.installer_note);
      }
      const editable = ["allocation_date", "due_date", "location", "outstanding_action", "note", "installer_note"];
      if (!editable.some((key) => key in updates)) {
        return res.status(400).json({ ok: false, error: "Nothing to update" });
      }
      await updateJobRow(req, row.ROWID, updates);
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "job.update",
        entity_type: "installer_job",
        entity_rowid: String(row.ROWID),
        summary: `Updated job details for ${row.client_name || "client"}`,
      });
      return res.json({ ok: true, job: await findByRowId(req, "installer_jobs", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  /** Staff: assign or reassign an installer on an existing job. */
  router.post("/api/jobs/:id/assign", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_jobs", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Job not found" });
      if (safeStr(row.status).toLowerCase() === "completed") {
        return res.status(400).json({ ok: false, error: "A completed job cannot be reassigned" });
      }
      const installer_rowid = safeStr(req.body?.installer_rowid);
      if (!installer_rowid) {
        return res.status(400).json({ ok: false, error: "Choose an installer" });
      }
      const installer = await findByRowId(req, "installers", installer_rowid);
      if (!installer || safeStr(installer.status).toLowerCase() !== "approved") {
        return res.status(400).json({ ok: false, error: "Choose an approved installer" });
      }
      const compliance = await complianceForInstaller(req, installer.ROWID);
      if (!compliance.ready_for_jobs) {
        return res.status(400).json({
          ok: false,
          error:
            "This installer has not completed licence compliance yet. Approve required documents under Installer licences first.",
          compliance,
        });
      }
      const installer_name = safeStr(installer.company_name) || safeStr(installer.contact_name);
      const nextStatus = safeStr(row.status).toLowerCase() === "unassigned" ? "assigned" : safeStr(row.status).toLowerCase() || "assigned";
      await updateRow(req, "installer_jobs", row.ROWID, {
        installer_rowid: String(installer.ROWID),
        installer_name,
        status: nextStatus === "unassigned" ? "assigned" : nextStatus,
        updated_at: nowUtcForCatalyst(),
      });
      if (row.subscription_rowid) {
        await updateRow(req, "subscriptions", row.subscription_rowid, {
          installation_company: safeStr(installer.company_name),
          allocation_status: nextStatus === "unassigned" ? "assigned" : nextStatus,
          updated_at: nowUtcForCatalyst(),
        }).catch(() => {});
      }
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "job.assign",
        entity_type: "installer_job",
        entity_rowid: String(row.ROWID),
        summary: `Assigned job for ${row.client_name} to ${installer_name}`,
      });
      return res.json({ ok: true, job: await findByRowId(req, "installer_jobs", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/jobs/:id/status", requireAuth, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_jobs", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Job not found" });
      const status = safeStr(req.body?.status).toLowerCase();
      const installer_note = safeStr(req.body?.installer_note);
      if (!JOB_STATUSES.includes(status) || status === "unassigned") {
        return res.status(400).json({ ok: false, error: "Status must be assigned, outstanding, or completed" });
      }
      const role = safeStr(req.user.role).toLowerCase();
      if (role === "installer") {
        const me = await installerProfile(req);
        if (!me || !row.installer_rowid || String(me.ROWID) !== String(row.installer_rowid)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      } else if (role !== "admin" && role !== "staff") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      if (!safeStr(row.installer_rowid) && (role === "admin" || role === "staff")) {
        return res.status(400).json({ ok: false, error: "Assign an installer before changing job status" });
      }
      const updates = {
        status,
        updated_at: nowUtcForCatalyst(),
      };
      if (req.body?.installer_note !== undefined) updates.installer_note = installer_note;
      if (req.body?.outstanding_action !== undefined) {
        updates.outstanding_action = safeStr(req.body.outstanding_action);
      }
      if (req.body?.note !== undefined && (role === "admin" || role === "staff")) {
        updates.note = safeStr(req.body.note);
      }
      if (status === "completed") {
        if (role === "installer") {
          let evidenceCount = 0;
          try {
            const files = await findMany(
              req,
              "job_evidence",
              `job_rowid='${escapeZcql(row.ROWID)}'`,
              "CREATEDTIME DESC",
              1,
              0,
            );
            evidenceCount = files.length;
          } catch {
            evidenceCount = 0;
          }
          if (!evidenceCount) {
            return res.status(400).json({
              ok: false,
              error: "Upload evidence before marking this job complete",
            });
          }
        }
        updates.completed_at = nowUtcForCatalyst();
        updates.needs_info = false;
      }
      if (status === "outstanding" && !safeStr(updates.outstanding_action || row.outstanding_action)) {
        updates.outstanding_action = "Complete remaining site work";
      }
      await updateJobRow(req, row.ROWID, updates);
      if (row.subscription_rowid) {
        await updateRow(req, "subscriptions", row.subscription_rowid, {
          allocation_status: status,
          updated_at: nowUtcForCatalyst(),
        }).catch(() => {});
      }
      return res.json({ ok: true, job: await findByRowId(req, "installer_jobs", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/jobs/:id/needs-info", requireAuth, requireStaff, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_jobs", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Job not found" });
      const staff_message = safeStr(req.body?.staff_message || req.body?.note);
      const needs_info = req.body?.needs_info !== false && req.body?.needs_info !== "false";
      if (needs_info && !staff_message) {
        return res.status(400).json({ ok: false, error: "Say what information is still needed" });
      }
      // Store the request text in `note` (existing column). Do not write `staff_message`
      // unless that optional column has been added in Catalyst.
      const updates = {
        needs_info,
        updated_at: nowUtcForCatalyst(),
      };
      if (needs_info) updates.note = staff_message;
      await updateJobRow(req, row.ROWID, updates);
      return res.json({ ok: true, job: await findByRowId(req, "installer_jobs", row.ROWID) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/jobs/:id/evidence", requireAuth, (req, res, next) => {
    upload.single("file")(req, res, (err) => {
      if (err) return res.status(400).json({ ok: false, error: "Use a PDF or image under 8 MB" });
      return next();
    });
  }, async (req, res) => {
    try {
      const row = await findByRowId(req, "installer_jobs", req.params.id);
      if (!row) return res.status(404).json({ ok: false, error: "Job not found" });
      const role = safeStr(req.user.role).toLowerCase();
      if (role === "installer") {
        const me = await installerProfile(req);
        if (!me || String(me.ROWID) !== String(row.installer_rowid)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      } else if (role !== "admin" && role !== "staff") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const file = req.file;
      if (!file?.buffer?.length) return res.status(400).json({ ok: false, error: "Choose a file to upload" });
      const originalName = safeFileName(file.originalname);
      const originalExt = path.extname(originalName).toLowerCase();
      if (!ALLOWED_EXT.has(originalExt)) {
        return res.status(400).json({ ok: false, error: "Upload a PDF, PNG, JPG, or WEBP file" });
      }
      // Optional rename from the form; keep the original extension if the new name has none / a bad one.
      let filename = safeFileName(req.body?.display_name || originalName) || originalName;
      const renamedExt = path.extname(filename).toLowerCase();
      if (!ALLOWED_EXT.has(renamedExt)) {
        filename = `${path.basename(filename, path.extname(filename)) || "evidence"}${originalExt}`;
        filename = safeFileName(filename);
      }
      const key = `jobs/${row.ROWID}/${Date.now()}-${filename}`;
      const stored = await putBuffer(req, {
        key,
        buffer: file.buffer,
        contentType: safeStr(file.mimetype) || "application/octet-stream",
      });
      const evidence = await insertRow(req, "job_evidence", {
        job_rowid: String(row.ROWID),
        file_name: filename,
        bucket_name: stored.bucket_name,
        object_key: stored.object_key,
        content_type: safeStr(file.mimetype) || "application/octet-stream",
        uploaded_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
      });
      if (String(row.needs_info) === "true" || row.needs_info === true) {
        await updateJobRow(req, row.ROWID, {
          needs_info: false,
          updated_at: nowUtcForCatalyst(),
        }).catch(() => {});
      }
      return res.status(201).json({ ok: true, evidence });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/jobs/evidence/:id/file", requireAuth, async (req, res) => {
    try {
      const evidence = await findByRowId(req, "job_evidence", req.params.id);
      if (!evidence) return res.status(404).json({ ok: false, error: "Evidence not found" });
      const job = await findByRowId(req, "installer_jobs", evidence.job_rowid);
      if (!job) return res.status(404).json({ ok: false, error: "Job not found" });
      const role = safeStr(req.user.role).toLowerCase();
      if (role === "installer") {
        const me = await installerProfile(req);
        if (!me || String(me.ROWID) !== String(job.installer_rowid)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      } else if (role !== "admin" && role !== "staff") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const data = await getObjectBuffer(req, safeStr(evidence.bucket_name) || bucketName(), evidence.object_key);
      res.setHeader("Content-Type", safeStr(evidence.content_type) || "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileName(evidence.file_name)}"`);
      return res.send(data);
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.get("/api/installer/jobs", requireAuth, async (req, res) => {
    try {
      if (safeStr(req.user.role).toLowerCase() !== "installer") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const me = await installerProfile(req);
      if (!me) return res.status(404).json({ ok: false, error: "Installer profile not found" });
      const status = safeStr(req.query.status).toLowerCase();
      const from = safeStr(req.query.from);
      const to = safeStr(req.query.to);
      const all = await findMany(
        req,
        "installer_jobs",
        `installer_rowid='${escapeZcql(me.ROWID)}'`,
        "CREATEDTIME DESC",
        300,
        0,
      );
      const counts = {
        assigned: all.filter((r) => r.status === "assigned").length,
        outstanding: all.filter((r) => r.status === "outstanding").length,
        completed: all.filter((r) => r.status === "completed").length,
        needs_info: all.filter((r) => String(r.needs_info) === "true" || r.needs_info === true).length,
      };
      let rows = all;
      if (status && JOB_STATUSES.includes(status)) {
        rows = rows.filter((row) => safeStr(row.status).toLowerCase() === status);
      }
      if (from || to) {
        const field = status === "completed" ? "completed_at" : "due_date";
        rows = rows.filter((row) => inDateRange(row, from, to, field));
      }
      const evidence = await evidenceForJobs(req, rows);
      const enriched = rows.map((row) => ({ ...row, evidence: evidence[String(row.ROWID)] || [] }));
      const installer = { ...me };
      delete installer.password_hash;
      return res.json({ ok: true, rows: enriched, counts, installer });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createJobsRouter, JOB_STATUSES, installerProfile };
