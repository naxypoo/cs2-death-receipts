"use strict";

function getUploadModeConfig(demoUploadsEnabled) {
  if (demoUploadsEnabled === false) {
    return {
      accept: ".json",
      badgeText: "Cloud Run Prototype · JSON-Only Mode",
      introText:
        "Run local cli.js on your CS2 demo and drop the exported .receipts.json (<= 512 KB) below for a shareable link. Raw demo uploads are disabled on this instance.",
      dropzoneTitle: "Drop .receipts.json here",
      dropzoneSub: "JSON-only mode — click to select a .receipts.json exported by cli.js",
      dropzoneAria: "Choose or drop a receipts.json file",
    };
  }
  return {
    accept: ".dem,.zst,.json",
    badgeText: "Cloud Run Prototype · ToS-Safe Upload",
    introText:
      "Click Watch Demo on FACEIT (or export with local cli.js) and drop the .dem.zst, .dem, or .receipts.json file below. No FACEIT scraping, no cookies, and no server-side URL fetching.",
    dropzoneTitle: "Drop .dem.zst, .dem, or .receipts.json here",
    dropzoneSub: "Or click to select a file from your PC",
    dropzoneAria: "Choose or drop a CS2 demo or receipts.json file",
  };
}

function applyUploadMode(elements, demoUploadsEnabled) {
  const cfg = getUploadModeConfig(demoUploadsEnabled);
  if (elements.fileInput) elements.fileInput.accept = cfg.accept;
  if (elements.modeBadge) elements.modeBadge.textContent = cfg.badgeText;
  if (elements.introCopy && demoUploadsEnabled === false) {
    elements.introCopy.textContent = cfg.introText;
  }
  if (elements.dropzoneTitle) elements.dropzoneTitle.textContent = cfg.dropzoneTitle;
  if (elements.dropzoneSub) elements.dropzoneSub.textContent = cfg.dropzoneSub;
  if (elements.dropzone) elements.dropzone.setAttribute("aria-label", cfg.dropzoneAria);
  return cfg;
}

function getAuthUiState({ authMode = "local-dev", googleSignInEnabled = false, user = null } = {}) {
  if (authMode === "local-dev") {
    return {
      showAuthBar: false,
      heading: "",
      userLabel: "",
      showSignIn: false,
      showSignOut: false,
      showManualToken: false,
      openManualToken: false,
    };
  }
  if (authMode === "unknown") {
    return {
      showAuthBar: true,
      heading: "Server config unavailable",
      userLabel: "Could not load sign-in settings. Refresh the page or paste a Firebase ID token below.",
      showSignIn: false,
      showSignOut: false,
      showManualToken: true,
      openManualToken: false,
    };
  }
  if (googleSignInEnabled) {
    if (user) {
      return {
        showAuthBar: true,
        heading: "Signed in with Google",
        userLabel: user.email || user.displayName || user.uid || "Authenticated account",
        showSignIn: false,
        showSignOut: true,
        showManualToken: false,
        openManualToken: false,
      };
    }
    return {
      showAuthBar: true,
      heading: "Sign in to upload",
      userLabel: "Sign in with Google so uploads are tied to your account.",
      showSignIn: true,
      showSignOut: false,
      showManualToken: true,
      openManualToken: false,
    };
  }
  return {
    showAuthBar: true,
    heading: "Bearer token required",
    userLabel: "Browser Google Sign-In is not configured on this instance. Paste a Firebase ID token below.",
    showSignIn: false,
    showSignOut: false,
    showManualToken: true,
    openManualToken: true,
  };
}

function applyAuthUiState(elements, state) {
  if (elements.authBar) elements.authBar.classList.toggle("hidden", !state.showAuthBar);
  if (elements.authHeading) elements.authHeading.textContent = state.heading;
  if (elements.authUserLabel) elements.authUserLabel.textContent = state.userLabel;
  if (elements.signInBtn) elements.signInBtn.classList.toggle("hidden", !state.showSignIn);
  if (elements.signOutBtn) elements.signOutBtn.classList.toggle("hidden", !state.showSignOut);
  if (elements.manualTokenBox) {
    elements.manualTokenBox.classList.toggle("hidden", !state.showManualToken);
    if (state.openManualToken) elements.manualTokenBox.open = true;
  }
  return state;
}

