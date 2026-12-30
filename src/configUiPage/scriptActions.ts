// Browser script part 6/6: model discovery/testing actions, scope switching, config saving, and init().
// Depends on shared state & renderers from parts 1-5.
export const CONFIG_UI_SCRIPT_ACTIONS = `  async function runGetModels() {
    const discoveryKey = getModelDiscoveryKey();
    const statusEl = document.getElementById("testStatus");
    const getButtons = Array.from(document.querySelectorAll('[data-get-models="1"]'));
    for (const b of getButtons) {
      b.disabled = true;
      b.textContent = "Loading...";
    }
    if (statusEl) {
      statusEl.className = "test-status";
      statusEl.textContent = "Fetching live models from provider...";
    }
    try {
      const res = await api("/api/test-connection", {
        method: "POST",
        body: JSON.stringify({ scope: activeScope, draft: getTestDraft() }),
      });
      if (discoveryKey !== getModelDiscoveryKey()) {
        renderSections();
        return;
      }
      fetchedModels = res.models || [];
      fetchedModelsKey = discoveryKey;
      const enrichNote =
        res.enrichedCount > 0
          ? " (" + res.enrichedCount + " enriched with models.dev details)"
          : "";
      lastTestStatus = {
        kind: "ok",
        text:
          "Loaded " +
          fetchedModels.length +
          " live models in " +
          res.latencyMs +
          " ms" +
          enrichNote +
          ".",
      };
      renderSections();
    } catch (err) {
      if (discoveryKey !== getModelDiscoveryKey()) {
        renderSections();
        return;
      }
      lastTestStatus = { kind: "err", text: err.message };
      if (statusEl) {
        statusEl.className = "test-status err";
        statusEl.textContent = err.message;
      } else {
        showBanner("err", err.message);
      }
      for (const b of getButtons) {
        b.disabled = false;
        b.textContent = "Get models";
      }
    }
  }

  async function runModelTest() {
    const statusEl = document.getElementById("testStatus");
    const testBtn = document.getElementById("testModelBtn");
    if (testBtn) {
      testBtn.disabled = true;
      testBtn.textContent = "Testing...";
    }
    if (statusEl) {
      statusEl.className = "test-status";
      statusEl.textContent = "Testing selected model...";
    }
    try {
      const res = await api("/api/test-model", {
        method: "POST",
        body: JSON.stringify({ scope: activeScope, draft: getTestDraft() }),
      });
      const preview = res.replyPreview ? ' ("' + res.replyPreview + '")' : "";
      lastTestStatus = {
        kind: "ok",
        text: "Test passed! " + res.model + " replied in " + res.latencyMs + " ms" + preview + ".",
      };
      if (statusEl) {
        statusEl.className = "test-status ok";
        statusEl.textContent = lastTestStatus.text;
      }
    } catch (err) {
      lastTestStatus = { kind: "err", text: err.message };
      if (statusEl) {
        statusEl.className = "test-status err";
        statusEl.textContent = err.message;
      } else {
        showBanner("err", err.message);
      }
    } finally {
      if (testBtn) {
        testBtn.disabled = false;
        testBtn.textContent = "Test";
      }
    }
  }

  function switchScope(nextScope) {
    if (nextScope === activeScope) return;
    if (dirty && !window.confirm("Switch save location and discard unsaved edits?")) return;
    activeScope = nextScope;
    loadDraftFromScope();
    updateScopeChrome();
    renderSections();
    clearBanner();
  }

  scopePersonalBtn.addEventListener("click", () => switchScope("personal"));
  scopeProjectBtn.addEventListener("click", () => switchScope("project"));

  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      searchQuery = "";
      searchInput.value = "";
      document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderSections();
    });
  });

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderSections();
  });

  function toSavedModelMeta(modelObj) {
    if (!modelObj) return null;
    const meta = {};
    if (modelObj.name && modelObj.name !== modelObj.id) meta.name = modelObj.name;
    if (typeof modelObj.contextLength === "number" && modelObj.contextLength > 0) {
      meta.contextLength = Math.floor(modelObj.contextLength);
    }
    if (typeof modelObj.inputLimit === "number" && modelObj.inputLimit > 0) {
      meta.inputLimit = Math.floor(modelObj.inputLimit);
    }
    if (typeof modelObj.maxOutputTokens === "number" && modelObj.maxOutputTokens > 0) {
      meta.maxOutputTokens = Math.floor(modelObj.maxOutputTokens);
    }
    if (typeof modelObj.reasoning === "boolean") {
      meta.reasoning = modelObj.reasoning;
    }
    if (Array.isArray(modelObj.supportedEfforts) && modelObj.supportedEfforts.length > 0) {
      meta.supportedEfforts = modelObj.supportedEfforts;
    }
    if (typeof modelObj.attachment === "boolean") meta.attachment = modelObj.attachment;
    if (typeof modelObj.toolCall === "boolean") meta.toolCall = modelObj.toolCall;
    if (typeof modelObj.structuredOutput === "boolean") meta.structuredOutput = modelObj.structuredOutput;
    if (typeof modelObj.temperature === "boolean") meta.temperature = modelObj.temperature;
    if (Array.isArray(modelObj.inputModalities) && modelObj.inputModalities.length > 0) {
      meta.inputModalities = modelObj.inputModalities;
    }
    if (Array.isArray(modelObj.outputModalities) && modelObj.outputModalities.length > 0) {
      meta.outputModalities = modelObj.outputModalities;
    }
    if (typeof modelObj.supportsImages === "boolean") {
      meta.supportsImages = modelObj.supportsImages;
    }
    if (typeof modelObj.supportsPdf === "boolean") {
      meta.supportsPdf = modelObj.supportsPdf;
    }
    if (typeof modelObj.supportsAudio === "boolean") {
      meta.supportsAudio = modelObj.supportsAudio;
    }
    if (modelObj.maxTokensField === "max_tokens" || modelObj.maxTokensField === "max_completion_tokens") {
      meta.maxTokensField = modelObj.maxTokensField;
    }
    if (modelObj.chatCompatibility && typeof modelObj.chatCompatibility === "object") {
      meta.chatCompatibility = modelObj.chatCompatibility;
    }
    if (modelObj.cost && typeof modelObj.cost === "object" && Object.keys(modelObj.cost).length > 0) {
      meta.cost = modelObj.cost;
    }
    return Object.keys(meta).length > 0 ? meta : null;
  }

  function getActiveCandidateModels() {
    const liveModels = getLiveSetupModels();
    return liveModels.length > 0 ? liveModels : getDraftCatalogProvider()?.models || [];
  }

  async function saveConfigWithMode(mode) {
    const isSetupOverwrite = mode === "selected" || mode === "all";
    if (isSetupOverwrite && (activeTab !== "advanced" || advUseModelsDev) && !providerCatalog) {
      const setupTab = activeTab;
      const setupScope = activeScope;
      await loadProviderCatalog();
      if (activeTab !== setupTab || activeScope !== setupScope) return;
    }
    if (hasRunningAgents()) {
      showBanner("err", "Settings cannot be changed while agents are running. Stop running agents first.");
      return;
    }
    const effectiveModel =
      draft.model !== undefined && String(draft.model).trim().length > 0
        ? String(draft.model).trim()
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model")).trim()
          : "";
    const candidates = getActiveCandidateModels();

    const isAdv = activeTab === "advanced";
    const resolveForSave = (id) =>
      isAdv ? resolveAdvancedModelDetails(id) : findModelDetails(id, candidates);

    let payloadToSave = draft;

    if (isSetupOverwrite) {
      const scopeName = activeScope === "personal" ? "Personal" : "Project";
      const tabName = isAdv ? "Advanced Setup" : "Simple Setup";
      if (
        !window.confirm(
          "Saving from " +
            tabName +
            " will replace your current provider and model settings in " +
            scopeName +
            " settings (Harness and Protocol settings will be kept). Continue?",
        )
      ) {
        return;
      }
      const SETUP_REPLACED_KEYS = new Set([
        "baseUrl",
        "apiKey",
        "apiStyle",
        "model",
        "reasoningEffort",
        "availableModels",
        "modelCatalog",
        "apiKeyHeader",
        "apiKeyPrefix",
        "apiKeyQueryParam",
        "extraHeaders",
        "sessionIdHeaders",
        "serviceTier",
        "providerRouting",
        "extraBody",
      ]);
      const fresh = {};
      // Keep Harness Settings, Protocol Settings, and other non-setup values intact
      for (const [k, v] of Object.entries(draft)) {
        if (!SETUP_REPLACED_KEYS.has(k)) fresh[k] = v;
      }
      const copyIfPresent = (k) => {
        if (draft[k] !== undefined) fresh[k] = draft[k];
      };
      for (const k of ["baseUrl", "apiKey", "apiStyle", "model", "reasoningEffort"]) {
        copyIfPresent(k);
      }
      if (isAdv) {
        for (const f of ADVANCED_AUTH_FIELDS) {
          copyIfPresent(f.key);
        }
      }

      const personalVals =
        activeScope === "project" && serverState && serverState.scopes.personal.values
          ? serverState.scopes.personal.values
          : null;
      const personalHasCatalog =
        personalVals &&
        personalVals.modelCatalog &&
        typeof personalVals.modelCatalog === "object" &&
        Object.keys(personalVals.modelCatalog).length > 0;

      if (mode === "selected") {
        if (!effectiveModel) {
          showBanner("err", "Pick or enter a model before saving only the selected model.");
          return;
        }
        fresh.model = effectiveModel;
        fresh.availableModels = [effectiveModel];
        const info = resolveForSave(effectiveModel);
        const meta = toSavedModelMeta(info);
        if (meta) {
          fresh.modelCatalog = { [effectiveModel]: meta };
        } else if (personalHasCatalog) {
          fresh.modelCatalog = {};
        }
      } else {
        const personalAvail = personalVals ? personalVals.availableModels : undefined;
        const hasPersonalAvail =
          (Array.isArray(personalAvail) && personalAvail.length > 0) ||
          (typeof personalAvail === "string" && personalAvail.trim().length > 0);
        if (hasPersonalAvail) {
          fresh.availableModels = [];
        }
        const catalogMap = {};
        if (!isAdv || advUseModelsDev) {
          for (const m of candidates) {
            const meta = toSavedModelMeta(m);
            if (meta) catalogMap[m.id] = meta;
          }
        }
        if (effectiveModel && (!catalogMap[effectiveModel] || (isAdv && advModelsDevOverrideId))) {
          const meta = toSavedModelMeta(resolveForSave(effectiveModel));
          if (meta) catalogMap[effectiveModel] = meta;
        }
        if (Object.keys(catalogMap).length > 0) {
          fresh.modelCatalog = catalogMap;
        } else if (personalHasCatalog) {
          fresh.modelCatalog = {};
        }
      }
      payloadToSave = fresh;
    }

    saveBtn.disabled = true;
    const onlyBtn = document.getElementById("saveOnlyModelBtn");
    const allBtn = document.getElementById("saveAllModelsBtn");
    if (onlyBtn) onlyBtn.disabled = true;
    if (allBtn) allBtn.disabled = true;
    clearBanner();
    try {
      serverState = await api("/api/config", {
        method: "POST",
        body: JSON.stringify({
          scope: activeScope,
          values: payloadToSave,
          expectedRevision: serverState?.scopes?.[activeScope]?.revision,
        }),
      });
      runningAgents = serverState.runningAgents || [];
      loadDraftFromScope();
      updateScopeChrome();
      renderSections();
      const scopeLabel = activeScope === "personal" ? "Personal" : "Project";
      const modeNote =
        mode === "selected"
          ? " (only selected model: " + effectiveModel + ")"
          : mode === "all"
            ? " (all provider models)"
            : "";
      showBanner("ok", "Saved to " + scopeLabel + " settings" + modeNote + ". " + serverState.saveNotice);
    } catch (err) {
      showBanner("err", err.message);
      refreshRunningAgents();
    } finally {
      updateRunningAgentsUi();
    }
  }

  saveBtn.addEventListener("click", () => saveConfigWithMode("default"));

  closeBtn.addEventListener("click", async () => {
    if (dirty && !window.confirm("You have unsaved changes. Close the settings helper anyway?")) return;
    try {
      await api("/api/shutdown", { method: "POST", body: "{}" });
    } catch {
      // Server may close before responding.
    }
    document.body.innerHTML =
      '<div class="closed-screen"><h2>Settings helper closed</h2><p style="color:var(--muted)">Your local settings helper has stopped. You can close this browser tab.</p></div>';
  });

  async function init() {
    try {
      serverState = await api("/api/config");
      runningAgents = serverState.runningAgents || [];
      activeScope = serverState.defaultScope || "personal";
      loadDraftFromScope();
      updateScopeChrome();
      renderSections();
      loadProviderCatalog(false);
      window.addEventListener("focus", async () => {
        void refreshRunningAgents();
        if (dirty || activeTab !== "security") return;
        try {
          const latest = await api("/api/config");
          if (dirty || activeTab !== "security") return;
          serverState = latest;
          loadDraftFromScope();
          updateScopeChrome();
          renderSections();
        } catch {
          // Keep the visible draft if the helper is no longer reachable.
        }
      });
      setInterval(refreshRunningAgents, 3000);
    } catch (err) {
      showBanner("err", "Could not load settings: " + err.message);
    }
  }

  init();`;
