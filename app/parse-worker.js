"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  DEFAULTS,
  decompressZstdSafe,
  hasCs2DemoMagic,
  hasZstdMagic,
  readFileHeader,
} = require("./security");

/**
 * Isolated child-process worker so malformed or hostile .dem/.dem.zst files
 * cannot crash, leak secrets from, or stall the main HTTP server process.
 */
async function runJob(job) {
  const { inputPath, maxDecompressedBytes = DEFAULTS.maxDecompressedBytes } = job;
  let tempDemPath = null;

  try {
    const head = await readFileHeader(inputPath, 8);
    let targetDemPath = inputPath;

    if (hasZstdMagic(head)) {
      tempDemPath = path.join(os.tmpdir(), `cdr-decompressed-${crypto.randomUUID()}.dem`);
      await decompressZstdSafe(inputPath, tempDemPath, { maxDecompressedBytes });
      targetDemPath = tempDemPath;
    } else if (!hasCs2DemoMagic(head)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_DEMO_MAGIC",
        error: "Uploaded file is neither a valid CS2 .dem (PBDEMS2) nor a .dem.zst archive.",
      };
    }

    // Lazy-load native demoparser2 only after file magic/size guards succeed
    const { parseDemoReceipts } = require("../cli");
    const { payload } = parseDemoReceipts(targetDemPath);
    return { ok: true, payload };
  } catch (err) {
    return {
      ok: false,
      status: err && err.status ? err.status : 400,
      code: err && err.code ? err.code : "PARSE_FAILED",
      error: err && err.message ? err.message : "Failed to parse CS2 demo.",
    };
  } finally {
    if (tempDemPath) {
      try {
        await fs.promises.unlink(tempDemPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

process.on("message", async (job) => {
  const result = await runJob(job);
  if (typeof process.send === "function") {
    process.send(result, () => process.exit(0));
  } else {
    process.exit(0);
  }
});
