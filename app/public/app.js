"use strict";

(function () {
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("file-input");
  const chooseBtn = document.getElementById("choose-btn");
  const fileMeta = document.getElementById("file-meta");
  const authTokenInput = document.getElementById("auth-token");
  const statusEl = document.getElementById("status");
  const shareBox = document.getElementById("share-box");
  const shareLink = document.getElementById("share-link");
  const shareMeta = document.getElementById("share-meta");
  const copyLinkBtn = document.getElementById("copy-link-btn");

  let latestShareUrl = "";
  let inFlight = false;
  let uploadSeq = 0;

  function setStatus(msg, kind) {
    statusEl.textContent = msg;
    statusEl.className = "status" + (kind === "error" ? " is-error" : kind === "ok" ? " is-ok" : "");
    statusEl.classList.remove("hidden");
  }

  function setBusy(busy) {
    inFlight = busy;
    chooseBtn.disabled = busy;
    dropzone.setAttribute("aria-disabled", busy ? "true" : "false");
    dropzone.classList.toggle("is-busy", busy);
  }

  async function uploadFile(file) {
    if (!file) return;
    if (inFlight) {
      setStatus("An upload is already in progress. Please wait for it to finish.", "error");
      return;
    }

    const seq = ++uploadSeq;
    setBusy(true);
    shareBox.classList.add("hidden");
    latestShareUrl = "";
    fileMeta.textContent = `${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;

    const isJson = /\.json$/i.test(file.name);
    const endpoint = isJson ? "/api/upload-json" : "/api/upload-demo";
    const headers = {
      "Content-Type": isJson ? "application/json; charset=utf-8" : "application/octet-stream",
    };

    const token = authTokenInput.value.trim();
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    setStatus(isJson ? "Validating receipts.json..." : "Uploading and parsing CS2 demo in isolated worker...", "");

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: file,
      });

      if (seq !== uploadSeq) return;
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (seq !== uploadSeq) return;

      if (!res.ok) {
        setStatus(`Upload rejected (${res.status}): ${data.error || data.code || "Unknown error"}`, "error");
        return;
      }

      latestShareUrl = new URL(data.shareUrl, window.location.origin).href;
      shareLink.href = data.shareUrl;
      shareLink.textContent = latestShareUrl;
      shareMeta.textContent =
        `File: ${file.name} · Map: ${data.summary.map} · ${data.summary.players} players · ` +
        `${data.summary.deaths} deaths · ${data.summary.flagged} flagged · Expires ${new Date(data.expiresAt).toLocaleDateString()}`;
      shareBox.classList.remove("hidden");
      setStatus("Parsed and stored cleanly.", "ok");
    } catch (err) {
      if (seq !== uploadSeq) return;
      setStatus(`Network error: ${err.message}`, "error");
    } finally {
      if (seq === uploadSeq) {
        setBusy(false);
      }
    }
  }

  function openPicker() {
    if (inFlight) return;
    fileInput.click();
  }

  chooseBtn.addEventListener("click", openPicker);
  dropzone.addEventListener("click", openPicker);
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openPicker();
    }
  });

  fileInput.addEventListener("change", () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = "";
    uploadFile(file);
  });

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!inFlight) dropzone.classList.add("is-dragover");
  });

  dropzone.addEventListener("dragleave", () => {
    dropzone.classList.remove("is-dragover");
  });

  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("is-dragover");
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    uploadFile(file);
  });

  copyLinkBtn.addEventListener("click", async () => {
    if (!latestShareUrl) return;
    try {
      await navigator.clipboard.writeText(latestShareUrl);
      copyLinkBtn.textContent = "Copied!";
      setTimeout(() => {
        copyLinkBtn.textContent = "Copy Link";
      }, 1500);
    } catch {
      copyLinkBtn.textContent = "Copy failed";
    }
  });
})();
