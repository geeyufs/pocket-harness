// Browser script part 4/6: Model Settings tab, section rendering, fallback resolution, and model suggestions.
// Depends on shared state & helpers from scriptSchema.ts, scriptSimpleSetup.ts, and scriptAdvancedSetup.ts.
export const CONFIG_UI_SCRIPT_MODEL_SETTINGS = `  function renderModelSettings() {
    const frag = document.createDocumentFragment();

    // Global Settings card on top
    const globalCard = document.createElement("section");
    globalCard.className = "card";
    const globalHeader = document.createElement("div");
    globalHeader.className = "card-header";
    globalHeader.innerHTML =
      "<div><h2>Global Settings</h2>" +
      "<p>Global model behavior settings applied across all models.</p></div>";
    globalCard.appendChild(globalHeader);
    const globalList = document.createElement("div");
    globalList.className = "field-list";
    for (const field of MODEL_GLOBAL_SETTINGS_FIELDS) {
      globalList.appendChild(renderField(field));
    }
    globalCard.appendChild(globalList);
    frag.appendChild(globalCard);

    const card = document.createElement("section");
    card.className = "card";

    const header = document.createElement("div");
    header.className = "card-header";
    header.innerHTML =
      "<div><h2>Model Settings</h2>" +
      "<p>Edit limits, reasoning efforts, and capabilities for individual models without changing the whole harness.</p></div>";
    card.appendChild(header);

    const savedMap = draft.modelCatalog && typeof draft.modelCatalog === "object" ? draft.modelCatalog : {};
    const activeModelId =
      draft.model !== undefined && String(draft.model).trim().length > 0
        ? String(draft.model).trim()
        : getInheritedFallback("model")
          ? String(getInheritedFallback("model")).trim()
          : "";

    const knownModelIds = [];
    const addUniqueId = (id) => {
      if (id && !knownModelIds.includes(id)) knownModelIds.push(id);
    };
    if (activeModelId) addUniqueId(activeModelId);
    for (const id of Object.keys(savedMap)) addUniqueId(id);
    if (Array.isArray(draft.availableModels)) {
      for (const id of draft.availableModels) addUniqueId(id);
    }

    if (!selectedModelSettingsId || !knownModelIds.includes(selectedModelSettingsId)) {
      selectedModelSettingsId = knownModelIds[0] || "";
    }

    const list = document.createElement("div");
    list.className = "field-list";

    // Model selector + Add model button
    const pickField = document.createElement("div");
    pickField.className = "field";
    const pickLabel = document.createElement("label");
    pickLabel.setAttribute("for", "model-settings-picker");
    pickLabel.textContent = "Select a model to configure";
    pickField.appendChild(pickLabel);

    const pickRow = document.createElement("div");
    pickRow.className = "input-row";
    const picker = document.createElement("select");
    picker.id = "model-settings-picker";
    if (knownModelIds.length === 0) {
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = "No models saved yet — add one or use Simple/Advanced Setup";
      picker.appendChild(emptyOpt);
    } else {
      for (const id of knownModelIds) {
        const opt = document.createElement("option");
        opt.value = id;
        const meta = savedMap[id];
        opt.textContent =
          (meta && meta.name && meta.name !== id ? meta.name + " (" + id + ")" : id) +
          (id === activeModelId ? " [active]" : "");
        picker.appendChild(opt);
      }
      picker.value = selectedModelSettingsId;
    }
    picker.addEventListener("change", () => {
      selectedModelSettingsId = picker.value;
      renderSections();
    });

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn";
    addBtn.style.whiteSpace = "nowrap";
    addBtn.textContent = "Add model";
    addBtn.addEventListener("click", () => {
      const entered = window.prompt("Enter a model ID to configure:");
      if (!entered || !entered.trim()) return;
      const newId = entered.trim();
      if (!draft.modelCatalog || typeof draft.modelCatalog !== "object") draft.modelCatalog = {};
      if (!draft.modelCatalog[newId]) {
        const fromDev = toSavedModelMeta(findModelDetails(newId, getLiveSetupModels()));
        draft.modelCatalog[newId] = fromDev || { name: newId };
      }
      selectedModelSettingsId = newId;
      setDirty(true);
      renderSections();
    });

    pickRow.appendChild(picker);
    pickRow.appendChild(addBtn);
    pickField.appendChild(pickRow);
    list.appendChild(pickField);

    if (selectedModelSettingsId) {
      const ensureMeta = () => {
        if (!draft.modelCatalog || typeof draft.modelCatalog !== "object") draft.modelCatalog = {};
        if (!draft.modelCatalog[selectedModelSettingsId]) draft.modelCatalog[selectedModelSettingsId] = {};
        return draft.modelCatalog[selectedModelSettingsId];
      };
      const meta = savedMap[selectedModelSettingsId] || {};

      // Action row: Fill from models.dev / Remove model overrides
      const toolRow = document.createElement("div");
      toolRow.style.display = "flex";
      toolRow.style.gap = "8px";
      toolRow.style.flexWrap = "wrap";

      const fillBtn = document.createElement("button");
      fillBtn.type = "button";
      fillBtn.className = "btn";
      fillBtn.textContent = "Fill details from models.dev";
      fillBtn.addEventListener("click", () => {
        const found = toSavedModelMeta(findModelDetails(selectedModelSettingsId, []));
        if (!found) {
          showBanner("warn", "No matching entry found on models.dev for " + selectedModelSettingsId + ".");
          return;
        }
        if (!draft.modelCatalog || typeof draft.modelCatalog !== "object") draft.modelCatalog = {};
        draft.modelCatalog[selectedModelSettingsId] = found;
        setDirty(true);
        renderSections();
        showBanner("ok", "Filled details for " + selectedModelSettingsId + " from models.dev. Click Save changes to persist.");
      });
      toolRow.appendChild(fillBtn);

      if (savedMap[selectedModelSettingsId]) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn ghost";
        removeBtn.textContent = "Remove saved info for this model";
        removeBtn.addEventListener("click", () => {
          if (draft.modelCatalog) delete draft.modelCatalog[selectedModelSettingsId];
          setDirty(true);
          renderSections();
        });
        toolRow.appendChild(removeBtn);
      }
      list.appendChild(toolRow);

      // Display Name
      const addTextRow = (idSuffix, labelText, keyName, placeholderText, isNum, helpText) => {
        const f = document.createElement("div");
        f.className = "field";
        const lbl = document.createElement("label");
        lbl.setAttribute("for", "ms-" + idSuffix);
        lbl.textContent = labelText;
        const inp = document.createElement("input");
        inp.type = isNum ? "number" : "text";
        inp.id = "ms-" + idSuffix;
        inp.placeholder = placeholderText;
        inp.value = meta[keyName] !== undefined ? String(meta[keyName]) : "";
        inp.addEventListener("input", () => {
          const target = ensureMeta();
          if (inp.value.trim() === "") {
            delete target[keyName];
          } else if (isNum) {
            const num = Number(inp.value);
            if (Number.isFinite(num) && num > 0) target[keyName] = Math.floor(num);
          } else {
            target[keyName] = inp.value.trim();
          }
          setDirty(true);
        });
        f.appendChild(lbl);
        f.appendChild(inp);
        if (helpText) {
          const help = document.createElement("div");
          help.className = "field-help";
          help.textContent = helpText;
          f.appendChild(help);
        }
        list.appendChild(f);
      };

      addTextRow("name", "Display Name", "name", selectedModelSettingsId, false);
      addTextRow("ctx", "Context Window (tokens)", "contextLength", "e.g. 200000", true);
      addTextRow("in", "Input Limit (tokens)", "inputLimit", "Optional", true);
      addTextRow("out", "Listed Output Limit (tokens)", "maxOutputTokens", "From the model catalog", true,
        "Catalog value for this model. Set Global Request Output Limit below to request a specific budget. The provider can apply a lower limit.");

      // Per-model Chat Token Limit Field
      const mtfField = document.createElement("div");
      mtfField.className = "field";
      const mtfHead = document.createElement("div");
      mtfHead.className = "field-head";
      const mtfLbl = document.createElement("label");
      mtfLbl.setAttribute("for", "ms-max-tokens-field");
      mtfLbl.textContent = "Chat Token Limit Field";
      const mtfHelp = document.createElement("div");
      mtfHelp.className = "field-help";
      mtfHelp.textContent = "Field name used for output token limits on Chat Completions requests for this model.";
      mtfHead.appendChild(mtfLbl);
      mtfHead.appendChild(mtfHelp);
      const mtfSelect = document.createElement("select");
      mtfSelect.id = "ms-max-tokens-field";
      for (const [val, text] of [
        ["", "Default (max_tokens)"],
        ["max_tokens", "max_tokens"],
        ["max_completion_tokens", "max_completion_tokens"],
      ]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        mtfSelect.appendChild(opt);
      }
      mtfSelect.value = meta.maxTokensField || "";
      mtfSelect.addEventListener("change", () => {
        const target = ensureMeta();
        if (mtfSelect.value === "") delete target.maxTokensField;
        else target.maxTokensField = mtfSelect.value;
        setDirty(true);
      });
      mtfField.appendChild(mtfHead);
      mtfField.appendChild(mtfSelect);
      list.appendChild(mtfField);

      // Supported Reasoning Efforts checkboxes
      const effField = document.createElement("div");
      effField.className = "field";
      const effLbl = document.createElement("label");
      effLbl.textContent = "Supported Reasoning Efforts";
      effField.appendChild(effLbl);
      const effWrap = document.createElement("div");
      effWrap.style.display = "flex";
      effWrap.style.flexWrap = "wrap";
      effWrap.style.gap = "12px";
      const currentEfforts = Array.isArray(meta.supportedEfforts) ? meta.supportedEfforts : [];
      for (const level of ["off", "low", "medium", "high", "xhigh", "max"]) {
        const item = document.createElement("label");
        item.className = "toggle-row";
        item.style.fontWeight = "500";
        item.style.cursor = "pointer";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = currentEfforts.includes(level);
        cb.addEventListener("change", () => {
          const target = ensureMeta();
          const set = new Set(Array.isArray(target.supportedEfforts) ? target.supportedEfforts : []);
          if (cb.checked) set.add(level);
          else set.delete(level);
          const ordered = ["off", "low", "medium", "high", "xhigh", "max"].filter((x) => set.has(x));
          if (ordered.length > 0) target.supportedEfforts = ordered;
          else delete target.supportedEfforts;
          setDirty(true);
        });
        item.appendChild(cb);
        item.appendChild(document.createTextNode(level));
        effWrap.appendChild(item);
      }
      effField.appendChild(effWrap);
      list.appendChild(effField);

      // Capabilities checkboxes
      const capsField = document.createElement("div");
      capsField.className = "field";
      const capsLbl = document.createElement("label");
      capsLbl.textContent = "Capabilities";
      capsField.appendChild(capsLbl);
      const capsWrap = document.createElement("div");
      capsWrap.style.display = "flex";
      capsWrap.style.flexWrap = "wrap";
      capsWrap.style.gap = "14px";
      for (const [k, text] of [
        ["reasoning", "Reasoning"],
        ["supportsImages", "Images"],
        ["supportsPdf", "PDFs"],
        ["supportsAudio", "Audio"],
        ["attachment", "Attachments"],
        ["toolCall", "Tool Calling"],
        ["structuredOutput", "Structured Output"],
        ["temperature", "Accepts Temperature"],
      ]) {
        const item = document.createElement("label");
        item.className = "toggle-row";
        item.style.fontWeight = "500";
        item.style.cursor = "pointer";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        const existingMods = Array.isArray(meta.inputModalities) ? meta.inputModalities : [];
        cb.checked =
          meta[k] === true ||
          (meta[k] === undefined &&
            ((k === "supportsImages" && existingMods.some((m) => m === "image" || m.startsWith("image/"))) ||
              (k === "supportsPdf" && existingMods.some((m) => m === "pdf" || m === "application/pdf" || m === "file")) ||
              (k === "supportsAudio" && existingMods.some((m) => m === "audio" || m.startsWith("audio/")))));
        cb.addEventListener("change", () => {
          const target = ensureMeta();
          target[k] = cb.checked;
          if (
            (k === "supportsImages" || k === "supportsPdf" || k === "supportsAudio") &&
            Array.isArray(target.inputModalities)
          ) {
            const mods = new Set(target.inputModalities);
            if (k === "supportsImages") {
              if (cb.checked) mods.add("image");
              else {
                for (const m of [...mods]) if (m === "image" || m.startsWith("image/")) mods.delete(m);
              }
            } else if (k === "supportsPdf") {
              if (cb.checked) mods.add("pdf");
              else {
                mods.delete("pdf");
                mods.delete("application/pdf");
                mods.delete("file");
              }
            } else if (k === "supportsAudio") {
              if (cb.checked) mods.add("audio");
              else {
                for (const m of [...mods]) if (m === "audio" || m.startsWith("audio/")) mods.delete(m);
              }
            }
            target.inputModalities = [...mods];
          }
          setDirty(true);
        });
        item.appendChild(cb);
        item.appendChild(document.createTextNode(text));
        capsWrap.appendChild(item);
      }
      capsField.appendChild(capsWrap);
      list.appendChild(capsField);
    }

    card.appendChild(list);
    frag.appendChild(card);

    const titlesCard = document.createElement("section");
    titlesCard.className = "card";
    const titlesHeader = document.createElement("div");
    titlesHeader.className = "card-header";
    const titlesHeading = document.createElement("h2");
    titlesHeading.textContent = SESSION_TITLE_SETTINGS.title;
    titlesHeader.appendChild(titlesHeading);
    titlesCard.appendChild(titlesHeader);
    const titlesList = document.createElement("div");
    titlesList.className = "field-list";
    const [automaticTitles, titleModel, titleEffort, modelRoles] = SESSION_TITLE_SETTINGS.fields;
    const titleModelRow = document.createElement("div");
    titleModelRow.className = "title-model-row";
    titleModelRow.append(renderField(titleModel), renderField(titleEffort));
    titlesList.append(renderField(automaticTitles), titleModelRow, renderField(modelRoles));
    titlesCard.appendChild(titlesList);
    frag.appendChild(titlesCard);

    // Collapsible Global Model Fallbacks
    const fallbackCard = document.createElement("details");
    fallbackCard.className = "card";
    const hasGlobalFallback = MODEL_GLOBAL_FALLBACK_FIELDS.some((f) => draft[f.key] !== undefined);
    if (hasGlobalFallback) fallbackCard.open = true;
    const fbSummary = document.createElement("summary");
    fbSummary.className = "card-summary";
    fbSummary.innerHTML =
      "<div><h2>Global Model Overrides</h2><p>Optional settings applied across models.</p></div>" +
      '<span class="chevron">&#9654;</span>';
    fallbackCard.appendChild(fbSummary);
    const fbList = document.createElement("div");
    fbList.className = "field-list";
    for (const field of MODEL_GLOBAL_FALLBACK_FIELDS) {
      fbList.appendChild(renderField(field));
    }
    fallbackCard.appendChild(fbList);
    frag.appendChild(fallbackCard);

    return frag;
  }

  function renderSections() {
    sectionsContainer.innerHTML = "";
    const q = searchQuery.trim().toLowerCase();
    const isSetupTab = !q && (activeTab === "simple" || activeTab === "advanced");
    saveBtn.style.display = isSetupTab ? "none" : "inline-block";

    if (!q && activeTab === "simple") {
      sectionsContainer.appendChild(renderSimpleSetup());
      updateRunningAgentsUi();
      return;
    }
    if (!q && activeTab === "advanced") {
      sectionsContainer.appendChild(renderAdvancedSetup());
      updateRunningAgentsUi();
      return;
    }
    if (!q && activeTab === "models") {
      sectionsContainer.appendChild(renderModelSettings());
      updateRunningAgentsUi();
      return;
    }

    const searchableSections = q
      ? [
          ...PROVIDER_SECTIONS,
          ...PROTOCOL_SECTIONS,
          ...SECTIONS,
          ...SECURITY_SECTIONS,
          SESSION_TITLE_SETTINGS,
          {
            id: "model-global-settings",
            title: "Model Settings (Global Settings)",
            description: "Global model behavior settings applied across all models.",
            defaultOpen: true,
            fields: MODEL_GLOBAL_SETTINGS_FIELDS,
          },
          {
            id: "model-fallbacks",
            title: "Model Settings (Global Overrides)",
            description: "Optional settings applied across models.",
            defaultOpen: true,
            fields: MODEL_GLOBAL_FALLBACK_FIELDS,
          },
        ]
      : activeTab === "provider"
        ? PROVIDER_SECTIONS
        : activeTab === "protocol"
          ? PROTOCOL_SECTIONS
          : activeTab === "security" ? SECURITY_SECTIONS : SECTIONS;

    for (const section of searchableSections) {
      const matchingFields = section.fields.filter((f) => {
        if (!q) return true;
        if (section === SESSION_TITLE_SETTINGS && section.title.toLowerCase().includes(q)) return true;
        const hay = (f.label + " " + (f.help || "") + " " + f.key).toLowerCase();
        return hay.includes(q);
      });
      if (matchingFields.length === 0) continue;

      const card = document.createElement("details");
      card.className = "card";
      if (q || section.defaultOpen) card.open = true;

      const summary = document.createElement("summary");
      summary.className = "card-summary";
      summary.innerHTML =
        "<div><h2>" + escapeHtml(section.title) + "</h2><p>" + escapeHtml(section.description) + "</p></div>" +
        '<span class="chevron">&#9654;</span>';
      card.appendChild(summary);

      const list = document.createElement("div");
      list.className = "field-list";

      for (const field of matchingFields) {
        list.appendChild(renderField(field));
      }
      card.appendChild(list);

      sectionsContainer.appendChild(card);
    }

    if (sectionsContainer.children.length === 0) {
      const empty = document.createElement("div");
      empty.className = "card";
      empty.textContent = "No settings match that filter.";
      sectionsContainer.appendChild(empty);
    }
    updateRunningAgentsUi();
  }

  function getInheritedFallback(key) {
    if (!serverState) return undefined;
    const src = serverState.sources && serverState.sources[key];
    if (src && src.source === "env") {
      return serverState.effective[key];
    }
    if (serverState.noConfig) {
      return undefined;
    }
    if (activeScope === "personal") {
      const proj = serverState.scopes.project.values || {};
      return proj[key] !== undefined ? proj[key] : undefined;
    }
    const pers = serverState.scopes.personal.values || {};
    return pers[key] !== undefined ? pers[key] : undefined;
  }

  function getTestDraft() {
    if (!serverState || !serverState.noConfig) return draft;
    const saved = getScopeValues();
    const filtered = {};
    for (const [key, value] of Object.entries(draft)) {
      if (Object.prototype.hasOwnProperty.call(saved, key) && JSON.stringify(value) === JSON.stringify(saved[key])) {
        continue;
      }
      filtered[key] = value;
    }
    return filtered;
  }

  function getKnownModelSuggestions() {
    const ids = new Set();
    if (draft.model) ids.add(String(draft.model));
    if (draft.modelCatalog && typeof draft.modelCatalog === "object") {
      for (const id of Object.keys(draft.modelCatalog)) ids.add(id);
    }
    for (const m of getLiveSetupModels()) ids.add(m.id);
    const selectedProvider = getDraftCatalogProvider();
    if (selectedProvider && Array.isArray(selectedProvider.models)) {
      for (const m of selectedProvider.models) ids.add(m.id);
    }
    return [...ids];
  }

  function parseLooseValue(text) {
    const t = text.trim();
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (/^-?\\d+(?:\\.\\d+)?$/.test(t)) return Number(t);
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        return JSON.parse(t);
      } catch {
        return text;
      }
    }
    return text;
  }

  function formatLooseValue(val) {
    if (val === undefined || val === null) return "";
    if (typeof val === "string") return val;
    return JSON.stringify(val);
  }
`;
