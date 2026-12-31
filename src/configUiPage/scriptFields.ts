// Browser script part 5/6: renderField() controls for all config field types.
// Depends on shared state & helpers from parts 1-4.
export const CONFIG_UI_SCRIPT_FIELDS = `  function renderField(field) {
    const wrap = document.createElement("div");
    wrap.className = "field";

    const top = document.createElement("div");
    top.className = "field-top";

    const label = document.createElement("label");
    label.setAttribute("for", "field-" + field.key);
    label.textContent = field.label;
    top.appendChild(label);

    const badges = document.createElement("div");
    badges.className = "field-badges";
    if (field.required) {
      const req = document.createElement("span");
      req.className = "badge required";
      req.textContent = "Required";
      badges.appendChild(req);
    }
    const override = isOverriddenForCurrentScope(field.key);
    if (override) {
      const ov = document.createElement("span");
      ov.className = "badge override";
      ov.textContent = "Overridden by " + override.label;
      badges.appendChild(ov);
    }
    if (draft[field.key] !== undefined) {
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "mini-link";
      resetBtn.textContent = "Reset";
      resetBtn.addEventListener("click", () => {
        delete draft[field.key];
        setDirty(true);
        renderSections();
      });
      badges.appendChild(resetBtn);
    }
    top.appendChild(badges);

    const head = document.createElement("div");
    head.className = "field-head";
    head.appendChild(top);
    if (field.help) {
      const help = document.createElement("div");
      help.className = "field-help";
      help.textContent = field.help;
      head.appendChild(help);
    }
    wrap.appendChild(head);

    const currentVal = draft[field.key];
    const effectiveFallback = currentVal === undefined ? getInheritedFallback(field.key) : undefined;

    if (field.type === "boolean") {
      wrap.classList.add("boolean-field");
      let parentDisabled = false;
      if (field.parentBooleanKey) {
        wrap.classList.add("field-suboption");
        const pDraft = draft[field.parentBooleanKey];
        const pFallback = pDraft === undefined ? getInheritedFallback(field.parentBooleanKey) : undefined;
        const parentChecked =
          typeof pDraft === "boolean"
            ? pDraft
            : typeof pFallback === "boolean"
              ? pFallback
              : Boolean(field.parentDefaultVal);
        parentDisabled = !parentChecked;
        if (parentDisabled) wrap.classList.add("disabled");
      }
      const sw = document.createElement("label");
      sw.className = "switch";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.id = "field-" + field.key;
      const checked =
        typeof currentVal === "boolean"
          ? currentVal
          : typeof effectiveFallback === "boolean"
            ? effectiveFallback
            : Boolean(field.defaultVal);
      input.checked = checked;
      input.disabled = parentDisabled;
      input.addEventListener("change", () => {
        draft[field.key] = input.checked;
        setDirty(true);
        if (field.rerenderOnChange) renderSections();
      });
      const slider = document.createElement("span");
      slider.className = "switch-slider";
      sw.appendChild(input);
      sw.appendChild(slider);
      wrap.appendChild(sw);
      return wrap;
    }

    if (field.type === "tribool") {
      const select = document.createElement("select");
      select.id = "field-" + field.key;
      for (const [val, text] of [["", "Automatic / Unset"], ["true", "Enabled (true)"], ["false", "Disabled (false)"]]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        select.appendChild(opt);
      }
      select.value =
        typeof currentVal === "boolean"
          ? String(currentVal)
          : typeof effectiveFallback === "boolean"
            ? String(effectiveFallback)
            : "";
      select.addEventListener("change", () => {
        if (select.value === "") delete draft[field.key];
        else draft[field.key] = select.value === "true";
        setDirty(true);
      });
      wrap.appendChild(select);
    } else if (field.type === "select") {
      const select = document.createElement("select");
      select.id = "field-" + field.key;
      for (const [val, text] of field.options) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        select.appendChild(opt);
      }
      select.value =
        currentVal !== undefined
          ? String(currentVal)
          : effectiveFallback !== undefined
            ? String(effectiveFallback)
            : (field.defaultVal ?? "");
      select.addEventListener("change", () => {
        if (select.value === "") delete draft[field.key];
        else draft[field.key] = field.valueType === "number" ? Number(select.value) : select.value;
        setDirty(true);
      });
      wrap.appendChild(select);
    } else if (field.type === "combo") {
      const UNSET = "__unset__";
      const CUSTOM = "__custom__";
      const stack = document.createElement("div");
      stack.style.display = "flex";
      stack.style.flexDirection = "column";
      stack.style.gap = "6px";

      const select = document.createElement("select");
      select.id = "field-" + field.key;
      const defaultOpt = document.createElement("option");
      defaultOpt.value = UNSET;
      defaultOpt.textContent = field.defaultLabel || "Default";
      select.appendChild(defaultOpt);

      const presetValues = new Set();
      for (const [val, text] of field.options) {
        presetValues.add(val);
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = text;
        select.appendChild(opt);
      }
      const customOpt = document.createElement("option");
      customOpt.value = CUSTOM;
      customOpt.textContent = "Custom...";
      select.appendChild(customOpt);

      const customInput = document.createElement("input");
      customInput.type = field.valueType === "number" ? "number" : "text";
      customInput.placeholder = field.placeholder || "";

      const effectiveOrCurrent = currentVal !== undefined ? currentVal : effectiveFallback;
      let isCustom = false;
      if (effectiveOrCurrent === undefined) {
        select.value = UNSET;
      } else {
        const strVal = String(effectiveOrCurrent);
        if (presetValues.has(strVal)) {
          select.value = strVal;
        } else {
          select.value = CUSTOM;
          customInput.value = strVal;
          isCustom = true;
        }
      }
      customInput.style.display = isCustom ? "block" : "none";

      select.addEventListener("change", () => {
        if (select.value === UNSET) {
          delete draft[field.key];
          customInput.style.display = "none";
          setDirty(true);
        } else if (select.value === CUSTOM) {
          customInput.style.display = "block";
          customInput.focus();
        } else {
          draft[field.key] = field.valueType === "number" ? Number(select.value) : select.value;
          customInput.style.display = "none";
          setDirty(true);
        }
      });

      customInput.addEventListener("input", () => {
        if (field.rawEmpty) {
          draft[field.key] = customInput.value;
        } else if (customInput.value.trim() === "") {
          delete draft[field.key];
        } else {
          draft[field.key] = field.valueType === "number" ? Number(customInput.value) : customInput.value;
        }
        setDirty(true);
      });

      stack.appendChild(select);
      stack.appendChild(customInput);
      wrap.appendChild(stack);
    } else if (field.type === "password") {
      const row = document.createElement("div");
      row.className = "input-row";
      const input = document.createElement("input");
      input.type = "password";
      input.id = "field-" + field.key;
      input.autocomplete = "off";
      input.placeholder = effectiveFallback ? "(set in another layer)" : (field.placeholder || "");
      input.value = formatForInput(field, currentVal);
      input.addEventListener("input", () => {
        if (input.value === "") delete draft[field.key];
        else draft[field.key] = input.value;
        setDirty(true);
      });
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "btn";
      toggleBtn.textContent = "Show";
      toggleBtn.addEventListener("click", () => {
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        toggleBtn.textContent = showing ? "Show" : "Hide";
      });
      row.appendChild(input);
      row.appendChild(toggleBtn);
      wrap.appendChild(row);
    } else if (field.type === "model") {
      const stack = document.createElement("div");
      stack.style.display = "flex";
      stack.style.flexDirection = "column";
      stack.style.gap = "6px";

      const detailsEl = document.createElement("div");
      detailsEl.className = "field-help";
      detailsEl.style.color = "var(--text)";
      const updateEssModelDetails = (id) => {
        const info = formatModelDetails(findModelDetails(id, getLiveSetupModels()));
        detailsEl.textContent = info;
        detailsEl.style.display = info ? "block" : "none";
      };

      const input = document.createElement("input");
      input.type = "text";
      input.id = "field-" + field.key;
      input.placeholder = effectiveFallback ? String(effectiveFallback) : (field.placeholder || "");
      input.value = formatForInput(field, currentVal);
      input.addEventListener("input", () => {
        if (input.value.trim() === "") delete draft[field.key];
        else draft[field.key] = input.value;
        updateEssModelDetails(input.value.trim());
        setDirty(true);
      });

      const getBtn = document.createElement("button");
      getBtn.type = "button";
      getBtn.className = "btn";
      getBtn.style.whiteSpace = "nowrap";
      getBtn.dataset.getModels = "1";
      getBtn.textContent = "Get models";
      getBtn.addEventListener("click", runGetModels);

      const shownModel = currentVal !== undefined ? String(currentVal) : effectiveFallback ? String(effectiveFallback) : "";

      const liveModels = getLiveSetupModels();
      if (liveModels.length > 0) {
        const row = document.createElement("div");
        row.className = "input-row";
        const CUSTOM = "__custom__";
        const select = document.createElement("select");
        select.setAttribute("aria-label", field.label);
        const blankOpt = document.createElement("option");
        blankOpt.value = "";
        blankOpt.textContent = "Select a model...";
        select.appendChild(blankOpt);

        const knownIds = new Set();
        for (const m of liveModels) {
          knownIds.add(m.id);
          const opt = document.createElement("option");
          opt.value = m.id;
          const labelBase = m.name && m.name !== m.id ? m.name + " (" + m.id + ")" : m.id;
          opt.textContent = m.contextLength
            ? labelBase + " — " + m.contextLength.toLocaleString() + " ctx"
            : labelBase;
          select.appendChild(opt);
        }
        const customOpt = document.createElement("option");
        customOpt.value = CUSTOM;
        customOpt.textContent = "Custom model ID...";
        select.appendChild(customOpt);

        if (shownModel && knownIds.has(shownModel)) {
          select.value = shownModel;
          input.style.display = "none";
        } else if (shownModel) {
          select.value = CUSTOM;
          input.style.display = "block";
        } else {
          select.value = "";
          input.style.display = "none";
        }

        select.addEventListener("change", () => {
          if (select.value === "") {
            delete draft[field.key];
            input.value = "";
            input.style.display = "none";
            updateEssModelDetails("");
            setDirty(true);
          } else if (select.value === CUSTOM) {
            input.style.display = "block";
            input.focus();
            updateEssModelDetails(input.value.trim());
          } else {
            draft[field.key] = select.value;
            input.value = select.value;
            input.style.display = "none";
            updateEssModelDetails(select.value);
            setDirty(true);
          }
        });
        row.appendChild(select);
        row.appendChild(getBtn);
        stack.appendChild(row);
        stack.appendChild(input);
      } else {
        const row = document.createElement("div");
        row.className = "input-row";
        row.appendChild(input);
        row.appendChild(getBtn);
        stack.appendChild(row);
      }

      updateEssModelDetails(shownModel);
      stack.appendChild(detailsEl);
      wrap.appendChild(stack);
    } else if (field.type === "model-list" || field.type === "tag-list") {
      const stack = document.createElement("div");
      stack.className = "kv-editor";

      const fallbackItems =
        effectiveFallback !== undefined
          ? Array.isArray(effectiveFallback)
            ? effectiveFallback.map((s) => String(s).trim()).filter((s) => s.length > 0)
            : typeof effectiveFallback === "string"
              ? effectiveFallback
                  .split(/[,\\r\\n]+/)
                  .map((s) => s.trim())
                  .filter((s) => s.length > 0)
              : []
          : Array.isArray(field.defaultItems)
            ? [...field.defaultItems]
            : [];

      let items =
        currentVal !== undefined
          ? Array.isArray(currentVal)
            ? currentVal.map((s) => String(s).trim()).filter((s) => s.length > 0)
            : typeof currentVal === "string" && currentVal.trim().length > 0
              ? currentVal
                  .split(/[,\\r\\n]+/)
                  .map((s) => s.trim())
                  .filter((s) => s.length > 0)
              : []
          : [...fallbackItems];

      const chipsHost = document.createElement("div");
      chipsHost.className = "chip-list";

      const commitItems = () => {
        draft[field.key] = [...items];
        setDirty(true);
      };

      const drawChips = () => {
        chipsHost.innerHTML = "";
        if (items.length === 0) {
          if (draft[field.key] !== undefined && field.emptyLabel) {
            chipsHost.style.display = "flex";
            const note = document.createElement("span");
            note.className = "kv-empty";
            note.textContent = field.emptyLabel;
            chipsHost.appendChild(note);
          } else {
            chipsHost.style.display = "none";
          }
          return;
        }
        chipsHost.style.display = "flex";
        items.forEach((item, idx) => {
          const chip = document.createElement("span");
          chip.className = "chip";
          chip.appendChild(document.createTextNode(item));
          const rm = document.createElement("button");
          rm.type = "button";
          rm.setAttribute("aria-label", "Remove " + item);
          rm.textContent = "×";
          rm.addEventListener("click", () => {
            items.splice(idx, 1);
            commitItems();
            drawChips();
          });
          chip.appendChild(rm);
          chipsHost.appendChild(chip);
        });
      };

      drawChips();
      stack.appendChild(chipsHost);

      if (field.type === "model-list") {
        const choices = [];
        const seen = new Set();
        const addChoice = (val, label) => {
          if (!val || seen.has(val)) return;
          seen.add(val);
          choices.push([val, label || val]);
        };
        const roles = draft.modelRoles ?? getInheritedFallback("modelRoles");
        if (roles && typeof roles === "object") {
          for (const role of Object.keys(roles)) {
            addChoice("@" + role, "@" + role + " (role)");
          }
        }
        for (const id of getKnownModelSuggestions()) {
          addChoice(id, id);
        }

        const row = document.createElement("div");
        row.className = "input-row";
        const picker = document.createElement("select");
        picker.id = "field-" + field.key;
        const promptOpt = document.createElement("option");
        promptOpt.value = "";
        promptOpt.textContent =
          choices.length > 0 ? "Add a model or @role..." : "Select or enter custom model...";
        picker.appendChild(promptOpt);
        for (const [val, lbl] of choices) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = lbl;
          picker.appendChild(opt);
        }
        const customOpt = document.createElement("option");
        customOpt.value = "__custom__";
        customOpt.textContent = "Custom model or @role...";
        picker.appendChild(customOpt);

        const customRow = document.createElement("div");
        customRow.className = "input-row";
        customRow.style.display = "none";
        const customInp = document.createElement("input");
        customInp.type = "text";
        customInp.placeholder = field.placeholder || "model-id or @role";
        const addCustomBtn = document.createElement("button");
        addCustomBtn.type = "button";
        addCustomBtn.className = "btn";
        addCustomBtn.style.whiteSpace = "nowrap";
        addCustomBtn.textContent = "Add";
        const addFromCustom = () => {
          const val = customInp.value.trim();
          if (!val) return;
          if (!items.includes(val)) {
            items.push(val);
            commitItems();
            drawChips();
          }
          customInp.value = "";
        };
        addCustomBtn.addEventListener("click", addFromCustom);
        customInp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            addFromCustom();
          }
        });
        customRow.appendChild(customInp);
        customRow.appendChild(addCustomBtn);

        picker.addEventListener("change", () => {
          if (picker.value === "__custom__") {
            customRow.style.display = "flex";
            customInp.focus();
            picker.value = "";
            return;
          }
          if (!picker.value) return;
          if (!items.includes(picker.value)) {
            items.push(picker.value);
            commitItems();
            drawChips();
          }
          picker.value = "";
        });

        row.appendChild(picker);
        stack.appendChild(row);
        stack.appendChild(customRow);
      } else {
        const row = document.createElement("div");
        row.className = "input-row";
        const inp = document.createElement("input");
        inp.type = "text";
        inp.id = "field-" + field.key;
        inp.placeholder = field.placeholder || "Enter value";
        if (Array.isArray(field.presets) && field.presets.length > 0) {
          const dlId = "presets-dl-" + field.key;
          const dl = document.createElement("datalist");
          dl.id = dlId;
          for (const p of field.presets) {
            const opt = document.createElement("option");
            opt.value = p;
            dl.appendChild(opt);
          }
          inp.setAttribute("list", dlId);
          stack.appendChild(dl);
        }
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "btn";
        addBtn.style.whiteSpace = "nowrap";
        addBtn.textContent = "+ " + (field.addLabel || "Add");
        const addVal = () => {
          const val = inp.value.trim();
          if (!val) return;
          if (!items.includes(val)) {
            items.push(val);
            commitItems();
            drawChips();
          }
          inp.value = "";
        };
        addBtn.addEventListener("click", addVal);
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            addVal();
          }
        });
        row.appendChild(inp);
        row.appendChild(addBtn);
        stack.appendChild(row);
      }

      wrap.appendChild(stack);
    } else if (field.type === "map-list" || field.type === "kv-map" || field.type === "json-kv") {
      const editor = document.createElement("div");
      editor.className = "kv-editor";

      let obj = {};
      if (currentVal && typeof currentVal === "object" && !Array.isArray(currentVal)) {
        obj = currentVal;
      } else if (typeof currentVal === "string" && currentVal.trim()) {
        try {
          const parsed = JSON.parse(currentVal);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed;
        } catch {
          rawJsonFields.add(field.key);
        }
      }

      if (field.type === "json-kv" && rawJsonFields.has(field.key)) {
        const ta = document.createElement("textarea");
        ta.id = "field-" + field.key;
        ta.placeholder = "{}";
        ta.value = formatForInput({ type: "json" }, currentVal);
        ta.addEventListener("input", () => {
          if (ta.value.trim() === "") delete draft[field.key];
          else draft[field.key] = ta.value;
          setDirty(true);
        });
        editor.appendChild(ta);
        const toggleRow = document.createElement("div");
        toggleRow.className = "kv-actions";
        const backBtn = document.createElement("button");
        backBtn.type = "button";
        backBtn.className = "mini-link";
        backBtn.textContent = "Switch to visual editor";
        backBtn.addEventListener("click", () => {
          rawJsonFields.delete(field.key);
          renderSections();
        });
        toggleRow.appendChild(backBtn);
        editor.appendChild(toggleRow);
        wrap.appendChild(editor);
      } else {
        const rows = Object.entries(obj).map(([k, v]) => ({
          k,
          v:
            field.type === "map-list"
              ? Array.isArray(v)
                ? v.join(", ")
                : String(v ?? "")
              : field.type === "json-kv"
                ? formatLooseValue(v)
                : String(v ?? ""),
        }));

        const datalistId = field.type === "map-list" ? "models-dl-" + field.key : "";
        if (datalistId) {
          const dl = document.createElement("datalist");
          dl.id = datalistId;
          for (const id of getKnownModelSuggestions()) {
            const opt = document.createElement("option");
            opt.value = id;
            dl.appendChild(opt);
          }
          editor.appendChild(dl);
        }

        const commitRows = () => {
          const next = {};
          for (const r of rows) {
            const k = r.k.trim();
            if (!k) continue;
            if (field.type === "map-list") {
              const parts = r.v
                .split(/[,\\r\\n]+/)
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
              if (parts.length > 0) next[k] = parts;
            } else if (field.type === "json-kv") {
              next[k] = parseLooseValue(r.v);
            } else {
              next[k] = r.v;
            }
          }
          draft[field.key] = next;
          setDirty(true);
        };

        const rowsHost = document.createElement("div");
        rowsHost.className = "kv-editor";

        const drawRows = () => {
          rowsHost.innerHTML = "";
          if (rows.length === 0) {
            rowsHost.style.display = "none";
            return;
          }
          rowsHost.style.display = "flex";
          rows.forEach((rowData, idx) => {
            const rowEl = document.createElement("div");
            rowEl.className = "kv-row";

            const keyInp = document.createElement("input");
            keyInp.type = "text";
            keyInp.placeholder = field.keyPlaceholder || "Key";
            keyInp.value = rowData.k;
            if (datalistId && field.key === "compactionModels") keyInp.setAttribute("list", datalistId);
            keyInp.addEventListener("input", () => {
              rowData.k = keyInp.value;
              commitRows();
            });

            const arrow = document.createElement("span");
            arrow.className = "kv-arrow";
            arrow.textContent = field.type === "map-list" ? "→" : ":";

            const valInp = document.createElement("input");
            valInp.type = "text";
            valInp.placeholder = field.valPlaceholder || "Value";
            valInp.value = rowData.v;
            if (datalistId) valInp.setAttribute("list", datalistId);
            valInp.addEventListener("input", () => {
              rowData.v = valInp.value;
              commitRows();
            });

            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "btn ghost";
            delBtn.textContent = "Remove";
            delBtn.addEventListener("click", () => {
              rows.splice(idx, 1);
              commitRows();
              drawRows();
            });

            rowEl.appendChild(keyInp);
            rowEl.appendChild(arrow);
            rowEl.appendChild(valInp);
            rowEl.appendChild(delBtn);
            rowsHost.appendChild(rowEl);
          });
        };

        drawRows();
        editor.appendChild(rowsHost);

        const actions = document.createElement("div");
        actions.className = "kv-actions";
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "btn";
        addBtn.textContent = "+ " + (field.addLabel || "Add entry");
        addBtn.addEventListener("click", () => {
          rows.push({ k: "", v: "" });
          drawRows();
          const inputs = rowsHost.querySelectorAll('input[type="text"]');
          if (inputs.length >= 2) inputs[inputs.length - 2].focus();
        });
        actions.appendChild(addBtn);

        if (field.type === "json-kv") {
          const rawBtn = document.createElement("button");
          rawBtn.type = "button";
          rawBtn.className = "mini-link";
          rawBtn.textContent = "Edit raw JSON";
          rawBtn.addEventListener("click", () => {
            rawJsonFields.add(field.key);
            renderSections();
          });
          actions.appendChild(rawBtn);
        }

        editor.appendChild(actions);
        wrap.appendChild(editor);
      }
    } else if (field.type === "web-search-providers") {
      const PROVIDER_DEFS = [
        { type: "duckduckgo", label: "DuckDuckGo (Free, no key)", needsKey: false, urlPlaceholder: "Optional custom URL override" },
        { type: "duckduckgo_lite", label: "DuckDuckGo Lite (Free, no key)", needsKey: false, urlPlaceholder: "Optional custom URL override" },
        { type: "tavily", label: "Tavily (Free monthly tier)", needsKey: true, keyPlaceholder: "tvly-...", urlPlaceholder: "Default: https://api.tavily.com/search" },
        { type: "exa", label: "Exa (Free monthly credits)", needsKey: true, keyPlaceholder: "Exa API key", urlPlaceholder: "Default: https://api.exa.ai/search" },
        { type: "brave", label: "Brave Search", needsKey: true, keyPlaceholder: "Brave subscription token", urlPlaceholder: "Default: https://api.search.brave.com/res/v1/web/search" },
        { type: "serper", label: "Serper (Google Search)", needsKey: true, keyPlaceholder: "Serper API key", urlPlaceholder: "Default: https://google.serper.dev/search" },
        { type: "serpapi", label: "SerpApi (Google Search)", needsKey: true, keyPlaceholder: "SerpApi key", urlPlaceholder: "Default: https://serpapi.com/search.json" },
        { type: "kagi", label: "Kagi Search", needsKey: true, keyPlaceholder: "Kagi API token", urlPlaceholder: "Default: https://kagi.com/api/v0/search" },
        { type: "gemini", label: "Gemini (Google Search)", needsKey: true, keyPlaceholder: "Google AI Studio API key", hasModel: true, modelPlaceholder: "Default: gemini-3.5-flash-lite", urlPlaceholder: "Optional endpoint override" },
        { type: "custom", label: "Custom URL / Self-hosted (e.g. SearXNG)", needsKey: false, optionalKey: true, needsUrl: true, keyPlaceholder: "Optional API key", urlPlaceholder: "https://example.com/search?q={query}" },
      ];
      const defByType = new Map(PROVIDER_DEFS.map((d) => [d.type, d]));
      const inheritedList = Array.isArray(effectiveFallback)
        ? effectiveFallback.filter((item) => item && typeof item === "object" && typeof item.type === "string")
        : [];
      // Seed editable rows ONLY from the active scope's own value so inherited Personal API keys are never copied into Project settings.
      const rawList = Array.isArray(currentVal) ? currentVal : [];
      const rows = rawList
        .filter((item) => item && typeof item === "object" && typeof item.type === "string")
        .map((item) => ({
          type: item.type,
          apiKey: typeof item.apiKey === "string" ? item.apiKey : "",
          url: typeof item.url === "string" ? item.url : "",
          model: typeof item.model === "string" ? item.model : "",
          apiKeyHeader: typeof item.apiKeyHeader === "string" ? item.apiKeyHeader : "",
          apiKeyPrefix: typeof item.apiKeyPrefix === "string" ? item.apiKeyPrefix : "",
          hasApiKeyPrefix: typeof item.apiKeyPrefix === "string",
        }));

      const commitProviders = () => {
        if (rows.length === 0) {
          draft[field.key] = [];
        } else {
          draft[field.key] = rows.map((r) => {
            const out = { type: r.type };
            if (r.apiKey.trim().length > 0) out.apiKey = r.apiKey.trim();
            if (r.url.trim().length > 0) out.url = r.url.trim();
            if (r.model.trim().length > 0) out.model = r.model.trim();
            if (r.apiKeyHeader.trim().length > 0) out.apiKeyHeader = r.apiKeyHeader.trim();
            if (r.hasApiKeyPrefix) out.apiKeyPrefix = r.apiKeyPrefix;
            return out;
          });
        }
        setDirty(true);
      };

      const editor = document.createElement("div");
      editor.className = "ws-editor";

      const listHost = document.createElement("div");
      listHost.className = "ws-list";

      const drawProviderRows = () => {
        listHost.innerHTML = "";
        if (rows.length === 0) {
          const empty = document.createElement("div");
          empty.className = "field-help";
          if (currentVal === undefined && inheritedList.length > 0) {
            const names = inheritedList.map((p) => (defByType.get(p.type)?.label || p.type)).join(" -> ");
            empty.textContent =
              "Inheriting " +
              inheritedList.length +
              " provider(s) from another settings layer (" +
              names +
              "). Add providers here to define a separate list for this scope without copying keys.";
          } else {
            const fallbackUrl =
              typeof draft.webSearchUrl === "string" && draft.webSearchUrl.trim().length > 0
                ? draft.webSearchUrl.trim()
                : typeof getInheritedFallback("webSearchUrl") === "string"
                  ? String(getInheritedFallback("webSearchUrl")).trim()
                  : "";
            if (fallbackUrl.length > 0 && fallbackUrl !== "https://html.duckduckgo.com/html/?q={query}") {
              empty.textContent = "Using Fallback Web Search URL Template: " + fallbackUrl;
            } else {
              empty.textContent = "Using built-in default: DuckDuckGo -> DuckDuckGo Lite.";
            }
          }
          listHost.appendChild(empty);
          return;
        }
        rows.forEach((rowData, idx) => {
          const def = defByType.get(rowData.type) || PROVIDER_DEFS[0];
          const card = document.createElement("div");
          card.className = "ws-card";

          const topRow = document.createElement("div");
          topRow.className = "ws-card-top";

          const rank = document.createElement("span");
          rank.className = "pill";
          rank.textContent = idx === 0 ? "#1 Primary" : "#" + (idx + 1) + " Fallback";
          topRow.appendChild(rank);

          const typeSel = document.createElement("select");
          for (const d of PROVIDER_DEFS) {
            const opt = document.createElement("option");
            opt.value = d.type;
            opt.textContent = d.label;
            typeSel.appendChild(opt);
          }
          typeSel.value = rowData.type;
          typeSel.addEventListener("change", () => {
            if (rowData.type !== typeSel.value) {
              rowData.type = typeSel.value;
              // Clear credentials, endpoint, and provider-specific fields so keys never leak to another provider.
              rowData.apiKey = "";
              rowData.url = "";
              rowData.model = "";
              rowData.apiKeyHeader = "";
              rowData.apiKeyPrefix = "";
              rowData.hasApiKeyPrefix = false;
              commitProviders();
              drawProviderRows();
            }
          });
          topRow.appendChild(typeSel);

          const controls = document.createElement("div");
          controls.className = "ws-card-controls";
          const upBtn = document.createElement("button");
          upBtn.type = "button";
          upBtn.className = "btn ghost";
          upBtn.textContent = "Up";
          upBtn.disabled = idx === 0;
          upBtn.addEventListener("click", () => {
            if (idx === 0) return;
            const tmp = rows[idx - 1];
            rows[idx - 1] = rows[idx];
            rows[idx] = tmp;
            commitProviders();
            drawProviderRows();
          });
          const downBtn = document.createElement("button");
          downBtn.type = "button";
          downBtn.className = "btn ghost";
          downBtn.textContent = "Down";
          downBtn.disabled = idx === rows.length - 1;
          downBtn.addEventListener("click", () => {
            if (idx >= rows.length - 1) return;
            const tmp = rows[idx + 1];
            rows[idx + 1] = rows[idx];
            rows[idx] = tmp;
            commitProviders();
            drawProviderRows();
          });
          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn ghost";
          delBtn.textContent = "Remove";
          delBtn.addEventListener("click", () => {
            rows.splice(idx, 1);
            commitProviders();
            drawProviderRows();
          });
          controls.appendChild(upBtn);
          controls.appendChild(downBtn);
          controls.appendChild(delBtn);
          topRow.appendChild(controls);
          card.appendChild(topRow);

          if (def.needsKey || def.optionalKey) {
            const keyRow = document.createElement("div");
            keyRow.className = "input-row";
            const keyInp = document.createElement("input");
            keyInp.type = "password";
            keyInp.autocomplete = "off";
            keyInp.placeholder = def.keyPlaceholder || "API Key";
            keyInp.value = rowData.apiKey;
            keyInp.addEventListener("input", () => {
              rowData.apiKey = keyInp.value;
              commitProviders();
            });
            const toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = "btn";
            toggleBtn.textContent = "Show";
            toggleBtn.addEventListener("click", () => {
              const showing = keyInp.type === "text";
              keyInp.type = showing ? "password" : "text";
              toggleBtn.textContent = showing ? "Show" : "Hide";
            });
            keyRow.appendChild(keyInp);
            keyRow.appendChild(toggleBtn);
            card.appendChild(keyRow);
          }

          const urlInp = document.createElement("input");
          urlInp.type = "text";
          urlInp.placeholder = def.needsUrl
            ? (def.urlPlaceholder || "https://example.com/search?q={query}")
            : "Optional endpoint override (" + (def.urlPlaceholder || "default") + ")";
          urlInp.value = rowData.url;
          urlInp.addEventListener("input", () => {
            rowData.url = urlInp.value;
            commitProviders();
          });
          card.appendChild(urlInp);

          if (def.hasModel) {
            const modelInp = document.createElement("input");
            modelInp.type = "text";
            modelInp.placeholder = def.modelPlaceholder || "gemini-3.5-flash-lite";
            modelInp.value = rowData.model;
            modelInp.addEventListener("input", () => {
              rowData.model = modelInp.value;
              commitProviders();
            });
            card.appendChild(modelInp);
          }

          if (def.type === "custom") {
            const hdrRow = document.createElement("div");
            hdrRow.className = "ws-custom-row";
            const hdrInp = document.createElement("input");
            hdrInp.type = "text";
            hdrInp.placeholder = "Key header (default: Authorization)";
            hdrInp.value = rowData.apiKeyHeader;
            hdrInp.addEventListener("input", () => {
              rowData.apiKeyHeader = hdrInp.value;
              commitProviders();
            });
            const pfxInp = document.createElement("input");
            pfxInp.type = "text";
            pfxInp.placeholder = "Key prefix (default: Bearer ; leave blank for none)";
            pfxInp.value = rowData.apiKeyPrefix;
            pfxInp.addEventListener("input", () => {
              rowData.apiKeyPrefix = pfxInp.value;
              rowData.hasApiKeyPrefix = true;
              commitProviders();
            });
            hdrRow.appendChild(hdrInp);
            hdrRow.appendChild(pfxInp);
            card.appendChild(hdrRow);
          }

          listHost.appendChild(card);
        });
      };

      drawProviderRows();
      editor.appendChild(listHost);

      const actionBar = document.createElement("div");
      actionBar.className = "ws-actions";
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn";
      addBtn.textContent = "+ Add search provider";
      addBtn.addEventListener("click", () => {
        const nextType = rows.length === 0 ? "tavily" : "duckduckgo";
        rows.push({
          type: nextType,
          apiKey: "",
          url: "",
          model: "",
          apiKeyHeader: "",
          apiKeyPrefix: "",
          hasApiKeyPrefix: false,
        });
        commitProviders();
        drawProviderRows();
      });
      actionBar.appendChild(addBtn);

      const testBtn = document.createElement("button");
      testBtn.type = "button";
      testBtn.className = "btn";
      testBtn.textContent = "Test search";
      const testStatus = document.createElement("div");
      testStatus.className = "test-status";
      testBtn.addEventListener("click", async () => {
        testBtn.disabled = true;
        testBtn.textContent = "Testing...";
        testStatus.className = "test-status";
        testStatus.textContent = "Running test search...";
        try {
          const res = await api("/api/test-web-search", {
            method: "POST",
            body: JSON.stringify({ scope: activeScope, draft }),
          });
          const fbNote =
            Array.isArray(res.fallbackFrom) && res.fallbackFrom.length > 0
              ? " (fell back from " + res.fallbackFrom.join(", ") + ")"
              : "";
          const topNote = res.topTitle ? ' — top hit: "' + res.topTitle + '"' : "";
          testStatus.className = "test-status ok";
          testStatus.textContent =
            "Passed via " +
            res.label +
            fbNote +
            ": " +
            res.resultCount +
            " result(s) in " +
            res.latencyMs +
            " ms" +
            topNote +
            ".";
        } catch (err) {
          testStatus.className = "test-status err";
          testStatus.textContent = err.message;
        } finally {
          testBtn.disabled = false;
          testBtn.textContent = "Test search";
        }
      });
      actionBar.appendChild(testBtn);
      editor.appendChild(actionBar);
      editor.appendChild(testStatus);
      wrap.appendChild(editor);
    } else if (field.type === "effort-map") {
      const editor = document.createElement("div");
      editor.className = "kv-editor";
      const obj =
        currentVal && typeof currentVal === "object" && !Array.isArray(currentVal) ? currentVal : {};
      const rows = Object.entries(obj).map(([k, v]) => ({
        k,
        efforts: new Set(Array.isArray(v) ? v : []),
      }));
      const datalistId = "effort-models-dl";
      const dl = document.createElement("datalist");
      dl.id = datalistId;
      for (const id of getKnownModelSuggestions()) {
        const opt = document.createElement("option");
        opt.value = id;
        dl.appendChild(opt);
      }
      editor.appendChild(dl);

      const commitEffortRows = () => {
        const next = {};
        for (const r of rows) {
          const k = r.k.trim();
          if (!k) continue;
          const ordered = ["off", "low", "medium", "high", "xhigh", "max"].filter((lvl) =>
            r.efforts.has(lvl),
          );
          if (ordered.length > 0) next[k] = ordered;
        }
        draft[field.key] = next;
        setDirty(true);
      };

      const rowsHost = document.createElement("div");
      rowsHost.className = "kv-editor";

      const drawEffortRows = () => {
        rowsHost.innerHTML = "";
        if (rows.length === 0) {
          rowsHost.style.display = "none";
          return;
        }
        rowsHost.style.display = "flex";
        rows.forEach((rowData, idx) => {
          const rowEl = document.createElement("div");
          rowEl.className = "kv-row effort-row";

          const keyInp = document.createElement("input");
          keyInp.type = "text";
          keyInp.placeholder = field.keyPlaceholder || "Model ID";
          keyInp.value = rowData.k;
          keyInp.setAttribute("list", datalistId);
          keyInp.addEventListener("input", () => {
            rowData.k = keyInp.value;
            commitEffortRows();
          });

          const checks = document.createElement("div");
          checks.style.display = "flex";
          checks.style.flexWrap = "wrap";
          checks.style.gap = "10px";
          for (const lvl of ["off", "low", "medium", "high", "xhigh", "max"]) {
            const lbl = document.createElement("label");
            lbl.className = "toggle-row";
            lbl.style.fontWeight = "500";
            lbl.style.cursor = "pointer";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = rowData.efforts.has(lvl);
            cb.addEventListener("change", () => {
              if (cb.checked) rowData.efforts.add(lvl);
              else rowData.efforts.delete(lvl);
              commitEffortRows();
            });
            lbl.appendChild(cb);
            lbl.appendChild(document.createTextNode(lvl));
            checks.appendChild(lbl);
          }

          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn ghost";
          delBtn.textContent = "Remove";
          delBtn.addEventListener("click", () => {
            rows.splice(idx, 1);
            commitEffortRows();
            drawEffortRows();
          });

          rowEl.appendChild(keyInp);
          rowEl.appendChild(checks);
          rowEl.appendChild(delBtn);
          rowsHost.appendChild(rowEl);
        });
      };

      drawEffortRows();
      editor.appendChild(rowsHost);

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn";
      addBtn.style.alignSelf = "flex-start";
      addBtn.textContent = "+ " + (field.addLabel || "Add override");
      addBtn.addEventListener("click", () => {
        rows.push({ k: "", efforts: new Set(["low", "medium", "high"]) });
        drawEffortRows();
      });
      editor.appendChild(addBtn);
      wrap.appendChild(editor);
    } else if (field.type === "json" || field.type === "multiline-list") {
      const ta = document.createElement("textarea");
      ta.id = "field-" + field.key;
      ta.placeholder = field.placeholder || "";
      ta.value = formatForInput(field, currentVal);
      ta.addEventListener("input", () => {
        if (field.type === "multiline-list") {
          draft[field.key] = ta.value
            .split(/[,\\r\\n]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        } else if (ta.value.trim() === "") {
          delete draft[field.key];
        } else {
          draft[field.key] = ta.value;
        }
        setDirty(true);
      });
      wrap.appendChild(ta);
    } else {
      const input = document.createElement("input");
      input.type = field.type === "number" ? "number" : "text";
      if (field.step) input.step = field.step;
        if (field.min !== undefined) input.min = field.min;
        if (field.max !== undefined) input.max = field.max;
      input.id = "field-" + field.key;
      const defaultHint =
        field.key === "dataDir" && serverState ? serverState.defaultDataDir : field.placeholder || "";
      input.placeholder = effectiveFallback !== undefined ? String(effectiveFallback) : defaultHint;
      input.value = formatForInput(field, currentVal);
      input.addEventListener("input", () => {
        if (field.type === "raw-text") {
          draft[field.key] = input.value;
        } else if (field.type === "list") {
          draft[field.key] = input.value
            .split(/[,\\r\\n]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        } else if (input.value.trim() === "") {
          delete draft[field.key];
        } else {
          draft[field.key] = input.value;
        }
        setDirty(true);
      });
      wrap.appendChild(input);
    }

    return wrap;
  }
`;
