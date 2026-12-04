"use strict";

const express = require("express");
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

const JOB_STATUSES = ["assigned", "outstanding", "completed"];

function schemaHint(err) {
  const msg = String(err?.message || err);
  if (/installer_jobs|referred_by|distributor|installation_company|allocation_/i.test(msg)) {
    return `${msg}. Add the partner columns and installer_jobs table from datastore-schema.md, then try again.`;
  }
  return msg;
}

async function installerProfile(req) {
  const email = safeStr(req.user?.email).toLowerCase();
  if (!email) return null;
  return findOne(req, "installers", `email='${escapeZcql(email)}' AND status='approved'`);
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
      return res.json({ ok: true, rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  router.post("/api/jobs", requireAuth, requireStaff, async (req, res) => {
    try {
      const subscription_rowid = safeStr(req.body?.subscription_rowid);
      const installer_rowid = safeStr(req.body?.installer_rowid);
      const note = safeStr(req.body?.note);
      const allocation_date = safeStr(req.body?.allocation_date) || todayYmdSa();
      if (!subscription_rowid || !installer_rowid) {
        return res.status(400).json({ ok: false, error: "Subscription and installer are required" });
      }
      const sub = await findByRowId(req, "subscriptions", subscription_rowid);
      if (!sub) return res.status(404).json({ ok: false, error: "Subscription not found" });
      const installer = await findByRowId(req, "installers", installer_rowid);
      if (!installer || safeStr(installer.status).toLowerCase() !== "approved") {
        return res.status(400).json({ ok: false, error: "Choose an approved installer" });
      }
      const client = await findByRowId(req, "clients", sub.client_rowid);
      const row = await insertRow(req, "installer_jobs", {
        subscription_rowid,
        client_rowid: String(sub.client_rowid || ""),
        client_name: safeStr(client?.name),
        installer_rowid: String(installer.ROWID),
        installer_name: safeStr(installer.company_name) || safeStr(installer.contact_name),
        status: "assigned",
        allocation_date,
        note,
        installer_note: "",
        created_by: safeStr(req.user.email),
        created_at: nowUtcForCatalyst(),
        updated_at: nowUtcForCatalyst(),
      });
      await updateRow(req, "subscriptions", sub.ROWID, {
        installation_company: safeStr(installer.company_name),
        allocation_date,
        allocation_status: "assigned",
        updated_at: nowUtcForCatalyst(),
      }).catch(() => {});
      await logActivity(req, {
        actor_type: req.user.role,
        actor_email: req.user.email,
        action: "job.create",
        entity_type: "installer_job",
        entity_rowid: String(row.ROWID),
        summary: `Assigned job to ${row.installer_name} for ${row.client_name}`,
      });
      return res.status(201).json({ ok: true, job: row });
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
      if (!JOB_STATUSES.includes(status)) {
        return res.status(400).json({ ok: false, error: "Status must be assigned, outstanding, or completed" });
      }
      const role = safeStr(req.user.role).toLowerCase();
      if (role === "installer") {
        const me = await installerProfile(req);
        if (!me || String(me.ROWID) !== String(row.installer_rowid)) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
      } else if (role !== "admin" && role !== "staff") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const updates = {
        status,
        updated_at: nowUtcForCatalyst(),
      };
      if (req.body?.installer_note !== undefined) updates.installer_note = installer_note;
      if (req.body?.note !== undefined && (role === "admin" || role === "staff")) {
        updates.note = safeStr(req.body.note);
      }
      await updateRow(req, "installer_jobs", row.ROWID, updates);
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

  router.get("/api/installer/jobs", requireAuth, async (req, res) => {
    try {
      if (safeStr(req.user.role).toLowerCase() !== "installer") {
        return res.status(403).json({ ok: false, error: "Forbidden" });
      }
      const me = await installerProfile(req);
      if (!me) return res.status(404).json({ ok: false, error: "Installer profile not found" });
      const rows = await findMany(
        req,
        "installer_jobs",
        `installer_rowid='${escapeZcql(me.ROWID)}'`,
        "CREATEDTIME DESC",
        200,
        0,
      );
      return res.json({ ok: true, rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: schemaHint(err) });
    }
  });

  return router;
}

module.exports = { createJobsRouter, JOB_STATUSES };
