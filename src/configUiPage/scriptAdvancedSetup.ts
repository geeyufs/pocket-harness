// Browser script part 3/6: models.dev override lookup and Advanced Setup view.
// Depends on shared state & helpers from scriptSchema.ts and scriptSimpleSetup.ts.
export const CONFIG_UI_SCRIPT_ADVANCED_SETUP = `  function findAllModelsDevEntries() {
    if (!providerCatalog || !providerCatalog.providers) return [];
    const seen = new Set();
    const out = [];
    for (const p of providerCatalog.providers) {
      for (const m of p.models || []) {
        const key = p.id + "::" + m.id;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, providerName: p.name, model: m });
      }
    }
    return out;
  }

  function findModelsDevByOverrideKey(overrideKey) {
    if (!overrideKey || !providerCatalog || !providerCatalog.providers) return null;
    const sep = overrideKey.indexOf("::");
    if (sep < 0) return null;
    const pId = overrideKey.slice(0, sep);
    const mId = overrideKey.slice(sep + 2);
    const p = providerCatalog.providers.find((x) => x.id === pId);
    if (!p || !p.models) return null;
    const m = p.models.find((x) => x.id === mId);
    return m ? { ...m, enrichedFromModelsDev: true } : null;
  }

  function resolveAdvancedModelDetails(modelId) {
    if (!modelId) return null;
    if (advUseModelsDev && advModelsDevOverrideId) {
      const overridden = findModelsDevByOverrideKey(advModelsDevOverrideId);
      if (overridden) return { ...overridden, id: modelId };
    }
    const liveMatch = (fetchedModels || []).find((m) => m.id === modelId);
    if (liveMatch) {
      if (!advUseModelsDev && liveMatch.enrichedFromModelsDev) {
        return { id: liveMatch.id, name: liveMatch.id };
      }
      return liveMatch;
    }
    if (!advUseModelsDev) return null;
    return findModelDetails(modelId, []);
  }

  function populateModelsDevOverrideOptions(select) {
    const entries = findAllModelsDevEntries();
    const q = advModelsDevFilter.trim().toLowerCase();
    select.innerHTML = "";
    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    autoOpt.textContent = "Auto-match by model ID";
    select.appendChild(autoOpt);

    let shown = 0;
    for (const entry of entries) {
      const m = entry.model;
      const hay = (entry.providerName + " " + m.id + " " + (m.name || "")).toLowerCase();
      if (q && !hay.includes(q)) continue;
      const opt = document.createElement("option");
      opt.value = entry.key;
      const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
      opt.textContent =
        entry.providerName +
        " — " +
        labelBase +
        (m.contextLength ? " (" + m.contextLength.toLocaleString() + " ctx)" : "");
      select.appendChild(opt);
      shown += 1;
      if (shown >= 250) break;
    }
    select.value = advModelsDevOverrideId;
  }

  function renderAdvancedSetup() {
    const card = document.createElement("section");
    card.className = "card";

    const header = document.createElement("div");
    header.className = "card-header";
    header.innerHTML =
      "<div><h2>Advanced Setup</h2>" +
      "<p>Configure any custom OpenAI-compatible provider, auth headers, and custom model—optionally pulling model details from models.dev.</p></div>";
    card.appendChild(header);

    const setupNote = document.createElement("div");
    setupNote.className = "setup-note";
    setupNote.textContent =
      "Note: Saving from Advanced Setup replaces your current provider and model settings in " +
      (activeScope === "personal" ? "Personal" : "Project") +
      " settings (Harness and Protocol settings are kept).";
    card.appendChild(setupNote);

    const list = document.createElement("div");
    list.className = "field-list";

    // 1. Provider URL
    list.appendChild(
      renderField({
        key: "baseUrl",
        label: "1. Provider URL",
        type: "text",
        required: true,
        placeholder: "https://api.example.com/v1",
        help: "Base web address of your custom OpenAI-compatible provider.",
      }),
    );

    // 2. API Key
    list.appendChild(
      renderField({
        key: "apiKey",
        label: "2. API Key",
        type: "password",
        placeholder: "sk-...",
        help: "Access key for your provider. Leave blank for local servers that do not require one.",
      }),
    );

    // 3. API Style
    list.appendChild(
      renderField({
        key: "apiStyle",
        label: "3. API Style",
        type: "select",
        defaultVal: "chat",
        options: [
          ["chat", "Chat Completions (default)"],
          ["responses", "Responses API"],
        ],
        help: "Choose Chat Completions for most providers, or Responses API if supported.",
      }),
    );

    // Custom Auth & Headers collapsible panel
    const authDetails = document.createElement("details");
    authDetails.className = "sub-panel";
    const hasCustomAuth = ADVANCED_AUTH_FIELDS.some((f) => draft[f.key] !== undefined);
    if (hasCustomAuth) authDetails.open = true;
    const authSummary = document.createElement("summary");
    authSummary.textContent = "Custom Auth & Headers (optional)";
    authDetails.appendChild(authSummary);
    const authList = document.createElement("div");
    authList.className = "field-list";
    for (const field of ADVANCED_AUTH_FIELDS) {
      authList.appendChild(renderField(field));
    }
    authDetails.appendChild(authList);
    list.appendChild(authDetails);

    // 4. Model + Get models + custom model + models.dev toggle
    const modelField = document.createElement("div");
    modelField.className = "field";
    const modelTop = document.createElement("div");
    modelTop.className = "field-top";
    const modelLabel = document.createElement("label");
    modelLabel.setAttribute("for", "adv-model-input");
    modelLabel.textContent = "4. Model";
    const getModelsBtn = document.createElement("button");
    getModelsBtn.type = "button";
    getModelsBtn.className = "btn";
    getModelsBtn.dataset.getModels = "1";
    getModelsBtn.textContent = "Get models";
    getModelsBtn.addEventListener("click", runGetModels);
    modelTop.appendChild(modelLabel);
    modelTop.appendChild(getModelsBtn);
    modelField.appendChild(modelTop);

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
    const updateAdvModelDetails = (id) => {
      const info = formatModelDetails(resolveAdvancedModelDetails(id));
      modelDetailsEl.textContent = info;
      modelDetailsEl.style.display = info ? "block" : "none";
    };

    const customInput = document.createElement("input");
    customInput.type = "text";
    customInput.id = "adv-model-input";
    customInput.placeholder = "Enter any custom model ID (e.g. my-provider/deepseek-v4)";
    customInput.value = draft.model !== undefined ? String(draft.model) : "";
    customInput.addEventListener("input", () => {
      if (customInput.value.trim() === "") delete draft.model;
      else draft.model = customInput.value;
      updateAdvModelDetails(customInput.value.trim());
      setDirty(true);
    });

    const advModelChoices = [];
    const seenAdvIds = new Set();
    for (const m of fetchedModels) {
      if (!seenAdvIds.has(m.id)) {
        seenAdvIds.add(m.id);
        advModelChoices.push(m);
      }
    }
    if (draft.modelCatalog && typeof draft.modelCatalog === "object") {
      for (const [id, meta] of Object.entries(draft.modelCatalog)) {
        if (!seenAdvIds.has(id)) {
          seenAdvIds.add(id);
          advModelChoices.push({ id, ...(meta || {}) });
        }
      }
    }

    if (advModelChoices.length > 0) {
      const CUSTOM = "__custom__";
      const modelSelect = document.createElement("select");
      modelSelect.setAttribute("aria-label", "Loaded or saved models");
      const blankOpt = document.createElement("option");
      blankOpt.value = "";
      blankOpt.textContent = "Select a model...";
      modelSelect.appendChild(blankOpt);

      const knownIds = new Set();
      for (const m of advModelChoices) {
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
        customInput.style.display = "none";
      } else {
        modelSelect.value = currentModelVal ? CUSTOM : "";
        customInput.style.display = "block";
      }

      modelSelect.addEventListener("change", () => {
        if (modelSelect.value === "") {
          delete draft.model;
          customInput.value = "";
          customInput.style.display = "block";
          updateAdvModelDetails("");
          setDirty(true);
        } else if (modelSelect.value === CUSTOM) {
          customInput.style.display = "block";
          customInput.focus();
          updateAdvModelDetails(customInput.value.trim());
        } else {
          draft.model = modelSelect.value;
          customInput.value = modelSelect.value;
          customInput.style.display = "none";
          updateAdvModelDetails(modelSelect.value);
          setDirty(true);
        }
      });
      modelStack.appendChild(modelSelect);
    }
    modelStack.appendChild(customInput);
    modelField.appendChild(modelStack);

    // models.dev info toggle + optional model override picker
    const devBox = document.createElement("div");
    devBox.className = "test-box";
    devBox.style.marginTop = "6px";

    const devToggleRow = document.createElement("div");
    devToggleRow.className = "toggle-row";
    const devCheck = document.createElement("input");
    devCheck.type = "checkbox";
    devCheck.id = "adv-use-models-dev";
    devCheck.checked = advUseModelsDev;
    devCheck.addEventListener("change", () => {
      advUseModelsDev = devCheck.checked;
      renderSections();
    });
    const devLabel = document.createElement("label");
    devLabel.setAttribute("for", "adv-use-models-dev");
    devLabel.style.fontWeight = "600";
    devLabel.style.fontSize = "13px";
    devLabel.style.cursor = "pointer";
    devLabel.textContent = "Use model info from models.dev";
    devToggleRow.appendChild(devCheck);
    devToggleRow.appendChild(devLabel);
    devBox.appendChild(devToggleRow);

    if (advUseModelsDev) {
      const devHint = document.createElement("div");
      devHint.className = "field-help";
      devHint.textContent =
        "Automatically grabs context window, output limit, efforts, images, tools, and pricing from models.dev. If your custom model uses a different name, pick the matching models.dev model below:";
      devBox.appendChild(devHint);

      const devFilterInput = document.createElement("input");
      devFilterInput.type = "search";
      devFilterInput.placeholder = "Filter models.dev models to match (e.g. deepseek, gpt-5, qwen)...";
      devFilterInput.value = advModelsDevFilter;
      devFilterInput.addEventListener("input", () => {
        advModelsDevFilter = devFilterInput.value;
        const sel = document.getElementById("adv-models-dev-override");
        if (sel) populateModelsDevOverrideOptions(sel);
      });
      devBox.appendChild(devFilterInput);

      const devSelect = document.createElement("select");
      devSelect.id = "adv-models-dev-override";
      populateModelsDevOverrideOptions(devSelect);
      devSelect.addEventListener("change", () => {
        advModelsDevOverrideId = devSelect.value;
        updateAdvModelDetails(
          draft.model !== undefined ? String(draft.model).trim() : currentModelVal,
        );
      });
      devBox.appendChild(devSelect);
    }

    updateAdvModelDetails(currentModelVal);
    devBox.appendChild(modelDetailsEl);
    modelField.appendChild(devBox);
    list.appendChild(modelField);

    // 5. Reasoning effort
    list.appendChild(
      renderField({
        key: "reasoningEffort",
        label: "5. Reasoning Effort (optional)",
        type: "select",
        defaultVal: "",
        options: [
          ["", "Provider default"],
          ["off", "Off"],
          ["low", "Low"],
          ["medium", "Medium"],
          ["high", "High"],
          ["xhigh", "Extra High"],
          ["max", "Max"],
        ],
        help: "Default thinking effort for reasoning-capable models.",
      }),
    );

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
`;
