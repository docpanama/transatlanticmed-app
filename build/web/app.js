/* Role1 / FoxTwo — front-end logic.
 *
 * The browser talks ONLY to the proxy (see config.js). It never sees an
 * API key and never fetches scenario content — GET /api/scenarios returns
 * metadata only (id, title). All model / AAR work
 * happens server-side on the proxy.
 *
 * Proxy API contract:
 *   GET  {proxy}/health
 *   GET  {proxy}/api/scenarios?tool=role1|foxtwo
 *   POST {proxy}/api/session  {tool, scenario_id, certification_level, experience}
 *   GET  {proxy}/api/session/:id                -> {ok, tool} or 404
 *   POST {proxy}/api/chat     {session_id, message}          -> {reply, aar_pending}
 *   POST {proxy}/api/aar      {session_id}                   -> {learner_id, download_url}
 * download_url is a path on the AAR service (e.g. /download/XXXX.docx);
 * prefix it with https://fox-two-aar.onrender.com
 */
(function () {
  "use strict";

  var AAR_BASE_URL = "https://fox-two-aar.onrender.com";

  // The proxy URL comes ONLY from config.js. If config.js failed to load,
  // fail visibly instead of guessing a URL.
  var PROXY_URL = (window.APP_CONFIG && window.APP_CONFIG.proxyUrl) || "";
  PROXY_URL = PROXY_URL.replace(/\/+$/, ""); // strip trailing slash(es)

  // ---- State ----
  var state = {
    tool: null,            // "role1" | "foxtwo"
    scenarios: [],
    selectedScenarioId: null, // null = clinical decision support, no scenario
    sessionId: null,
    sessionEnded: false,
    aarPending: false,
    aarDone: false,
    dd689Payload: null,
    dd689EncounterId: null,
    dd689PdfFile: null,
    dd689Standalone: false,
    pendingStandaloneDd689: false,
    dd689OnlyView: false
  };

  // ---- DOM helpers ----
  function $(id) { return document.getElementById(id); }
  function show(el) { el.classList.remove("hidden"); }
  function hide(el) { el.classList.add("hidden"); }
  function setStatus(text, kind) {
    var el = $("status");
    el.textContent = text;
    el.className = "status" + (kind ? " " + kind : "");
  }
  function showError(el, message) {
    el.textContent = message;
    show(el);
  }
  function clearError(el) {
    el.textContent = "";
    hide(el);
  }

  // ---- Error handling: plain language, never a stack trace ----
  // Returns a user-facing message for a failed fetch / HTTP response.
  function errorMessage(err, context) {
    // Network failure: proxy down, wrong URL, offline, CORS blocked.
    if (err && (err.name === "TypeError" || err.message === "Failed to fetch")) {
      return "The service could not be reached. Check your connection, and that " +
        "the service address in config.js is correct. Nothing was sent.";
    }
    var msg = (err && err.message) || "";
    if (/api key|not configured|no api key/i.test(msg)) {
      return "The service is not set up yet — no API key is configured on the server. " +
        "Please try again later or contact the owner.";
    }
    if (/session (expired|not found|invalid)/i.test(msg) || /unknown session/i.test(msg) || err && err.status === 401 || err && err.status === 410) {
      return "Your session has expired. Please start a new session.";
    }
    if (err && err.status === 429) {
      return "The service is busy right now. Please wait a moment and try again.";
    }
    if (err && err.status) {
      return "The service returned an error (" + err.status + "). Please try again. " +
        "If it keeps happening, contact the owner.";
    }
    return "Something went wrong" + (context ? " (" + context + ")" : "") +
      ". Please try again.";
  }

  async function apiFetch(path, options) {
    if (!PROXY_URL) {
      throw new Error("No proxy address is configured (config.js).");
    }
    var res;
    try {
      res = await fetch(PROXY_URL + path, options);
    } catch (e) {
      // Network-level failure (proxy down / unreachable).
      var netErr = new Error("Failed to fetch");
      netErr.name = "TypeError";
      throw netErr;
    }
    var data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON body */ }
    if (!res.ok) {
      var err = new Error(
        (data && (data.error || data.message)) || ("HTTP " + res.status)
      );
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function apiGet(path) {
    return apiFetch(path, { method: "GET" });
  }
  function apiPost(path, body) {
    return apiFetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  // ---- Views ----
  function showView(name) {
    ["picker", "start", "chat"].forEach(function (v) {
      var el = $("view-" + v);
      if (v === name) show(el); else hide(el);
    });
    window.scrollTo(0, 0);
  }

  // ---- Browser history: Back always goes to the previous view ----
  // Views change in place (no page loads), so without this the browser
  // never records a view change and Back skips the app entirely, leaving
  // the site. Every view change pushes a history entry; Back and forward
  // restore the view from the popped state without pushing again.
  // The tool is stored in the state too, so returning to a chat or
  // training screen keeps the right tool (message labels depend on it).
  var currentView = "picker";

  function goToView(name, opts) {
    opts = opts || {};
    if (name === currentView && !opts.force) return;
    showView(name);
    currentView = name;
    if (!opts.fromHistory) {
      try { history.pushState({ view: name, tool: state.tool || null }, ""); } catch (e) { /* ignore */ }
    }
  }

  window.addEventListener("popstate", function (ev) {
    var st = ev.state || {};
    var view = st.view || "picker";
    // After a page reload the app state is fresh (no session, no loaded
    // scenarios), so a popped chat/training view would be empty — fall
    // back to the hub instead of showing a dead screen.
    if (view === "chat" && !state.sessionId) view = "picker";
    if (view === "start" && (!st.tool || !state.scenarios.length)) view = "picker";
    if (st.tool) state.tool = st.tool;
    goToView(view, { fromHistory: true, force: true });
  });

  // The entry the page loaded on is the hub, so Back from the hub leaves
  // the site as normal. A deep link replaces this entry below and then
  // pushes its training screen on top (see the deep-link block at the
  // end), so Back from a deep-linked training screen lands on the hub.
  try { history.replaceState({ view: "picker", tool: null }, ""); } catch (e) { /* ignore */ }

  function toolName(tool) {
    if (tool === "foxtwo") return "FoxTwo";
    if (tool === "aitmc") return "AI-TMC";
    return "Role1";
  }
  function guideHref(tool) {
    if (tool === "foxtwo") return "docs/foxtwo-what-is.html";
    if (tool === "aitmc") return "docs/ai-tmc-what-is.html";
    return "docs/role1-what-is.html";
  }
  function guideText(tool) {
    if (tool === "foxtwo") return "What is FoxTwo?";
    if (tool === "aitmc") return "What is AI-TMC?";
    return "What is Role1?";
  }
  function simName(tool) {
    return tool === "foxtwo" ? "CCT_EDGE" : "PFC_EDGE";
  }

  // ---- Health check (on load) ----
  async function checkHealth() {
    if (!PROXY_URL) {
      setStatus("No service address is configured. The owner needs to set " +
        "proxyUrl in config.js to the deployed proxy address.", "error");
      return false;
    }
    try {
      var data = await apiGet("/health");
      if (data && data.status === "ok") {
        setStatus("Connected to the service.", "ok");
        return true;
      }
      setStatus("The service answered, but not as expected. Scenarios may not load.", "warn");
      return true;
    } catch (e) {
      setStatus("Service not reachable at " + PROXY_URL +
        ". You can still read the guides below; starting a session needs the service.", "error");
      return false;
    }
  }

  // ---- Tool picker: two paths per tool ----
  // Red button: clinical decision support NOW — straight into chat, no
  // questions. Train button: scenarios — the start view with the
  // certification/experience form.
  document.querySelectorAll("[data-cdt]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      var tool = btn.getAttribute("data-cdt");
      // A chat for this tool already exists in this tab: resume it
      // instead of starting a fresh one. Chats persist until the tab
      // is closed; only "New session" inside the chat starts over.
      try {
        if (await resumeCdtSession(tool)) return;
      } catch (e) {
        setStatus(errorMessage(e, "reaching the service"), "error");
        return;
      }
      state.tool = tool;
      state.selectedScenarioId = null;
      state.sessionId = null;
      state.sessionEnded = false;
      state.aarPending = false;
      state.aarDone = false;
      startSession("", "");
    });
  });

  document.querySelectorAll("[data-dd689]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      openStandaloneDd689Only();
    });
  });

  document.querySelectorAll("[data-train]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.tool = btn.getAttribute("data-train");
      state.selectedScenarioId = null;
      state.sessionId = null;
      state.sessionEnded = false;
      state.aarPending = false;
      state.aarDone = false;
      $("start-heading").textContent = "Train with " + toolName(state.tool);
      $("start-lede").textContent = toolName(state.tool) +
        (state.tool === "foxtwo"
          ? " — critical care en route. Its simulation engine is CCT_EDGE."
          : " — prolonged field care. Its simulation engine is PFC_EDGE.");
      // "STOP, READ THIS FIRST" box: the two guides, renamed and
      // per-tool. They open in a new tab so the student keeps their place.
      $("start-howto-link").href = state.tool === "foxtwo"
        ? "docs/foxtwo-how-to-use.html" : "docs/role1-how-to-use.html";
      $("start-howto-link").textContent = state.tool === "foxtwo"
        ? "How to Use CCT_EDGE Transport Simulator"
        : "How to Use PFC-EDGE Prolonged Care Simulator";
      $("start-student-link").href = state.tool === "foxtwo"
        ? "docs/foxtwo-student-instructions.html" : "docs/role1-student-instructions.html";
      $("role1-disclosure-note").classList.toggle("hidden", state.tool !== "role1");
      $("foxtwo-disclosure-note").classList.toggle("hidden", state.tool !== "foxtwo");
      $("foxtwo-extra-practice").classList.toggle("hidden", state.tool !== "foxtwo");
      goToView("start");
      loadScenarios();
    });
  });

  $("back-to-picker").addEventListener("click", function () {
    state.tool = null;
    goToView("picker");
  });

  // Header "Guides" link: the Guides section lives inside the picker view,
  // so a plain #guides anchor does nothing when another view is showing
  // (and on a tall screen the jump is invisible anyway). Bring the picker
  // back if needed, then scroll to it and flash it.
  var navGuides = $("nav-guides");
  if (navGuides) {
    navGuides.addEventListener("click", function (ev) {
      ev.preventDefault();
      if ($("view-picker").classList.contains("hidden")) {
        state.tool = null;
        goToView("picker");
      }
      var guides = $("guides");
      requestAnimationFrame(function () {
        guides.scrollIntoView({ behavior: "smooth", block: "start" });
        guides.classList.add("guides-flash");
        setTimeout(function () { guides.classList.remove("guides-flash"); }, 1600);
      });
    });
  }

  // ---- Scenario picker ----
  async function loadScenarios() {
    var list = $("scenario-list");
    var loading = $("scenario-loading");
    list.innerHTML = "";
    clearError($("scenario-error"));
    show(loading);
    loading.textContent = "Loading scenarios\u2026";
    try {
      var scenarios = await apiGet("/api/scenarios?tool=" + encodeURIComponent(state.tool));
      state.scenarios = Array.isArray(scenarios) ? scenarios : [];
      hide(loading);
      renderScenarios();
    } catch (e) {
      hide(loading);
      showError($("scenario-error"),
        errorMessage(e) + " The scenario list could not load — try again now.");
      // The form stays usable if the proxy comes back; the start call
      // itself will surface the real error.
      renderScenarios();
    }
  }

  function renderScenarios() {
    var list = $("scenario-list");
    list.innerHTML = "";

    state.scenarios.forEach(function (sc) {
      list.appendChild(scenarioItem(sc.id, sc.title));
    });
    // Training mode: a scenario is always selected (default: the first).
    // Clinical decision support has its own button on the tool picker
    // and is not offered here.
    if (state.selectedScenarioId === null && state.scenarios.length > 0) {
      state.selectedScenarioId = state.scenarios[0].id;
    }
    updateScenarioSelection();
  }

  // Scenario names are the authored titles. No description is shown, so
  // the picker stays a simple list of named scenarios.
  function scenarioItem(id, title) {
    var li = document.createElement("li");
    li.dataset.scenarioId = id === null ? "" : String(id);
    var titleEl = document.createElement("span");
    titleEl.className = "sc-title";
    titleEl.textContent = title;
    li.appendChild(titleEl);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "secondary small";
    btn.textContent = "Select";
    btn.addEventListener("click", function () {
      state.selectedScenarioId = id;
      updateScenarioSelection();
    });
    li.appendChild(btn);
    return li;
  }

  function updateScenarioSelection() {
    document.querySelectorAll("#scenario-list li").forEach(function (li) {
      var isSelected = li.dataset.scenarioId === String(state.selectedScenarioId);
      li.classList.toggle("selected", isSelected);
      var btn = li.querySelector("button");
      if (btn) btn.textContent = isSelected ? "Selected" : "Select";
    });
    // The start view is training only — "About you" is always collected.
    $("start-btn").textContent = "Start session";
  }

  // ---- Start form ----
  var certSelect = $("cert-level");
  certSelect.addEventListener("change", function () {
    if (certSelect.value === "Other") show($("cert-other-wrap"));
    else hide($("cert-other-wrap"));
  });

  // Start a session. cert/experience are required for scenarios (the AAR
  // needs them) and empty for clinical decision support — the proxy
  // accepts empty values and CDT mode has no AAR.
  async function startSession(cert, experience) {
    clearError($("start-error"));
    var btn = $("start-btn");
    btn.disabled = true;
    btn.textContent = "Starting\u2026";
    try {
      // scenario_id null = clinical decision support mode, no simulation.
      // The proxy treats a null scenario_id as CDT mode.
      var data = await apiPost("/api/session", {
        tool: state.tool,
        scenario_id: state.selectedScenarioId,
        certification_level: cert,
        experience: experience
      });
      if (!data || !data.session_id) {
        throw new Error("The service did not return a session. Please try again.");
      }
      state.sessionId = data.session_id;
      state.sessionEnded = false;
      state.aarPending = false;
      state.aarDone = false;
      openChat(data);
    } catch (e) {
      state.pendingStandaloneDd689 = false;
      var msg = errorMessage(e, "starting the session");
      showError($("start-error"), msg);
      // The red "use now" button starts from the picker, where the
      // start form (and its error line) is hidden — surface the failure
      // on the status banner as well so it is visible.
      if ($("view-start").classList.contains("hidden")) {
        setStatus(msg, "error");
      }
    } finally {
      btn.disabled = false;
      updateScenarioSelection();
    }
  }

  $("start-form").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    clearError($("start-error"));

    // Training mode: a scenario must be chosen (the proxy would
    // otherwise read a null scenario as clinical decision support).
    if (!state.selectedScenarioId) {
      showError($("start-error"), "Please choose a scenario.");
      return;
    }

    var cert = certSelect.value;
    if (cert === "Other") {
      cert = $("cert-other").value.trim();
      if (!cert) {
        showError($("start-error"), "Please type your certification level.");
        return;
      }
    }
    var experience = $("experience").value;
    if (!cert) {
      showError($("start-error"), "Please choose your certification level.");
      return;
    }
    if (!experience) {
      showError($("start-error"), "Please choose your experience level.");
      return;
    }
    startSession(cert, experience);
  });

  // ---- CDT chat persistence (sessionStorage) ----
  // A clinical decision support chat persists for the life of the tab:
  // leaving the chat view and coming back resumes the same conversation,
  // and so does reloading the page. Closing the tab ends it, because
  // sessionStorage dies with the tab. Scenario sessions are NOT
  // persisted: a transcript alone cannot resume a scenario position or
  // its AAR state.
  var cdtTranscript = []; // messages of the active CDT session
  var restoringCdt = false; // true while re-rendering a stored transcript

  function cdtStoreKey(tool) { return "transatlanticmed.cdt." + tool; }

  function loadCdtSession(tool) {
    try {
      var raw = sessionStorage.getItem(cdtStoreKey(tool));
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || !data.sessionId || !Array.isArray(data.messages)) return null;
      return data;
    } catch (e) { return null; }
  }

  function saveCdtSession(tool, sessionId, messages) {
    try {
      sessionStorage.setItem(cdtStoreKey(tool),
        JSON.stringify({ sessionId: sessionId, messages: messages }));
    } catch (e) { /* storage full or unavailable: the chat still works, it just won't resume */ }
  }

  function clearCdtSession(tool) {
    try { sessionStorage.removeItem(cdtStoreKey(tool)); } catch (e) { /* ignore */ }
  }

  // Resume a stored CDT chat for this tool, if one exists. Returns true
  // when a chat was opened (live or expired), false when there is
  // nothing stored. Throws on a service failure (not a missing session).
  async function resumeCdtSession(tool) {
    var stored = loadCdtSession(tool);
    if (!stored) return false;
    // The proxy keeps sessions in memory, so a restart (deploy, sleep)
    // since the chat was stored means the session is gone server-side.
    // Verify before resuming; only a 404 means expired.
    try {
      await apiGet("/api/session/" + encodeURIComponent(stored.sessionId));
    } catch (e) {
      if (e && e.status === 404) {
        openStoredCdtTranscript(tool, stored, true);
        return true;
      }
      throw e;
    }
    openStoredCdtTranscript(tool, stored, false);
    return true;
  }

  function clearVitalsInputs() {
    ["vitals-temp", "vitals-hr", "vitals-rr", "vitals-bp", "vitals-spo2", "vitals-pain", "vitals-ht", "vitals-wt"].forEach(function (id) {
      var el = $(id);
      if (el) el.value = "";
    });
  }

  function openStoredCdtTranscript(tool, stored, expired) {
    state.tool = tool;
    state.selectedScenarioId = null;
    state.sessionId = stored.sessionId;
    state.sessionEnded = expired;
    state.aarPending = false;
    state.aarDone = false;
    cdtTranscript = stored.messages.slice();
    state.dd689OnlyView = false;
    show($("chat-card"));
    $("chat-title").textContent = toolName(tool) + " session";
    $("session-meta").textContent = tool === "aitmc" ? "" : "Clinical decision support — no scenario";
    $("chat-guide-link").href = guideHref(tool);
    $("chat-guide-link").textContent = guideText(tool);
    $("messages").innerHTML = "";
    hide($("aar-panel"));
    hide($("aar-complete"));
    hide($("vitals-panel"));
    clearVitalsInputs();
    clearError($("chat-error"));
    hide($("end-scenario-btn"));
    updateDd689StandaloneVisibility();
    restoringCdt = true;
    stored.messages.forEach(function (m) {
      var lead = (tool === "aitmc" && m.lead === "AI-TMC MODE.") ? "AI-TMC MODE WITH DD689 GENERATOR." : (m.lead || undefined);
      addMessage(m.role, m.text, m.who, lead, m.assets);
    });
    restoringCdt = false;
    if (expired) {
      addMessage("system", "Session ended. Tap New session.");
      hide($("chat-form"));
      hide($("chat-disclaimer"));
      setChatEnabled(false);
    } else {
      show($("chat-form"));
      show($("chat-disclaimer"));
      setChatEnabled(true);
    }
    goToView("chat");
    maybeOpenPendingDd689();
  }

  // ---- Chat ----
  function openChat(sessionData) {
    // A fresh session starts a fresh transcript (CDT only; scenario
    // sessions are not persisted).
    if (state.selectedScenarioId === null) cdtTranscript = [];
    state.dd689OnlyView = false;
    show($("chat-card"));
    $("chat-title").textContent = toolName(state.tool) + " session";
    var scenario = state.scenarios.find(function (s) { return String(s.id) === String(state.selectedScenarioId); });
    $("session-meta").textContent = state.selectedScenarioId === null
      ? (state.tool === "aitmc" ? "" : "Clinical decision support — no scenario")
      : "Scenario: " + (scenario ? scenario.title : state.selectedScenarioId);
    $("chat-guide-link").href = guideHref(state.tool);
    $("chat-guide-link").textContent = guideText(state.tool);
    $("messages").innerHTML = "";
    hide($("aar-panel"));
    hide($("aar-complete"));
    hide($("vitals-panel"));
    clearVitalsInputs();
    hide($("dd689-panel"));
    hide($("dd689-form-panel"));
    state.dd689Payload = null;
    state.dd689EncounterId = null;
    state.dd689PdfFile = null;
    state.dd689Standalone = false;
    updateDd689StandaloneVisibility();
    clearError($("chat-error"));
    // No scenario in clinical decision support mode, so there is nothing
    // to end — the End scenario button only belongs on scenario sessions.
    if (state.selectedScenarioId === null) hide($("end-scenario-btn"));
    else show($("end-scenario-btn"));
    show($("chat-form"));
    show($("chat-disclaimer"));
    setChatEnabled(true);
    goToView("chat");

    // Vignette + greeting come from the proxy. The vignette is plain text
    // the proxy is allowed to send; scenario JSON itself never reaches us.
    if (sessionData.vignette) addMessage("model", sessionData.vignette, "Scenario");
    if (sessionData.greeting) {
      // CDT greeting leads with the mode label, rendered bold. The label
      // is part of the proxy's greeting text; split it off here so it can
      // be a <strong> element (messages are textContent-only, no HTML).
      // If the proxy text ever changes shape, this falls back to the
      // plain greeting.
      var cdtLead = state.tool === "aitmc" ? "AI-TMC MODE WITH DD689 GENERATOR." : "CLINICAL DECISION SUPPORT MODE.";
      var oldAitmcLead = "AI-TMC MODE.";
      if (state.selectedScenarioId === null && state.tool === "aitmc" && sessionData.greeting.indexOf(oldAitmcLead + " ") === 0) {
        addMessage("model", sessionData.greeting.slice(oldAitmcLead.length + 1), toolName(state.tool), cdtLead);
      } else if (state.selectedScenarioId === null && sessionData.greeting.indexOf(cdtLead + " ") === 0) {
        addMessage("model", sessionData.greeting.slice(cdtLead.length + 1), toolName(state.tool), cdtLead);
      } else {
        addMessage("model", sessionData.greeting, toolName(state.tool));
      }
    }
    if (!sessionData.vignette && !sessionData.greeting) {
      addMessage("system", "Session started. Describe the situation or ask your question.");
    }
    maybeOpenPendingDd689();
  }

  // All message text is added via textContent (never innerHTML), so model
  // output is rendered as plain text. CSS white-space: pre-wrap preserves
  // its line breaks. The optional lead is rendered bold ahead of the text
  // (used for the CDT mode label), separated by a single space.
  function addAssetCards(li, assets) {
    if (!Array.isArray(assets)) return;
    assets.forEach(function (asset) {
      if (!asset || !asset.image_url || !asset.pdf_url) return;
      var card = document.createElement("div");
      card.className = "asset-card";
      var title = document.createElement("h3");
      title.textContent = asset.title || "Reference asset";
      card.appendChild(title);
      var img = document.createElement("img");
      img.src = asset.image_url;
      img.alt = asset.title || "Reference asset";
      img.loading = "lazy";
      card.appendChild(img);
      var source = document.createElement("p");
      source.className = "asset-source";
      source.textContent = (asset.source_document || "Reference asset") + (asset.source_pages ? ", page " + asset.source_pages.join(", ") : "");
      card.appendChild(source);
      var actions = document.createElement("div");
      actions.className = "asset-actions";
      var openPdf = document.createElement("a");
      openPdf.href = asset.pdf_url;
      openPdf.target = "_blank";
      openPdf.rel = "noopener";
      openPdf.textContent = "Open full asset";
      actions.appendChild(openPdf);
      var openImage = document.createElement("a");
      openImage.href = asset.image_url;
      openImage.target = "_blank";
      openImage.rel = "noopener";
      openImage.textContent = "Open image";
      actions.appendChild(openImage);
      card.appendChild(actions);
      li.appendChild(card);
    });
  }

  function addMessage(role, text, who, lead, assets) {
    var whoText = who || (role === "user" ? "You" : toolName(state.tool));
    var li = document.createElement("li");
    li.className = "message " + role;
    var whoEl = document.createElement("span");
    whoEl.className = "who";
    whoEl.textContent = whoText;
    li.appendChild(whoEl);
    var body = document.createElement("span");
    if (lead) {
      var leadEl = document.createElement("strong");
      leadEl.className = lead.indexOf("AI-TMC") === 0 ? "message-lead aitmc-lead" : "message-lead";
      leadEl.textContent = lead;
      body.appendChild(leadEl);
      body.appendChild(document.createTextNode(" " + text));
    } else {
      body.textContent = text;
    }
    li.appendChild(body);
    addAssetCards(li, assets);
    $("messages").appendChild(li);
    li.scrollIntoView({ block: "nearest" });
    // Persist CDT chats (not scenarios, not restores, not ended sessions).
    if (!restoringCdt && state.selectedScenarioId === null && state.sessionId && !state.sessionEnded) {
      cdtTranscript.push({ role: role, text: text, who: whoText, lead: lead || null, assets: assets || null });
      saveCdtSession(state.tool, state.sessionId, cdtTranscript);
    }
    return li;
  }

  function setChatEnabled(enabled) {
    $("chat-input").disabled = !enabled;
    $("send-btn").disabled = !enabled;
    $("end-scenario-btn").disabled = !enabled;
  }

  $("chat-form").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    if (state.sessionEnded || state.aarDone || !state.sessionId) return;
    var input = $("chat-input");
    var text = input.value.trim();
    if (!text) return;
    input.value = "";
    clearError($("chat-error"));
    addMessage("user", text, "You");
    hideVitalsPanel();
    show($("typing"));
    $("send-btn").disabled = true;
    var sendSessionId = state.sessionId;
    try {
      var data = await apiPost("/api/chat", {
        session_id: state.sessionId,
        message: text
      });
      hide($("typing"));
      // The user started a new session while this reply was in flight;
      // drop the reply rather than showing it in the wrong conversation.
      if (state.sessionId !== sendSessionId) return;
      if (data && typeof data.reply === "string" && data.reply) {
        addMessage("model", data.reply, toolName(state.tool), null, data.assets);
      } else {
        addMessage("system", "No reply was returned. Please try sending your message again.");
      }
      // AAR flow: the proxy signals the scenario is ready to close.
      if (data && data.aar_pending === true) {
        showAarPanel();
      }
      if (data && data.vitals_request === true) {
        showVitalsPanel();
      }
      if (data && data.dd689) {
        hideVitalsPanel();
        showDd689(data.dd689);
      }
    } catch (e) {
      hide($("typing"));
      var msg = errorMessage(e, "sending your message");
      showError($("chat-error"), msg);
      if (/session has expired/i.test(msg)) {
        state.sessionEnded = true;
        setChatEnabled(false);
      }
    } finally {
      if (!state.sessionEnded && !state.aarDone) $("send-btn").disabled = false;
    }
  });

  // ---- Vitals ----
  var vitalsFields = [
    ["Temp", "vitals-temp"],
    ["HR", "vitals-hr"],
    ["RR", "vitals-rr"],
    ["BP", "vitals-bp"],
    ["SpO2", "vitals-spo2"],
    ["Pain", "vitals-pain"],
    ["Ht", "vitals-ht"],
    ["Wt", "vitals-wt"]
  ];

  function showVitalsPanel() {
    vitalsFields.forEach(function (field) { $(field[1]).value = ""; });
    show($("vitals-panel"));
    $("vitals-panel").scrollIntoView({ block: "nearest" });
  }

  function hideVitalsPanel() {
    hide($("vitals-panel"));
  }

  function vitalsMessage() {
    var entered = [];
    vitalsFields.forEach(function (field) {
      var value = $(field[1]).value.trim();
      if (value) entered.push(field[0] + ": " + value);
    });
    if (!entered.length) return "I do not have vitals yet.";
    return "Vitals: " + entered.join(", ") + ". Blank fields were not entered.";
  }

  $("vitals-send-btn").addEventListener("click", function () {
    $("chat-input").value = vitalsMessage();
    hideVitalsPanel();
    $("chat-form").requestSubmit();
  });

  // ---- DD689 ----
  function makeEncounterId() {
    var alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    var bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, function (b) { return alphabet[b % alphabet.length]; }).join("");
  }

  function maybeOpenPendingDd689() {
    if (!state.pendingStandaloneDd689 || state.tool !== "aitmc") return;
    state.pendingStandaloneDd689 = false;
    var btn = $("dd689-standalone-open-btn");
    if (btn) btn.click();
  }

  function openStandaloneDd689Only() {
    state.tool = "aitmc";
    state.selectedScenarioId = null;
    state.sessionId = null;
    state.sessionEnded = false;
    state.aarPending = false;
    state.aarDone = false;
    state.dd689OnlyView = true;
    state.dd689Standalone = true;
    state.dd689Payload = {};
    state.dd689EncounterId = null;
    state.dd689PdfFile = null;
    $("chat-title").textContent = "DD689 generator";
    $("session-meta").textContent = "No AI chat";
    $("chat-guide-link").href = guideHref("aitmc");
    $("chat-guide-link").textContent = guideText("aitmc");
    hide($("chat-card"));
    updateDd689StandaloneVisibility();
    populateDd689Form();
    show($("dd689-form-panel"));
    goToView("chat", { force: true });
    $("dd689-form-panel").scrollIntoView({ block: "nearest" });
  }

  function updateDd689StandaloneVisibility() {
    var card = $("dd689-standalone-card");
    if (!card) return;
    if (state.tool === "aitmc") show(card); else hide(card);
  }

  function showDd689(payload) {
    state.dd689Standalone = false;
    state.dd689Payload = payload;
    state.dd689EncounterId = makeEncounterId();
    state.dd689PdfFile = null;
    $("dd689-summary").textContent = payload.provider_now
      ? "Provider Now. Encounter " + state.dd689EncounterId + ". A DD689 draft can be prepared for provider signature."
      : "Plan and disposition are ready. Encounter " + state.dd689EncounterId + ". Review and sign the DD689.";
    $("dd689-open-btn").textContent = payload.provider_now ? "Prepare provider draft" : "Generate DD689";
    show($("dd689-panel"));
    $("dd689-panel").scrollIntoView({ block: "nearest" });
  }

  function populateDd689Form() {
    var p = state.dd689Payload || {};
    var now = new Date();
    var ymd = now.getFullYear() + String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
    clearError($("dd689-error"));
    $("dd689-date").value = ymd;
    $("dd689-encounter-id").value = state.dd689EncounterId || "";
    hide($("dd689-download"));
    $("dd689-condition-type").value = p.condition_type === "injury" ? "injury" : "illness";
    $("dd689-condition").value = p.medical_condition || "";
    $("dd689-disposition").value = p.dd689_disposition || "DUTY";
    $("dd689-other").value = p.other_disposition || "";
    $("dd689-remarks").value = p.remarks || "";
    show($("dd689-remarks-label"));
    if (state.dd689Standalone) hide($("dd689-encounter-label")); else show($("dd689-encounter-label"));
    $("dd689-privacy-note").textContent = state.dd689Standalone
      ? "No patient identifiers are entered here. The standalone PDF is generated in your browser and does not use an Encounter ID."
      : "No patient identifiers are entered here. The PDF carries the Encounter ID only.";
    $("dd689-treatment").value = p.treatment_instructions || "";
    $("dd689-quarters").value = p.quarters || "";
    $("dd689-profile").value = p.duty_limits && !/^(none|no profile|not given)$/i.test(p.duty_limits.trim()) ? "Given" : "Not given";
    $("dd689-return").value = p.return_precautions || "";
    $("dd689-line-duty").value = "";
    if (p.provider_now) {
      hide($("dd689-signature-block"));
      show($("dd689-provider-note"));
      $("dd689-generate-btn").textContent = "Create provider draft PDF";
    } else {
      show($("dd689-signature-block"));
      hide($("dd689-provider-note"));
      $("dd689-generate-btn").textContent = "Sign and create PDF";
    }
  }

  $("dd689-open-btn").addEventListener("click", function () {
    populateDd689Form();
    show($("dd689-form-panel"));
    $("dd689-form-panel").scrollIntoView({ block: "nearest" });
  });

  $("dd689-standalone-open-btn").addEventListener("click", function () {
    state.dd689Standalone = true;
    state.dd689Payload = {};
    state.dd689EncounterId = null;
    state.dd689PdfFile = null;
    populateDd689Form();
    show($("dd689-form-panel"));
    $("dd689-form-panel").scrollIntoView({ block: "nearest" });
  });

  var dd689Canvas = $("dd689-signature");
  var dd689Ctx = dd689Canvas.getContext("2d");
  var dd689Drawing = false;
  var dd689HasSignature = false;
  dd689Ctx.lineWidth = 3;
  dd689Ctx.lineCap = "round";
  function dd689Point(evt) {
    var r = dd689Canvas.getBoundingClientRect();
    return {
      x: (evt.clientX - r.left) * (dd689Canvas.width / r.width),
      y: (evt.clientY - r.top) * (dd689Canvas.height / r.height)
    };
  }
  dd689Canvas.addEventListener("pointerdown", function (evt) {
    dd689Drawing = true;
    dd689HasSignature = true;
    var pt = dd689Point(evt);
    dd689Ctx.beginPath();
    dd689Ctx.moveTo(pt.x, pt.y);
  });
  dd689Canvas.addEventListener("pointermove", function (evt) {
    if (!dd689Drawing) return;
    var pt = dd689Point(evt);
    dd689Ctx.lineTo(pt.x, pt.y);
    dd689Ctx.stroke();
  });
  dd689Canvas.addEventListener("pointerup", function () { dd689Drawing = false; });
  dd689Canvas.addEventListener("pointerleave", function () { dd689Drawing = false; });
  $("dd689-clear-signature").addEventListener("click", function () {
    dd689Ctx.clearRect(0, 0, dd689Canvas.width, dd689Canvas.height);
    dd689HasSignature = false;
  });

  var dd689Fields = {
    illness: "form1[0].page1[0].Block1[0].ill[0]",
    injury: "form1[0].page1[0].Block1[0].inj[0]",
    condition: "form1[0].page1[0].Block1[0].TextField1[0]",
    date: "form1[0].page1[0].Block2[0]",
    patientName: "form1[0].page1[0].Block3-5[0].PatientName[0]",
    dodId: "form1[0].page1[0].Block3-5[0].DoDId[0]",
    grade: "form1[0].page1[0].Block3-5[0].Grade[0]",
    organization: "form1[0].page1[0].Block6[0]",
    lodNo: "form1[0].page1[0].medicOfficer[0].Block10[0].No[0]",
    lodYes: "form1[0].page1[0].medicOfficer[0].Block10[0].Yes[0]",
    duty: "form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].duty[0]",
    quarters: "form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].quarter[0]",
    sickbay: "form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].sickbay[0]",
    hospital: "form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].hospital[0]",
    other: "form1[0].page1[0].medicOfficer[0].Block11[0].Checklist[0].other[0]",
    remarks: "form1[0].page1[0].medicOfficer[0].Remarks12[0]"
  };

  function cleanPdfText(value, max) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, max || 2000);
  }

  function setPdfText(form, name, value, fontSize) {
    try {
      var field = form.getTextField(name);
      field.setText(cleanPdfText(value, 2000));
      field.setFontSize(fontSize || 9);
    } catch (_) { /* field absent */ }
  }

  function setPdfCheck(form, name, checked) {
    try {
      var field = form.getCheckBox(name);
      if (checked) field.check(); else field.uncheck();
    } catch (_) { /* field absent */ }
  }

  function wrapPdfText(text, font, size, maxWidth) {
    var words = cleanPdfText(text, 500).split(" ").filter(Boolean);
    var lines = [];
    var line = "";
    words.forEach(function (word) {
      var next = line ? line + " " + word : word;
      if (font.widthOfTextAtSize(next, size) > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    });
    if (line) lines.push(line);
    return lines;
  }

  function dataUrlBytes(dataUrl) {
    var base64 = dataUrl.split(",")[1] || "";
    var binary = atob(base64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  $("dd689-generate-btn").addEventListener("click", async function () {
    var p = state.dd689Payload || {};
    var btn = $("dd689-generate-btn");
    btn.disabled = true;
    try {
      if (!window.PDFLib) throw new Error("PDF tools did not load. Reload the page and try again.");
      var encounterId = state.dd689Standalone ? "" : (state.dd689EncounterId || makeEncounterId());
      state.dd689EncounterId = encounterId || null;
      $("dd689-encounter-id").value = encounterId;
      if (!p.provider_now) {
        if (!$("dd689-medic-name").value.trim() || !$("dd689-medic-rank").value.trim()) {
          throw new Error("Medic name and rank are required to sign.");
        }
        if (!$("dd689-attest").checked) throw new Error("Attestation is required to sign.");
        if (!dd689HasSignature) throw new Error("Signature is required to sign.");
      }

      var templateRes = await fetch("assets/dd689.pdf?v=20261128m");
      if (!templateRes.ok) throw new Error("DD689 template did not load.");
      var pdf = await PDFLib.PDFDocument.load(await templateRes.arrayBuffer(), { ignoreEncryption: true });
      var form = pdf.getForm();
      var font = await pdf.embedFont(PDFLib.StandardFonts.Helvetica);
      var disposition = $("dd689-disposition").value;
      var remarksParts = [];
      if ($("dd689-remarks").value.trim()) remarksParts.push($("dd689-remarks").value.trim());
      if ($("dd689-treatment").value.trim()) remarksParts.push("Treatment: " + $("dd689-treatment").value.trim());
      if ($("dd689-quarters").value.trim()) remarksParts.push("Quarters: " + $("dd689-quarters").value.trim());
      remarksParts.push("Profile: " + $("dd689-profile").value);
      if ($("dd689-return").value.trim()) remarksParts.push("Return if: " + $("dd689-return").value.trim());
      if (!state.dd689Standalone) remarksParts.push("Encounter ID: " + encounterId);

      setPdfText(form, dd689Fields.condition, $("dd689-condition").value);
      setPdfText(form, dd689Fields.date, $("dd689-date").value);
      setPdfText(form, dd689Fields.patientName, state.dd689Standalone ? "" : "Encounter " + encounterId);
      setPdfText(form, dd689Fields.dodId, "");
      setPdfText(form, dd689Fields.grade, "");
      setPdfText(form, dd689Fields.organization, "");
      setPdfText(form, dd689Fields.remarks, remarksParts.join(" "), 7.2);
      setPdfCheck(form, dd689Fields.illness, $("dd689-condition-type").value === "illness");
      setPdfCheck(form, dd689Fields.injury, $("dd689-condition-type").value === "injury");
      setPdfCheck(form, dd689Fields.lodYes, $("dd689-line-duty").value === "yes");
      setPdfCheck(form, dd689Fields.lodNo, $("dd689-line-duty").value === "no");
      setPdfCheck(form, dd689Fields.duty, disposition === "DUTY");
      setPdfCheck(form, dd689Fields.quarters, disposition === "QUARTERS");
      setPdfCheck(form, dd689Fields.sickbay, disposition === "SICK BAY");
      setPdfCheck(form, dd689Fields.hospital, disposition === "HOSPITAL");
      setPdfCheck(form, dd689Fields.other, disposition === "OTHER");
      try { form.updateFieldAppearances(font); } catch (_) { /* keep values */ }
      try {
        form.flatten();
        pdf.catalog.delete(PDFLib.PDFName.of("AcroForm"));
      } catch (_) { /* keep form if flatten fails */ }

      var page = pdf.getPages()[0];
      var disclaimer = "FOR PATIENT AND COMMANDER: AI was used during this patient encounter and to generate this form. No PII or PHI was collected or shared with any third party or AI model. PII appearing on this form was entered locally by the medical provider at the time care was rendered.";
      var remarksRect = { x: 37.417, y: 384.457, width: 267.166 };
      var disclaimerLines = wrapPdfText(disclaimer, font, 5.2, remarksRect.width - 4);
      disclaimerLines.forEach(function (line, i) {
        page.drawText(line, {
          x: remarksRect.x + 2,
          y: remarksRect.y + 3 + ((disclaimerLines.length - 1 - i) * 6.2),
          size: 5.2,
          font: font,
          color: PDFLib.rgb(0.15, 0.15, 0.15)
        });
      });
      var sigRect = { x: 307.418, y: 341.258, width: 267.164, height: 25.964 };
      if (p.provider_now) {
        page.drawText("Pending provider signature. Provider Now disposition.", {
          x: sigRect.x + 2, y: sigRect.y + 10, size: 8, font: font, color: PDFLib.rgb(0.15, 0.15, 0.15)
        });
      } else {
        var image = await pdf.embedPng(dataUrlBytes(dd689Canvas.toDataURL("image/png")));
        page.drawImage(image, { x: sigRect.x + 4, y: sigRect.y + 9, width: sigRect.width - 8, height: 15 });
        var signerLine = "Electronically signed by " + $("dd689-medic-name").value.trim() + ", " +
          $("dd689-medic-rank").value.trim() + ", " + ($("dd689-medic-role").value.trim() || "Medic") +
          (state.dd689Standalone ? "" : " | Encounter " + encounterId);
        wrapPdfText(signerLine, font, 6, sigRect.width).forEach(function (line, i) {
          page.drawText(line, { x: sigRect.x + 2, y: sigRect.y + 2 - (i * 6), size: 6, font: font, color: PDFLib.rgb(0.15, 0.15, 0.15) });
        });
      }

      var bytes = await pdf.save();
      var blob = new Blob([bytes], { type: "application/pdf" });
      var file = new File([blob], state.dd689Standalone ? "DD689.pdf" : "DD689-" + encounterId + ".pdf", { type: "application/pdf" });
      state.dd689PdfFile = file;
      var url = URL.createObjectURL(blob);
      var link = $("dd689-download-link");
      link.href = url;
      link.download = file.name;
      show($("dd689-download"));
      link.click();
    } catch (e) {
      var dd689Msg = errorMessage(e, "generating the DD689");
      if (state.dd689OnlyView) showError($("dd689-error"), dd689Msg);
      else addMessage("system", dd689Msg);
    } finally {
      btn.disabled = false;
    }
  });

  $("dd689-share-btn").addEventListener("click", async function () {
    var file = state.dd689PdfFile;
    if (!file) return;
    try {
      if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({ files: [file], title: "DD689", text: "Sick call slip" });
      } else {
        addMessage("system", "Share sheet is not available here. Download the PDF and attach it from Downloads or Files.");
      }
    } catch (e) {
      if (!e || e.name !== "AbortError") {
        var shareMsg = errorMessage(e, "sharing the DD689");
        if (state.dd689OnlyView) showError($("dd689-error"), shareMsg);
        else addMessage("system", shareMsg);
      }
    }
  });

  // ---- AAR flow ----
  // The full AAR text is already in the chat as the model's reply; the
  // panel is only the approval control, so it shows a short prompt
  // instead of repeating the whole report.
  function showAarPanel() {
    state.aarPending = true;
    $("aar-approval-message").textContent =
      "Your after-action report is ready. Review it in the chat above, " +
      "then approve to generate your downloadable report.";
    show($("aar-panel"));
    $("aar-panel").scrollIntoView({ block: "nearest" });
  }

  $("aar-approve-btn").addEventListener("click", async function () {
    var btn = $("aar-approve-btn");
    btn.disabled = true;
    btn.textContent = "Generating AAR\u2026";
    clearError($("chat-error"));
    try {
      var data = await apiPost("/api/aar", { session_id: state.sessionId });
      if (!data || !data.learner_id || !data.download_url) {
        throw new Error("The service did not return an after-action report. Please try again.");
      }
      state.aarDone = true;
      state.aarPending = false;
      hide($("aar-panel"));
      $("aar-learner-id").textContent = data.learner_id;
      // download_url is a path on the AAR service; prefix with its base URL.
      var link = $("aar-download-link");
      link.href = data.download_url.startsWith("http")
        ? data.download_url
        : AAR_BASE_URL + data.download_url;
      show($("aar-complete"));
      addMessage("system", "Scenario complete.");
      setChatEnabled(false);
      $("aar-complete").scrollIntoView({ block: "nearest" });
    } catch (e) {
      showError($("chat-error"), errorMessage(e, "generating the after-action report"));
      btn.disabled = false;
      btn.textContent = "Approve & download AAR";
    }
  });

  // ---- End scenario / New session ----
  // Ending a scenario runs the same AAR flow as declaring the exercise
  // complete in chat: the button sends a completion message through the
  // normal chat path, the model presents the AAR, and the approve /
  // download panel follows. No new server endpoint is needed.
  // Clinical decision support has no scenario and no AAR, so the button
  // is hidden there (see openChat); the CDT branch below is only a
  // fallback if the button is ever shown in that mode.
  $("end-scenario-btn").addEventListener("click", async function () {
    if (state.sessionEnded || !state.sessionId) return;
    // An AAR is already waiting for approval — just stop the chat and
    // leave the panel visible.
    if (state.aarPending) {
      state.sessionEnded = true;
      setChatEnabled(false);
      addMessage("system", "Scenario ended. Your after-action report is ready below.");
      return;
    }
    // No scenario loaded (clinical decision support): no AAR exists.
    if (state.selectedScenarioId === null) {
      state.sessionEnded = true;
      setChatEnabled(false);
      addMessage("system", "Session ended. Start a new session to begin again, " +
        "or use “New session” to choose a different tool or scenario.");
      return;
    }
    var btn = $("end-scenario-btn");
    btn.disabled = true;
    addMessage("system", "You ended the scenario. Requesting the after-action review\u2026");
    show($("typing"));
    clearError($("chat-error"));
    try {
      var data = await apiPost("/api/chat", {
        session_id: state.sessionId,
        message: "I declare the exercise complete. Please present the after-action review."
      });
      hide($("typing"));
      if (data && typeof data.reply === "string" && data.reply) {
        addMessage("model", data.reply, toolName(state.tool));
      }
      if (data && data.aar_pending === true) {
        showAarPanel();
        state.sessionEnded = true;
        setChatEnabled(false);
      } else {
        // The model did not produce an AAR (it may have asked a question
        // instead). Leave the session open so the learner can continue
        // or declare the exercise complete in chat.
        addMessage("system", "The after-action review was not ready yet. You can " +
          "continue the scenario, or declare the exercise complete in chat.");
        btn.disabled = false;
      }
    } catch (e) {
      hide($("typing"));
      showError($("chat-error"), errorMessage(e, "ending the scenario"));
      btn.disabled = false;
    }
  });

  $("new-session-btn").addEventListener("click", function () {
    // In clinical decision support, "New session" means what it says:
    // end this conversation and start a fresh one with the same tool.
    if (state.selectedScenarioId === null && state.tool) {
      var tool = state.tool;
      clearCdtSession(tool);
      state.sessionId = null;
      state.sessionEnded = false;
      state.aarPending = false;
      state.aarDone = false;
      cdtTranscript = [];
      $("messages").innerHTML = "";
      $("chat-input").value = "";
      hide($("aar-panel"));
      hide($("aar-complete"));
      clearError($("chat-error"));
      startSession("", "");
      return;
    }
    state.sessionId = null;
    state.selectedScenarioId = null;
    state.sessionEnded = false;
    state.aarPending = false;
    state.aarDone = false;
    $("messages").innerHTML = "";
    $("chat-input").value = "";
    hide($("aar-panel"));
    hide($("aar-complete"));
    clearError($("chat-error"));
    goToView("picker");
    checkHealth();
  });

  // ---- Init ----
  if (!PROXY_URL) {
    setStatus("No service address is configured. The owner needs to set " +
      "proxyUrl in config.js to the deployed proxy address.", "error");
  } else {
    checkHealth();
  }

  // ---- Deep link: ?tool=role1 or ?tool=foxtwo opens that tool's
  // training screen (scenario picker). ----
  try {
    var deepTool = new URLSearchParams(window.location.search).get("tool");
    if (deepTool === "dd689") {
      var dd689Btn = document.querySelector("[data-dd689]");
      if (dd689Btn) dd689Btn.click();
    } else if (deepTool === "role1" || deepTool === "foxtwo" || deepTool === "aitmc") {
      var deepBtn = deepTool === "aitmc"
        ? document.querySelector('[data-cdt="aitmc"]')
        : document.querySelector('[data-train="' + deepTool + '"]');
      if (deepBtn) deepBtn.click();
    }
  } catch (e) { /* ignore malformed URLs */ }
})();
