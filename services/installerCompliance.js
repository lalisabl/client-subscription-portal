"use strict";

const { findMany, escapeZcql } = require("../catalyst/datastore");

const TABLE = "installer_documents";

/** Required before Manvic assigns installation jobs. */
const REQUIRED_TYPES = [
  {
    id: "psira",
    label: "PSIRA registration",
    hint: "Company PSIRA certificate or letter of good standing (security industry).",
    required: true,
  },
  {
    id: "company_reg",
    label: "Company registration (CIPC)",
    hint: "CK/CM1 or CIPC company registration certificate for your installation business.",
    required: true,
  },
  {
    id: "id_responsible",
    label: "ID — responsible person",
    hint: "Clear copy of the ID or passport of the director or owner on the account.",
    required: true,
  },
  {
    id: "insurance",
    label: "Public liability insurance",
    hint: "Current policy schedule or certificate (recommended for on-site work).",
    required: false,
  },
  {
    id: "vat",
    label: "VAT registration",
    hint: "SARS VAT103 or registration letter — only if your company is VAT registered.",
    required: false,
  },
];

const REQUIRED_IDS = new Set(REQUIRED_TYPES.filter((t) => t.required).map((t) => t.id));
const TYPE_BY_ID = new Map(REQUIRED_TYPES.map((t) => [t.id, t]));

function normalizeType(raw) {
  const id = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  return TYPE_BY_ID.has(id) ? id : "other";
}

/**
 * Resolve document type from stored `document_type`, falling back to `title` / `file_name`
 * when the optional `document_type` column has not been added to Catalyst yet.
 */
function resolveDocumentType(row) {
  const direct = normalizeType(row?.document_type);
  if (direct !== "other") return direct;
  const text = `${String(row?.title || "")} ${String(row?.file_name || "")}`.toLowerCase();
  if (!text.trim()) return "other";
  for (const t of REQUIRED_TYPES) {
    if (text.includes(t.label.toLowerCase())) return t.id;
  }
  if (/\bpsira\b/.test(text)) return "psira";
  if (/\bcipc\b|company\s+reg|ck1|cm1|cor14/.test(text)) return "company_reg";
  if (/responsible\s+person|id\s*[—–-]\s*responsible|\bid\b.*(director|owner|responsible|copy)|passport/.test(text)) {
    return "id_responsible";
  }
  if (/liability|insurance/.test(text)) return "insurance";
  if (/\bvat\b|vat103/.test(text)) return "vat";
  return "other";
}

function parseExpiry(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isExpired(expiryDate) {
  if (!expiryDate) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exp = new Date(expiryDate);
  exp.setHours(0, 0, 0, 0);
  return exp < today;
}

/**
 * Build compliance summary for one installer from document rows (newest per type wins for status).
 */
function summarizeCompliance(rows = []) {
  const byType = {};
  for (const type of REQUIRED_TYPES) {
    byType[type.id] = {
      id: type.id,
      label: type.label,
      hint: type.hint,
      required: type.required,
      status: "missing",
      document_rowid: null,
      title: "",
      expiry_date: "",
      expired: false,
      note: "",
    };
  }
  byType.other = {
    id: "other",
    label: "Other compliance file",
    hint: "",
    required: false,
    status: "missing",
    document_rowid: null,
    title: "",
    expiry_date: "",
    expired: false,
    note: "",
  };

  const sorted = [...rows].sort((a, b) => {
    const ta = new Date(a.CREATEDTIME || a.created_at || 0).getTime();
    const tb = new Date(b.CREATEDTIME || b.created_at || 0).getTime();
    return tb - ta;
  });

  for (const row of sorted) {
    const typeId = resolveDocumentType(row);
    const slot = byType[typeId] || byType.other;
    const st = String(row.status || "pending").toLowerCase();
    const expiry = parseExpiry(row.expiry_date);
    const expired = isExpired(expiry);

    if (slot.document_rowid) {
      // Newest upload already captured; only prefer an older row if it's a valid, non-expired approval
      // so an installer stays cleared while a renewal is pending review.
      const keepOlderApproval =
        slot.status !== "approved" && st === "approved" && !expired;
      if (!keepOlderApproval) continue;
    }

    slot.status = st;
    slot.document_rowid = row.ROWID;
    slot.title = row.title || row.file_name || "";
    slot.expiry_date = row.expiry_date || "";
    slot.expired = expired;
    slot.note = row.note || "";
  }

  const types = REQUIRED_TYPES.map((t) => byType[t.id]);
  const requiredApproved = types.filter((t) => t.required).every((t) => t.status === "approved" && !t.expired);
  const pendingReview = rows.filter((r) => {
    const st = String(r.status || "").toLowerCase();
    return st === "pending" || st === "received";
  }).length;
  const resubmit = rows.filter((r) => String(r.status || "").toLowerCase() === "resubmit").length;

  return {
    types,
    ready_for_jobs: requiredApproved,
    pending_review: pendingReview,
    resubmit_count: resubmit,
    message: requiredApproved
      ? "All required licences are approved. You can be assigned installation jobs."
      : "Upload and get approval for all required licences before Manvic assigns you to client sites.",
  };
}

async function complianceForInstaller(req, installerRowid) {
  const rows = await findMany(
    req,
    TABLE,
    `installer_rowid='${escapeZcql(installerRowid)}'`,
    "CREATEDTIME DESC",
    200,
    0,
  );
  return summarizeCompliance(rows);
}

module.exports = {
  REQUIRED_TYPES,
  REQUIRED_IDS,
  normalizeType,
  resolveDocumentType,
  summarizeCompliance,
  complianceForInstaller,
  isExpired,
};