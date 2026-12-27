"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isValidMatchId } = require("./security");

const DEFAULT_TTL_DAYS = 30;
const DEFAULT_MAX_LOCAL_DOCS = 250;

/**
 * Local TTL-backed file store for development and single-instance prototyping.
 * Enforces UUIDv4-only IDs (zero path traversal), automatic expiry, and max doc cap.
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
    return path.join(this.dir, `${id}.json`);
  }

  async _pruneIfNeeded(now = Date.now()) {
    const entries = await fs.promises.readdir(this.dir);
    const files = entries.filter((f) => f.endsWith(".json"));
    const metas = [];

    for (const file of files) {
      const full = path.join(this.dir, file);
      try {
        const st = await fs.promises.stat(full);
        metas.push({ full, mtimeMs: st.mtimeMs });
      } catch {
        // ignore race
      }
    }

    // Evict oldest docs if exceeding cap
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

    // Opportunistically expire old files based on mtime > ttlMs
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
  constructor({ projectId, collection = "matches", ttlDays = DEFAULT_TTL_DAYS } = {}) {
    if (!projectId) throw new Error("FirestoreMatchStore requires projectId");
    this.projectId = projectId;
    this.collection = collection;
    this.ttlMs = ttlDays * 24 * 60 * 60 * 1000;
    this._token = null;
    this._tokenExpiresAt = 0;
  }

  async _getAccessToken() {
    const now = Date.now();
    if (this._token && now < this._tokenExpiresAt - 60_000) return this._token;
    const res = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      { headers: { "Metadata-Flavor": "Google" } }
    );
    if (!res.ok) throw new Error(`GCP metadata token error (${res.status})`);
    const data = await res.json();
    this._token = data.access_token;
    this._tokenExpiresAt = now + (data.expires_in || 300) * 1000;
    return this._token;
  }

  _docUrl(id) {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/(default)/documents/${encodeURIComponent(this.collection)}/${encodeURIComponent(id)}`;
  }

  async save(payload, { ownerUid = null, source = "upload" } = {}) {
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
        payloadJson: { stringValue: JSON.stringify(payload) },
      },
    };

    const res = await fetch(this._docUrl(id), {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(doc),
    });
    if (!res.ok) {
      throw new Error(`Firestore save failed (${res.status})`);
    }
    return { id, createdAt, expiresAt };
  }

  async get(id, now = Date.now()) {
    if (!isValidMatchId(id)) return null;
    const token = await this._getAccessToken();
    const res = await fetch(this._docUrl(id), {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore read failed (${res.status})`);
    const doc = await res.json();
    const f = doc.fields || {};
    const expiresAt = f.expiresAt?.timestampValue || null;
    if (expiresAt && Date.parse(expiresAt) <= now) return null;
    return {
      id: f.id?.stringValue || id,
      createdAt: f.createdAt?.timestampValue || null,
      expiresAt,
      ownerUid: f.ownerUid?.stringValue || null,
      source: f.source?.stringValue || "upload",
      payload: JSON.parse(f.payloadJson.stringValue),
    };
  }
}

module.exports = { LocalMatchStore, FirestoreMatchStore };
