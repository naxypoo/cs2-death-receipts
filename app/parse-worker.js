"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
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
 *
 * All temporary files live inside the parent-owned `jobDir`, so even if the
 * parent sends SIGKILL on timeout or native code crashes, the parent removes
 * the entire `jobDir` cleanly without leaking Cloud Run tmpfs RAM.
 */
async function runJob(job, deps = {}) {
  const { inputPath, jobDir, maxDecompressedBytes = DEFAULTS.maxDecompressedBytes } = job;
  let tempDemPath = null;
  let decompressMs = 0;
  let decompressedBytes = null;

  try {
    const head = await readFileHeader(inputPath, 8);
    let targetDemPath = inputPath;

    if (hasZstdMagic(head)) {
      tempDemPath = path.join(jobDir, "decompressed.dem");
      const tDec0 = performance.now();
      const dec = await decompressZstdSafe(inputPath, tempDemPath, { maxDecompressedBytes });
      decompressMs = Math.round(performance.now() - tDec0);
      decompressedBytes = dec?.decompressedBytes ?? null;
      // Free compressed upload immediately so Cloud Run tmpfs does not hold both copies during parse
      await fs.promises.unlink(inputPath).catch(() => {});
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
    const parseDemo =
      typeof deps.parseDemo === "function" ? deps.parseDemo : require("../cli").parseDemoReceipts;
    const tParse0 = performance.now();
    const { payload } = await parseDemo(targetDemPath);
    const parseMs = Math.round(performance.now() - tParse0);
    return {
      ok: true,
      payload,
      metrics: { decompressMs, decompressedBytes, parseMs },
    };
  } catch (err) {
    return {
      ok: false,
      status: err && err.status ? err.status : 400,
      code: err && err.code ? err.code : "PARSE_FAILED",
      error: err && err.message ? err.message : "Failed to parse CS2 demo.",
    };
  } finally {
    if (tempDemPath) {
      await fs.promises.unlink(tempDemPath).catch(() => {});
    }
  }
}

if (require.main === module) {
  process.on("message", async (job) => {
    const result = await runJob(job);
    if (typeof process.send === "function") {
      process.send(result, () => process.exit(0));
    } else {
      process.exit(0);
    }
  });
}

module.exports = { runJob };