async function resolveAuthToken({ authMode = "local-dev", currentUser = null, manualToken = "" } = {}) {
  if (authMode === "local-dev") return "";
  if (currentUser && typeof currentUser.getIdToken === "function") {
    return await currentUser.getIdToken();
  }
  return String(manualToken || "").trim();
}

function initUploadPage() {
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
  const modeBadge = document.getElementById("mode-badge");
  const introCopy = document.getElementById("intro-copy");
  const dropzoneTitle = document.getElementById("dropzone-title");
  const dropzoneSub = document.getElementById("dropzone-sub");
  const authBar = document.getElementById("auth-bar");
  const authHeading = document.getElementById("auth-heading");
  const authUserLabel = document.getElementById("auth-user-label");
  const signInBtn = document.getElementById("google-signin-btn");
  const signOutBtn = document.getElementById("google-signout-btn");
  const manualTokenBox = document.getElementById("manual-token-box");

  const authElements = { authBar, authHeading, authUserLabel, signInBtn, signOutBtn, manualTokenBox };

  let latestShareUrl = "";
  let inFlight = false;
  let uploadSeq = 0;
  let demoUploadsEnabled = true;
  let authMode = "unknown";
  let configLoaded = false;
  let googleSignInEnabled = false;
  let currentUser = null;
  let firebaseAuthApi = null;
  let configPromise = null;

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

  function refreshAuthUi() {
    applyAuthUiState(authElements, getAuthUiState({ authMode, googleSignInEnabled, user: currentUser }));
  }

  async function initFirebaseGoogleAuth(firebaseCfg) {
    const base = `https://www.gstatic.com/firebasejs/${firebaseCfg.sdkVersion}`;
    const [appMod, authMod] = await Promise.all([
      import(`${base}/firebase-app.js`),
      import(`${base}/firebase-auth.js`),
    ]);
    const app = appMod.initializeApp({
      apiKey: firebaseCfg.apiKey,
      authDomain: firebaseCfg.authDomain,
      projectId: firebaseCfg.projectId,
    });
    const auth = authMod.getAuth(app);
    const provider = new authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });

    authMod.onAuthStateChanged(auth, (user) => {
      currentUser = user || null;
      refreshAuthUi();
    });

    // Finish redirect sign-in if the browser previously fell back from a blocked popup
    const redirectPromise = authMod.getRedirectResult(auth).then(
      (cred) => {
        if (cred && cred.user) {
          currentUser = cred.user;
          refreshAuthUi();
          setStatus("Signed in with Google. Ready to upload.", "ok");
        }
      },
      (err) => {
        if (err && err.message) {
          setStatus(`Google sign-in failed: ${err.message}`, "error");
        }
      }
    );

    if (typeof auth.authStateReady === "function") {
      await auth.authStateReady();
      currentUser = auth.currentUser || currentUser;
      refreshAuthUi();
    }
    await redirectPromise;

    firebaseAuthApi = {
      async signIn() {
        try {
          const cred = await authMod.signInWithPopup(auth, provider);
          currentUser = cred?.user || auth.currentUser || currentUser;
          refreshAuthUi();
          setStatus("Signed in with Google. Ready to upload.", "ok");
        } catch (err) {
          if (err && err.code === "auth/popup-blocked") {
            try {
              setStatus("Popup blocked by browser; redirecting to Google sign-in...", "");
              await authMod.signInWithRedirect(auth, provider);
            } catch (redirectErr) {
              setStatus(
                `Google sign-in redirect failed: ${redirectErr?.message || "Allow popups for this site and retry."}`,
                "error"
              );
            }
            return;
          }
          if (err && err.code === "auth/popup-closed-by-user") {
            setStatus("Sign-in popup closed before completing.", "error");
            return;
          }
          setStatus(`Google sign-in failed: ${err?.message || "Unknown error"}`, "error");
        }
      },
      async signOut() {
        await authMod.signOut(auth);
      },
    };
  }

  async function detectServerConfig() {
    try {
      const res = await fetch("/api/auth-config");
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const cfg = await res.json();
      configLoaded = true;
      if (cfg && cfg.demoUploadsEnabled === false) {
        demoUploadsEnabled = false;
        applyUploadMode(
          { fileInput, modeBadge, introCopy, dropzoneTitle, dropzoneSub, dropzone },
          false
        );
      }
      authMode = cfg?.authMode || "firebase";
      googleSignInEnabled = Boolean(cfg?.googleSignInEnabled && cfg?.firebase);
      refreshAuthUi();

      if (googleSignInEnabled && cfg.firebase) {
        if (signInBtn) signInBtn.disabled = true;
        try {
          await initFirebaseGoogleAuth(cfg.firebase);
        } catch (err) {
          googleSignInEnabled = false;
          refreshAuthUi();
          setStatus(`Could not load Google Sign-In SDK: ${err?.message || "Network error"}`, "error");
        } finally {
          if (signInBtn) signInBtn.disabled = false;
        }
      }
    } catch (err) {
      configLoaded = false;
      authMode = "unknown";
      googleSignInEnabled = false;
      refreshAuthUi();
      setStatus(`Could not load server auth config (${err?.message || "network error"}). Refresh or retry.`, "error");
    }
  }

  if (signInBtn) {
    signInBtn.addEventListener("click", async () => {
      if (!firebaseAuthApi) return;
      signInBtn.disabled = true;
      try {
        await firebaseAuthApi.signIn();
      } finally {
        signInBtn.disabled = false;
      }
    });
  }

  if (signOutBtn) {
    signOutBtn.addEventListener("click", async () => {
      if (!firebaseAuthApi) return;
      signOutBtn.disabled = true;
      try {
        await firebaseAuthApi.signOut();
        setStatus("Signed out.", "");
      } catch (err) {
        setStatus(`Sign-out failed: ${err?.message || "Unknown error"}`, "error");
      } finally {
        signOutBtn.disabled = false;
      }
    });
  }

  async function uploadFile(file) {
    if (!file) return;
    if (inFlight) {
      setStatus("An upload is already in progress. Please wait for it to finish.", "error");
      return;
    }

    if (configPromise) {
      await configPromise;
    }
    if (!configLoaded) {
      configPromise = detectServerConfig();
      await configPromise;
    }
    if (inFlight) {
      setStatus("An upload is already in progress. Please wait for it to finish.", "error");
      return;
    }
    if (!configLoaded) {
      const fallbackToken = String(authTokenInput ? authTokenInput.value : "").trim();
      if (!fallbackToken) {
        setStatus("Could not load server auth config. Refresh the page or paste a Bearer token to retry.", "error");
        return;
      }
    }

    const isJson = /\.json$/i.test(file.name);
    if (!demoUploadsEnabled && !isJson) {
      setStatus("Raw demo uploads are disabled on this instance. Please select a .receipts.json file.", "error");
      return;
    }

    let token = "";
    try {
      token = await resolveAuthToken({
        authMode,
        currentUser,
        manualToken: authTokenInput ? authTokenInput.value : "",
      });
    } catch (err) {
      setStatus(`Authentication token refresh failed: ${err?.message || "Please sign in again."}`, "error");
      return;
    }

    if (inFlight) {
      setStatus("An upload is already in progress. Please wait for it to finish.", "error");
      return;
    }

    if (authMode === "firebase" && !token) {
      setStatus(
        googleSignInEnabled
          ? "Please sign in with Google first to upload matches."
          : "Please paste a Firebase Bearer token first to upload matches.",
        "error"
      );
      return;
    }

    const seq = ++uploadSeq;
    setBusy(true);
    shareBox.classList.add("hidden");
    latestShareUrl = "";
    fileMeta.textContent = `${file.name} (${(file.size / (1024 * 1024)).toFixed(2)} MB)`;

    const endpoint = isJson ? "/api/upload-json" : "/api/upload-demo";
    const headers = {
      "Content-Type": isJson ? "application/json; charset=utf-8" : "application/octet-stream",
    };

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

  configPromise = detectServerConfig();
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    getUploadModeConfig,
    applyUploadMode,
    getAuthUiState,
    applyAuthUiState,
    resolveAuthToken,
  };
}

if (typeof document !== "undefined" && document.getElementById("dropzone")) {
  initUploadPage();
}
