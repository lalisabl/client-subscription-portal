"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Stratus } = require("@zcatalyst/stratus");
const { safeStr } = require("../utils/authUtils");

function bucketName() {
  const name = safeStr(process.env.STRATUS_BUCKET);
  if (!name) {
    throw new Error("STRATUS_BUCKET is not set. Create a bucket in Catalyst Stratus, then set STRATUS_BUCKET to its name.");
  }
  return name;
}

function documentsBucket(name) {
  return new Stratus().bucket(name || bucketName());
}

function safeFileName(name) {
  const base = path.basename(String(name || "document")).replace(/[^\w.\-]+/g, "_").slice(0, 80);
  return base || "document";
}

async function putBuffer({ key, buffer, contentType }) {
  const tmpPath = path.join(os.tmpdir(), `manvic-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const storedBucket = bucketName();
  try {
    fs.writeFileSync(tmpPath, buffer);
    await documentsBucket(storedBucket).putObject(key, fs.createReadStream(tmpPath), {
      contentType: contentType || "application/octet-stream",
      contentLength: buffer.length,
    });
    return { bucket_name: storedBucket, object_key: key };
  } finally {
    fs.unlink(tmpPath, () => {});
  }
}

async function getObjectBuffer(bucket, key) {
  const data = await documentsBucket(bucket).getObject(key);
  if (data && typeof data.pipe === "function") {
    const chunks = [];
    for await (const chunk of data) chunks.push(chunk);
    return Buffer.concat(chunks);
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
