"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHttpError, isValidMatchId } = require("./security");

const DEFAULT_TTL_DAYS = 30;
const DEFAULT_MAX_LOCAL_DOCS = 250;
const MATCH_FILE_PREFIX = "match-";
const MATCH_FILE_SUFFIX = ".json";
const MAX_FIRESTORE_PAYLOAD_BYTES = 900 * 1024; // Leave headroom below Firestore's 1 MiB document limit

function isManagedMatchFile(fileName) {
  if (!fileName.startsWith(MATCH_FILE_PREFIX) || !fileName.endsWith(MATCH_FILE_SUFFIX)) {
    return false;
  }
  const id = fileName.slice(MATCH_FILE_PREFIX.length, -MATCH_FILE_SUFFIX.length);
  return isValidMatchId(id);
}

/**
 * Local TTL-backed file store for development and single-instance prototyping.
 * Only reads/prunes files strictly matching `match-<uuidv4>.json` so unrelated
 * JSON files in the directory can never be touched or deleted.
 */
class LocalMatchStore {
  constructor({ dir, ttlDays = DEFAULT_TTL_DAYS, maxDocs = DEFAULT_MAX_LOCAL_DOCS } = {}) {
    this.dir = dir || path.join(os.tmpdir(), "cs2-death-receipts-store");
    this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    this.maxDocs = maxDocs;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  _pathFor(id) {
    if (!isValidMatchId(id)) throw new Error("Invalid match ID");
    return path.join(this.dir, `${MATCH_FILE_PREFIX}${id}${MATCH_FILE_SUFFIX}`);
  }

  async _pruneIfNeeded(now = Date.now()) {
    const entries = await fs.promises.readdir(this.dir);
    const files = entries.filter(isManagedMatchFile);
    const metas = [];

    for (const file of files) {
      const full = path.join(this.dir, file);
      try {
        const st = await fs.promises.stat(full);
        if (st.isFile()) metas.push({ full, mtimeMs: st.mtimeMs });
      } catch {
        // ignore race
      }
    }

    // Evict oldest managed match files if exceeding cap
    if (metas.length >= this.maxDocs) {
      metas.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toRemove = metas.slice(0, metas.length - this.maxDocs + 1);
      for (const item of toRemove) {
        try {
          await fs.promises.unlink(item.full);
        } catch {
          // ignore
        }
      }
    }

    // Opportunistically expire old managed match files
    for (const item of metas) {
      if (now - item.mtimeMs > this.ttlMs) {
        try {
          await fs.promises.unlink(item.full);
        } catch {
          // ignore
        }
      }
    }
  }

  async save(payload, { ownerUid = null, source = "upload" } = {}) {
    const now = Date.now();
    await this._pruneIfNeeded(now);

    const id = crypto.randomUUID();
    const record = {
      id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlMs).toISOString(),
      ownerUid,
      source,
      payload,
    };

    const filePath = this._pathFor(id);
    await fs.promises.writeFile(filePath, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
    return { id, createdAt: record.createdAt, expiresAt: record.expiresAt };
  }

  async get(id, now = Date.now()) {
    if (!isValidMatchId(id)) return null;
    const filePath = this._pathFor(id);
    try {
      const raw = await fs.promises.readFile(filePath, "utf8");
      const record = JSON.parse(raw);
      if (!record || typeof record !== "object" || !record.payload) return null;
      if (Date.parse(record.expiresAt) <= now) {
        await fs.promises.unlink(filePath).catch(() => {});
        return null;
      }
      return record;
    } catch {
      return null;
    }
  }
}

/**
 * Cloud Run + Firestore REST store (zero extra npm dependencies).
 * Uses Cloud Run's built-in metadata server token when running on GCP.
 * Configure Firestore TTL policy on collection `matches`, field `expiresAt`.
 */
class FirestoreMatchStore {
  constructor({ projectId, collection = "matches", ttlDays = DEFAULT_TTL_DAYS, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
    if (!projectId) throw new Error("FirestoreMatchStore requires projectId");
    this.projectId = projectId;
    this.collection = collection;
    this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this._token = null;
    this._tokenExpiresAt = 0;
  }

  async _getAccessToken() {
    const now = Date.now();
    if (this._token && now < this._tokenExpiresAt - 60_000) return this._token;
    const res = await this.fetchImpl(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(this.timeoutMs),
      }
    );
    if (!res.ok) throw createHttpError(502, "GCP_METADATA_ERROR", `GCP metadata token error (${res.status})`);
    const data = await res.json();
    if (!data || typeof data.access_token !== "string") {
      throw createHttpError(502, "GCP_METADATA_ERROR", "Malformed GCP metadata token response.");
    }
    this._token = data.access_token;
    this._tokenExpiresAt = now + (data.expires_in || 300) * 1000;
    return this._token;
  }

  _docUrl(id) {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/(default)/documents/${encodeURIComponent(this.collection)}/${encodeURIComponent(id)}`;
  }

  async save(payload, { ownerUid = null, source = "upload" } = {}) {
    const payloadJson = JSON.stringify(payload);
    if (Buffer.byteLength(payloadJson, "utf8") > MAX_FIRESTORE_PAYLOAD_BYTES) {
      throw createHttpError(413, "DOC_TOO_LARGE", "Parsed match payload exceeds Firestore document size limit.");
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + this.ttlMs).toISOString();
    const token = await this._getAccessToken();

    const doc = {
      fields: {
        id: { stringValue: id },
        createdAt: { timestampValue: createdAt },
        expiresAt: { timestampValue: expiresAt },
        ownerUid: ownerUid ? { stringValue: String(ownerUid) } : { nullValue: null },
        source: { stringValue: String(source) },
        payloadJson: { stringValue: payloadJson },
      },
    };

    const res = await this.fetchImpl(this._docUrl(id), {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(doc),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw createHttpError(502, "FIRESTORE_SAVE_FAILED", `Firestore save failed (${res.status})`);
    }
    return { id, createdAt, expiresAt };
  }

  async get(id, now = Date.now()) {
    if (!isValidMatchId(id)) return null;
    const token = await this._getAccessToken();
    const res = await this.fetchImpl(this._docUrl(id), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw createHttpError(502, "FIRESTORE_READ_FAILED", `Firestore read failed (${res.status})`);
    const doc = await res.json();
    const f = doc && typeof doc === "object" ? doc.fields : null;
    const rawPayload = f?.payloadJson?.stringValue;
    if (typeof rawPayload !== "string") return null;

    const expiresAt = f.expiresAt?.timestampValue || null;
    if (expiresAt && Date.parse(expiresAt) <= now) return null;

    let payload;
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      return null;
    }

    return {
      id: f.id?.stringValue || id,
      createdAt: f.createdAt?.timestampValue || null,
      expiresAt,
      ownerUid: f.ownerUid?.stringValue || null,
      source: f.source?.stringValue || "upload",
      payload,
    };
  }
}

module.exports = { LocalMatchStore, FirestoreMatchStore, isManagedMatchFile };
