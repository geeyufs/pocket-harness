// Browser script part 2/6: API helpers, banners, scope chrome, provider catalog loading, and Simple Setup view.
// Depends on shared state & DOM refs from scriptSchema.ts.
export const CONFIG_UI_SCRIPT_SIMPLE_SETUP = `  async function api(endpoint, options = {}) {
    const res = await fetch(endpoint, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        "X-Pocket-Harness-Token": TOKEN,
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || ("Request failed (" + res.status + ")"));
    }
    return data;
  }

  function showBanner(kind, message) {
    statusBanner.className = "banner show " + kind;
    statusBanner.textContent = message;
  }

  function clearBanner() {
    statusBanner.className = "banner";
    statusBanner.textContent = "";
  }

  function hasRunningAgents() {
    return Array.isArray(runningAgents) && runningAgents.length > 0;
  }

  function updateRunningAgentsUi() {
    const locked = hasRunningAgents();
    if (locked) {
      const modes = [...new Set(runningAgents.map((a) => (a.mode === "acp" ? "ACP" : a.mode)))].join(", ");
      const countLabel =
        runningAgents.length === 1 ? "1 agent is currently running" : runningAgents.length + " agents are currently running";
      runningBanner.className = "banner show err";
      runningBanner.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">' +
          '<span><strong>Settings locked:</strong> ' +
            escapeHtml(countLabel + " (" + modes + "). Stop running agents before saving changes.") +
          '</span>' +
          '<button type="button" class="btn" id="recheckAgentsBtn">Recheck</button>' +
        '</div>';
      const recheck = document.getElementById("recheckAgentsBtn");
      if (recheck) recheck.addEventListener("click", refreshRunningAgents);
    } else {
      runningBanner.className = "banner";
      runningBanner.textContent = "";
    }
    saveBtn.disabled = locked || !dirty;
    const onlyBtn = document.getElementById("saveOnlyModelBtn");
    const allBtn = document.getElementById("saveAllModelsBtn");
    if (onlyBtn) onlyBtn.disabled = locked;
    if (allBtn) allBtn.disabled = locked;
  }

  async function refreshRunningAgents() {
    try {
      const res = await api("/api/running-agents");
      runningAgents = res.runningAgents || [];
      updateRunningAgentsUi();
    } catch {
      // Ignore transient poll errors.
    }
  }

  function setDirty(value) {
    dirty = value;
    dirtyPill.style.display = dirty ? "inline-block" : "none";
    saveBtn.disabled = hasRunningAgents() || !dirty;
  }

  function getScopeValues() {
    if (!serverState) return {};
    return serverState.scopes[activeScope].values || {};
  }

  function loadDraftFromScope() {
    draft = structuredClone(getScopeValues());
    setDirty(false);
  }

  function updateScopeChrome() {
    scopePersonalBtn.classList.toggle("active", activeScope === "personal");
    scopeProjectBtn.classList.toggle("active", activeScope === "project");
    if (!serverState) return;
    const info = serverState.scopes[activeScope];
    scopePathBox.innerHTML =
      "<strong>" + (activeScope === "personal" ? "Personal settings" : "Project settings") + "</strong>" +
      escapeHtml(info.path) +
      (info.exists ? "" : " (will be created on save)");

    const notes = [...(serverState.issues || []), ...(serverState.warnings || [])];
    if (notes.length > 0) {
      issuesBanner.className = "banner show " + (serverState.issues.length > 0 ? "warn" : "warn");
      issuesBanner.innerHTML = "<strong>Current status:</strong> " + notes.map(escapeHtml).join(" &bull; ");
    } else {
      issuesBanner.className = "banner";
      issuesBanner.textContent = "";
    }
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatForInput(field, value) {
    if (value === undefined || value === null) return "";
    if (field.type === "json") {
      return typeof value === "string" ? value : JSON.stringify(value, null, 2);
    }
    if (field.type === "list") {
      return Array.isArray(value) ? value.join(", ") : String(value);
    }
    if (field.type === "multiline-list") {
      return Array.isArray(value) ? value.join("\\n") : String(value);
    }
    return String(value);
  }

  function isOverriddenForCurrentScope(key) {
    if (!serverState || !serverState.sources || !serverState.sources[key]) return null;
    const src = serverState.sources[key];
    if (src.source === "env") {
      return src;
    }
    if (activeScope === "personal" && src.source === "project-json") {
      return src;
    }
    return null;
  }

  function normalizeBaseUrl(url) {
    const input = String(url || "").trim();
    try {
      const parsed = new URL(input);
      return parsed.origin + parsed.pathname.replace(/\\/+$/, "");
    } catch {
      return input.replace(/\\/+$/, "");
    }
  }

  function getDraftProviderUrl() {
    return normalizeBaseUrl(
      draft.baseUrl !== undefined ? draft.baseUrl : getInheritedFallback("baseUrl"),
    );
  }

  function getDraftCatalogProvider() {
    const baseUrl = getDraftProviderUrl();
    return baseUrl ? (providerCatalog?.providers || []).find((p) => normalizeBaseUrl(p.baseUrl) === baseUrl) : undefined;
  }

  function getModelDiscoveryKey() {
    return JSON.stringify([activeScope, getDraftProviderUrl(), draft.apiStyle ?? getInheritedFallback("apiStyle") ?? "chat"]);
  }

  function getLiveSetupModels() {
    return fetchedModelsKey === getModelDiscoveryKey() ? fetchedModels : [];
  }

  function detectProviderFromDraft() {
    selectedProviderId = getDraftCatalogProvider()?.id || "";
  }

  async function loadProviderCatalog(refresh = false) {
    if (providerCatalogRequest) return providerCatalogRequest;
    loadingCatalog = true;
    providerCatalogRequest = api("/api/providers" + (refresh ? "?refresh=1" : "")).then((result) => {
      providerCatalog = result;
      detectProviderFromDraft();
    }).catch((err) => {
      providerCatalog = { source: "fallback", error: err.message, providers: [] };
    }).finally(() => {
      loadingCatalog = false;
      providerCatalogRequest = null;
      if (activeTab === "simple" || activeTab === "advanced") renderSections();
    });
    if (activeTab === "simple") renderSections();
    return providerCatalogRequest;
  }

  function formatModelDetails(modelObj) {
    if (!modelObj) return "";
    const parts = [];
    if (modelObj.contextLength) {
      parts.push("Context: " + modelObj.contextLength.toLocaleString() + " tokens");
    }
    if (modelObj.maxOutputTokens) {
      parts.push("Listed output limit: " + modelObj.maxOutputTokens.toLocaleString() + " tokens");
    }
    if (Array.isArray(modelObj.supportedEfforts) && modelObj.supportedEfforts.length > 0) {
      parts.push("Efforts: " + modelObj.supportedEfforts.join(", "));
    } else if (typeof modelObj.reasoning === "boolean") {
      parts.push("Reasoning: " + (modelObj.reasoning ? "Supported" : "No"));
    }
    if (typeof modelObj.supportsImages === "boolean") {
      parts.push("Images: " + (modelObj.supportsImages ? "Yes" : "No"));
    }
    if (modelObj.supportsPdf === true) {
      parts.push("PDFs: Yes");
    }
    if (modelObj.supportsAudio === true) {
      parts.push("Audio: Yes");
    }
    if (typeof modelObj.toolCall === "boolean") {
      parts.push("Tools: " + (modelObj.toolCall ? "Yes" : "No"));
    }
    if (modelObj.enrichedFromModelsDev) {
      parts.push("Details via models.dev");
    }
    return parts.join(" • ");
  }

  function findModelDetails(modelId, candidateModels) {
    if (!modelId) return null;
    const lower = String(modelId).toLowerCase();
    const match = (candidateModels || []).find((m) => m.id.toLowerCase() === lower);
    if (match) return match;
    const matchingProvider = getDraftCatalogProvider();
    if (matchingProvider) {
      const bare = lower.slice(lower.lastIndexOf("/") + 1);
      const models = matchingProvider.models || [];
      const preferred = models.find((m) => m.id.toLowerCase() === lower)
        ?? models.find((m) => m.id.toLowerCase() === bare)
        ?? models.find((m) => m.id.slice(m.id.lastIndexOf("/") + 1).toLowerCase() === bare);
      return preferred ? { ...preferred, enrichedFromModelsDev: true } : null;
    }
    if (providerCatalog && providerCatalog.providers) {
      for (const p of providerCatalog.providers) {
        for (const m of p.models || []) {
          if (m.id.toLowerCase() === lower) return { ...m, enrichedFromModelsDev: true };
        }
      }
    }
    return null;
  }

  function renderSimpleSetup() {
    const card = document.createElement("section");
    card.className = "card";

    const header = document.createElement("div");
    header.className = "card-header";
    const titleWrap = document.createElement("div");
    titleWrap.innerHTML =
      "<h2>Simple Setup</h2>" +
      "<p>Pick a provider from the live models.dev catalog, enter your key, choose a model, and save.</p>";
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "btn";
    refreshBtn.textContent = loadingCatalog ? "Loading..." : "Refresh catalog";
    refreshBtn.disabled = loadingCatalog;
    refreshBtn.addEventListener("click", () => loadProviderCatalog(true));
    header.appendChild(titleWrap);
    header.appendChild(refreshBtn);
    card.appendChild(header);

    const setupNote = document.createElement("div");
    setupNote.className = "setup-note";
    setupNote.textContent =
      "Note: Saving from Simple Setup replaces your current provider and model settings in " +
      (activeScope === "personal" ? "Personal" : "Project") +
      " settings (Harness and Protocol settings are kept).";
    card.appendChild(setupNote);

    const providers = (providerCatalog && providerCatalog.providers) || [];
    const selectedProvider = getDraftCatalogProvider() || null;

    if (providerCatalog) {
      const infoLine = document.createElement("div");
      infoLine.className = "field-help";
      infoLine.style.marginBottom = "14px";
      if (providerCatalog.source === "models.dev") {
        infoLine.textContent = "Loaded " + providers.length + " OpenAI-compatible providers from models.dev.";
      } else if (providerCatalog.error) {
        infoLine.textContent = providerCatalog.error;
      }
      card.appendChild(infoLine);
    }

    const list = document.createElement("div");
    list.className = "field-list";

    // 1. Provider picker
    const provField = document.createElement("div");
    provField.className = "field";
    const provTop = document.createElement("div");
    provTop.className = "field-top";
    const provLabel = document.createElement("label");
    provLabel.setAttribute("for", "simple-provider-select");
    provLabel.textContent = "1. Provider";
    provTop.appendChild(provLabel);
    provField.appendChild(provTop);

    const provFilterInput = document.createElement("input");
    provFilterInput.type = "search";
    provFilterInput.placeholder = "Filter providers (e.g. OpenAI, OpenRouter, DeepSeek, Groq, Ollama)...";
    provFilterInput.value = providerFilter;
    provFilterInput.style.marginBottom = "4px";
    provFilterInput.addEventListener("input", () => {
      providerFilter = provFilterInput.value;
      const sel = document.getElementById("simple-provider-select");
      if (sel) populateProviderOptions(sel, providers);
    });
    provField.appendChild(provFilterInput);

    const provSelect = document.createElement("select");
    provSelect.id = "simple-provider-select";
    populateProviderOptions(provSelect, providers);
    provSelect.addEventListener("change", () => {
      selectedProviderId = provSelect.value;
      const chosen = providers.find((p) => p.id === selectedProviderId);
      if (chosen) {
        draft.baseUrl = chosen.baseUrl;
        draft.apiStyle = chosen.apiStyle || "chat";
        fetchedModels = [];
        lastTestStatus = null;
        if (chosen.models && chosen.models.length > 0) {
          const hasCurrent = chosen.models.some((m) => m.id === draft.model);
          if (!hasCurrent) draft.model = chosen.models[0].id;
        }
        setDirty(true);
      }
      renderSections();
    });
    provField.appendChild(provSelect);

    const provHelp = document.createElement("div");
    provHelp.className = "field-help";
    if (selectedProvider) {
      provHelp.innerHTML =
        "Address: " + escapeHtml(selectedProvider.baseUrl) +
        (selectedProvider.doc
          ? ' &bull; <a href="' + escapeHtml(selectedProvider.doc) + '" target="_blank" rel="noopener noreferrer" style="color:var(--accent)">Provider docs</a>'
          : "");
    } else if (loadingCatalog) {
      provHelp.textContent = "Loading provider list from models.dev...";
    } else {
      provHelp.textContent = "Choose a provider to automatically fill in its address and available models.";
    }
    provField.appendChild(provHelp);
    list.appendChild(provField);

    // 2. API Key
    const keyField = document.createElement("div");
    keyField.className = "field";
    const keyLabel = document.createElement("label");
    keyLabel.setAttribute("for", "simple-api-key");
    keyLabel.textContent = "2. API Key";
    keyField.appendChild(keyLabel);

    const keyRow = document.createElement("div");
    keyRow.className = "input-row";
    const keyInput = document.createElement("input");
    keyInput.type = "password";
    keyInput.id = "simple-api-key";
    keyInput.autocomplete = "off";
    const inheritedKey = getInheritedFallback("apiKey");
    keyInput.placeholder =
      selectedProvider && selectedProvider.local
        ? "Optional for local providers"
        : inheritedKey
          ? "(set in another layer)"
          : selectedProvider && selectedProvider.envHint
            ? "Paste your " + selectedProvider.envHint
            : "sk-...";
    keyInput.value = draft.apiKey !== undefined ? String(draft.apiKey) : "";
    keyInput.addEventListener("input", () => {
      if (keyInput.value === "") delete draft.apiKey;
      else draft.apiKey = keyInput.value;
      setDirty(true);
    });
    const showKeyBtn = document.createElement("button");
    showKeyBtn.type = "button";
    showKeyBtn.className = "btn";
    showKeyBtn.textContent = "Show";
    showKeyBtn.addEventListener("click", () => {
      const showing = keyInput.type === "text";
      keyInput.type = showing ? "password" : "text";
      showKeyBtn.textContent = showing ? "Show" : "Hide";
    });
    keyRow.appendChild(keyInput);
    keyRow.appendChild(showKeyBtn);
    keyField.appendChild(keyRow);

    const keyHelp = document.createElement("div");
    keyHelp.className = "field-help";
    keyHelp.textContent =
      selectedProvider && selectedProvider.local
        ? "Local servers like Ollama and LM Studio usually do not require an API key."
        : "Saved locally to your chosen settings file.";
    keyField.appendChild(keyHelp);
    list.appendChild(keyField);

    // 3. Model picker
    const modelField = document.createElement("div");
    modelField.className = "field";
    const modelTop = document.createElement("div");
    modelTop.className = "field-top";
    const modelLabel = document.createElement("label");
    modelLabel.setAttribute("for", "simple-model-select");
    modelLabel.textContent = "3. Model";
    const getModelsBtn = document.createElement("button");
    getModelsBtn.type = "button";
    getModelsBtn.className = "btn";
    getModelsBtn.dataset.getModels = "1";
    getModelsBtn.textContent = "Get models";
    getModelsBtn.addEventListener("click", runGetModels);
    modelTop.appendChild(modelLabel);
    modelTop.appendChild(getModelsBtn);
    modelField.appendChild(modelTop);

    const liveModels = getLiveSetupModels();
    const candidateModels =
      liveModels.length > 0
        ? liveModels
        : selectedProvider && selectedProvider.models
          ? selectedProvider.models
          : [];

    const modelStack = document.createElement("div");
    modelStack.style.display = "flex";
    modelStack.style.flexDirection = "column";
    modelStack.style.gap = "6px";

    const currentModelVal =
      draft.model !== undefined
        ? String(draft.model)
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model"))
          : "";

    const modelDetailsEl = document.createElement("div");
    modelDetailsEl.className = "field-help";
    modelDetailsEl.style.color = "var(--text)";
    const updateSimpleModelDetails = (id) => {
      const info = formatModelDetails(findModelDetails(id, candidateModels));
      modelDetailsEl.textContent = info;
      modelDetailsEl.style.display = info ? "block" : "none";
    };

    const modelCustomInput = document.createElement("input");
    modelCustomInput.type = "text";
    modelCustomInput.placeholder = "Enter a model ID";
    modelCustomInput.value = draft.model !== undefined ? String(draft.model) : "";
    modelCustomInput.addEventListener("input", () => {
      if (modelCustomInput.value.trim() === "") delete draft.model;
      else draft.model = modelCustomInput.value;
      updateSimpleModelDetails(modelCustomInput.value.trim());
      setDirty(true);
    });

    if (candidateModels.length > 0) {
      const CUSTOM = "__custom__";
      const modelSelect = document.createElement("select");
      modelSelect.id = "simple-model-select";
      const blankOpt = document.createElement("option");
      blankOpt.value = "";
      blankOpt.textContent = "Select a model...";
      modelSelect.appendChild(blankOpt);

      const knownIds = new Set();
      for (const m of candidateModels) {
        knownIds.add(m.id);
        const opt = document.createElement("option");
        opt.value = m.id;
        const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
        opt.textContent = m.contextLength
          ? labelBase + " — " + m.contextLength.toLocaleString() + " ctx"
          : labelBase;
        modelSelect.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM;
      customOpt.textContent = "Custom model ID...";
      modelSelect.appendChild(customOpt);

      if (currentModelVal && knownIds.has(currentModelVal)) {
        modelSelect.value = currentModelVal;
        modelCustomInput.style.display = "none";
      } else if (currentModelVal) {
        modelSelect.value = CUSTOM;
        modelCustomInput.style.display = "block";
      } else {
        modelSelect.value = "";
        modelCustomInput.style.display = "none";
      }

      modelSelect.addEventListener("change", () => {
        if (modelSelect.value === "") {
          delete draft.model;
          modelCustomInput.value = "";
          modelCustomInput.style.display = "none";
          updateSimpleModelDetails("");
          setDirty(true);
        } else if (modelSelect.value === CUSTOM) {
          modelCustomInput.style.display = "block";
          modelCustomInput.focus();
          updateSimpleModelDetails(modelCustomInput.value.trim());
        } else {
          draft.model = modelSelect.value;
          modelCustomInput.value = modelSelect.value;
          modelCustomInput.style.display = "none";
          updateSimpleModelDetails(modelSelect.value);
          setDirty(true);
        }
      });
      modelStack.appendChild(modelSelect);
    } else {
      modelCustomInput.id = "simple-model-select";
    }
    modelStack.appendChild(modelCustomInput);
    modelField.appendChild(modelStack);

    updateSimpleModelDetails(currentModelVal);
    modelField.appendChild(modelDetailsEl);

    const modelHelp = document.createElement("div");
    modelHelp.className = "field-help";
    modelHelp.textContent =
      liveModels.length > 0
        ? "Showing live models from your provider with details filled in from models.dev."
        : candidateModels.length > 0
          ? "Showing models from models.dev for this provider. Click Get models to fetch live models from your provider."
          : "Type a model ID or click Get models to load available models from your provider.";
    modelField.appendChild(modelHelp);
    list.appendChild(modelField);

    // 4. Reasoning effort
    const effField = document.createElement("div");
    effField.className = "field";
    const effLabel = document.createElement("label");
    effLabel.setAttribute("for", "simple-effort-select");
    effLabel.textContent = "4. Reasoning Effort (optional)";
    effField.appendChild(effLabel);

    const effSelect = document.createElement("select");
    effSelect.id = "simple-effort-select";
    for (const [val, text] of [
      ["", "Provider default"],
      ["off", "Off"],
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      effSelect.appendChild(opt);
    }
    const effFallback = getInheritedFallback("reasoningEffort");
    effSelect.value =
      draft.reasoningEffort !== undefined
        ? String(draft.reasoningEffort)
        : effFallback !== undefined
          ? String(effFallback)
          : "";
    effSelect.addEventListener("change", () => {
      if (effSelect.value === "") delete draft.reasoningEffort;
      else draft.reasoningEffort = effSelect.value;
      setDirty(true);
    });
    effField.appendChild(effSelect);
    list.appendChild(effField);

    card.appendChild(list);

    // Test + Save bar
    const testBox = document.createElement("div");
    testBox.className = "test-box";
    const statusClass = lastTestStatus ? "test-status " + lastTestStatus.kind : "test-status";
    const statusText = lastTestStatus
      ? lastTestStatus.text
      : "Click Test to verify the selected model responds, then save with only this model or all provider models.";
    testBox.innerHTML =
      '<div class="test-row">' +
        '<span class="' + statusClass + '" id="testStatus">' + escapeHtml(statusText) + '</span>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
          '<button type="button" class="btn" id="testModelBtn">Test</button>' +
          '<button type="button" class="btn primary" id="saveOnlyModelBtn">Save (only selected model)</button>' +
          '<button type="button" class="btn primary" id="saveAllModelsBtn">Save (all models)</button>' +
        '</div>' +
      '</div>';
    card.appendChild(testBox);
    testBox.querySelector("#testModelBtn").addEventListener("click", runModelTest);
    testBox.querySelector("#saveOnlyModelBtn").addEventListener("click", () => saveConfigWithMode("selected"));
    testBox.querySelector("#saveAllModelsBtn").addEventListener("click", () => saveConfigWithMode("all"));

    return card;
  }

  function populateProviderOptions(select, providers) {
    const q = providerFilter.trim().toLowerCase();
    select.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = providers.length > 0 ? "Choose a provider..." : "Loading providers...";
    select.appendChild(placeholder);

    const filtered = providers.filter((p) => {
      if (!q) return true;
      return (p.name + " " + p.id + " " + p.baseUrl).toLowerCase().includes(q);
    });

    const popular = filtered.filter((p) => p.popular);
    const others = filtered.filter((p) => !p.popular);

    const addGroup = (label, items) => {
      if (items.length === 0) return;
      const group = document.createElement("optgroup");
      group.label = label;
      for (const p of items) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.models && p.models.length > 0
          ? p.name + " (" + p.models.length + " models)"
          : p.name;
        group.appendChild(opt);
      }
      select.appendChild(group);
    };

    addGroup("Popular", popular);
    addGroup("All Compatible Providers", others);
    select.value = filtered.some((p) => p.id === selectedProviderId) ? selectedProviderId : "";
  }
`;
