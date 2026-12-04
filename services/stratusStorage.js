"use strict";

const path = require("path");
const catalystSDK = require("zcatalyst-sdk-node");
const { safeStr } = require("../utils/authUtils");

/**
 * Same pattern as kaleidoprax-client-portal/backend/src/lib/filestoreUpload.js:
 *   const app = catalyst.initialize(req, { scope: 'admin' })
 *   const bucket = app.stratus().bucket(STRATUS_BUCKET)
 *   if (STRATUS_BUCKET_URL) bucket.bucketDetails.bucket_url = STRATUS_BUCKET_URL
 */

function bucketName() {
  const name = safeStr(process.env.STRATUS_BUCKET);
  if (!name) {
    throw new Error("STRATUS_BUCKET is not set. Create a bucket in Catalyst Stratus, then set STRATUS_BUCKET to its name.");
  }
  return name;
}

function documentsBucket(req, name) {
  if (!req || typeof req !== "object") {
    throw new Error("Catalyst request context missing. Start the API with: cd backend && catalyst serve");
  }
  const app = catalystSDK.initialize(req, { scope: "admin" });
  if (typeof app.stratus !== "function") {
    throw new Error("Catalyst SDK has no stratus(). Use zcatalyst-sdk-node ^3.4 (same as kaleidoprax).");
  }
  const bucket = app.stratus().bucket(name || bucketName());
  const urlOverride = safeStr(process.env.STRATUS_BUCKET_URL);
  if (urlOverride && bucket.bucketDetails) {
    bucket.bucketDetails.bucket_url = urlOverride.replace(/\/+$/, "");
  }
  return bucket;
}

function safeFileName(name) {
  const base = path.basename(String(name || "document")).replace(/[^\w.\-]+/g, "_").slice(0, 80);
  return base || "document";
}

async function putBuffer(req, { key, buffer, contentType }) {
  const storedBucket = bucketName();
  const opts = {};
  if (contentType) opts.contentType = contentType;
  await documentsBucket(req, storedBucket).putObject(key, buffer, opts);
  return { bucket_name: storedBucket, object_key: key };
}

async function getObjectBuffer(req, bucket, key) {
  const data = await documentsBucket(req, bucket || bucketName()).getObject(key);
  if (data && typeof data.pipe === "function") {
    const chunks = [];
    for await (const chunk of data) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  if (data?.content) {
    const inner = data.content;
    if (inner && typeof inner.pipe === "function") {
      const chunks = [];
      for await (const chunk of inner) chunks.push(chunk);
      return Buffer.concat(chunks);
    }
    if (Buffer.isBuffer(inner)) return inner;
  }
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

module.exports = {
  bucketName,
  documentsBucket,
  safeFileName,
  putBuffer,
  getObjectBuffer,
};
