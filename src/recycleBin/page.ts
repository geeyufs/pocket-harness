import { CONFIG_UI_STYLES } from "../configUiPage/styles.js";
import { APP_TITLE } from "../version.js";

export function renderRecycleBin(token: string, sessionKey: string): string {
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${APP_TITLE} — Recycle Bin</title>
<style>
${CONFIG_UI_STYLES}
  .bin-topbar { display: block; padding: 0; }
  .bin-header, .bin-main { max-width: 1100px; margin-inline: auto; padding-inline: 20px; }
  .bin-header {
    min-height: 58px; padding-block: 10px; display: flex; flex-wrap: wrap;
    align-items: center; justify-content: space-between; gap: 12px;
  }
  .bin-header .btn { min-height: 36px; }
  .bin-main { padding-block: 20px; }
  .bin-panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 16px; margin-bottom: 16px; }
  .bin-panel h2 { font-size: 16px; margin: 0 0 16px; }
  .bin-note { color: var(--muted); font-size: 13px; font-weight: normal; }
  .bin-panel .bin-search, dialog select {
    width: 100%; min-width: 0; min-height: 38px; padding: 7px 10px; border: 1px solid var(--border);
    border-radius: 6px; background: var(--surface); color: var(--text); font: inherit; font-weight: 400;
  }
  .bin-items-toolbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    margin-top: 16px; padding-block: 12px; border-top: 1px solid var(--border);
  }
  .bin-check { display: inline-flex; align-items: center; gap: 6px; }
  .bin-check input { margin: 0; accent-color: var(--accent); }
  #batches > .bin-note { margin: 4px 0 0; }
  dialog .actions { margin: 12px 0 0; }
  .bin-main > .banner.show, .bin-panel > .banner.show { margin-bottom: 12px; }
  .bin-panel > .banner.show { margin-top: 12px; }
  #damaged-notice summary { cursor: pointer; }
  #damaged-notice li { overflow-wrap: anywhere; }
  .bin-group { margin: 7px 0 7px 13px; }
  #batches > .bin-group { margin-left: 0; }
  .bin-group summary { cursor: pointer; font-weight: 600; background: var(--surface-2); padding: 6px 8px; border-radius: 5px; overflow-wrap: anywhere; }
  .bin-group summary label { vertical-align: middle; font-weight: normal; margin-left: 10px; font-size: 12px; }
  .bin-item { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 8px; align-items: start; padding: 7px 8px; border-bottom: 1px solid var(--border); }
  .bin-item input { margin: 4px 0 0; accent-color: var(--accent); }
  .bin-item span { overflow-wrap: anywhere; }
  .bin-path { display: block; }
  dialog { width: min(600px, 92vw); max-height: 85vh; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); color: var(--text); padding: 20px; }
  dialog::backdrop { background: #0008; }
  dialog h2 { margin-top: 0; font-size: 17px; }
  .conflict-row { display: grid; gap: 4px; margin: 10px 0; overflow-wrap: anywhere; }
  @media (max-width: 600px) {
    .bin-header, .bin-main { padding-inline: 12px; }
    .bin-item { grid-template-columns: auto minmax(0, 1fr); }
    .bin-item > :last-child { grid-column: 2; }
  }
</style>
</head>
<body>
<header class="topbar bin-topbar">
  <div class="bin-header">
    <div class="brand"><h1>${APP_TITLE} Recycle Bin</h1></div>
    <div class="actions">
      <button class="btn" id="open-folder" type="button">Open folder</button>
      <button class="btn ghost" id="close" type="button">Close helper</button>
    </div>
  </div>
</header>
<main class="bin-main">
  <div class="banner" id="status" role="status" aria-live="polite"></div>
  <section class="bin-panel" aria-labelledby="items-title">
    <h2 id="items-title">Deleted items</h2>
    <input class="bin-search" id="search" type="search" placeholder="Search deleted items…" aria-label="Search deleted items">
    <div id="busy-notice" class="banner warn" role="status"></div>
    <details id="damaged-notice" class="banner warn"></details>
    <div class="bin-items-toolbar">
      <div class="actions">
        <label class="bin-check"><input id="select-all" type="checkbox"> Select all</label>
        <span class="bin-note" id="count" aria-live="polite"></span>
      </div>
      <div class="actions">
        <button class="btn primary" id="restore" type="button" disabled>Restore selected</button>
        <button class="btn" id="delete" type="button" disabled>Delete permanently (selected)</button>
        <button class="btn" id="empty" type="button">Empty bin</button>
      </div>
    </div>
    <div id="batches"></div>
  </section>
</main>
<dialog id="restore-dialog" aria-labelledby="restore-title">
  <form id="restore-form" method="dialog">
    <h2 id="restore-title">Confirm restore</h2>
    <div id="restore-items"></div>
    <div class="actions">
      <button class="btn primary" id="confirm-restore" value="restore">Restore</button>
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
    </div>
  </form>
</dialog>
<dialog id="empty-dialog" aria-labelledby="empty-title">
  <form method="dialog">
    <h2 id="empty-title">Empty bin</h2>
    <p>Permanently delete all items from the Recycle Bin?</p>
    <p id="empty-damaged" hidden>This also permanently deletes the files in damaged batches.</p>
    <div class="actions">
      <button class="btn primary" value="empty">Empty bin</button>
      <button class="btn" value="cancel">Cancel</button>
    </div>
  </form>
</dialog>
<script>
(() => {
  const TOKEN = ${JSON.stringify(token)};
  const QUERY = "?session=" + encodeURIComponent(${JSON.stringify(sessionKey)});
  const $ = id => document.getElementById(id);
  const selected = new Set();
  const collapsed = new Set();
  const checkboxes = [];
  const busyIds = new Set();
  const busyText = "Restore is blocked while background commands or subagents are active in the affected project.";
  let batches = [];
  let operating = false;
  let listRequest = 0;
  const restoreDialog = $("restore-dialog");
  const emptyDialog = $("empty-dialog");
  const element = (tag, text, cls) => {
    const result = document.createElement(tag);
    if (text !== undefined) result.textContent = text;
    if (cls) result.className = cls;
    return result;
  };
  const status = (text, type = "ok") => {
    $("status").className = "banner " + type + (text ? " show" : "");
    $("status").textContent = text;
  };
  async function api(url, body) {
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-pocket-harness-token": TOKEN, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Recycle Bin request failed.");
    return result;
  }
  const action = body => api("/api/recycle-bin" + QUERY, body);
  const itemSize = bytes => bytes < 1000 ? bytes + " B" :
    bytes < 1000000 ? (bytes / 1000).toFixed(1) + " KB" : (bytes / 1000000).toFixed(1) + " MB";
  const idsFor = rows => rows.flatMap(row => row.items.map(item => item.id));
  const groupBy = (rows, prop) => {
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row[prop])) groups.set(row[prop], []);
      groups.get(row[prop]).push(row);
    }
    return groups;
  };
  function updateSelection() {
    for (const { box, ids } of checkboxes) {
      const count = ids.filter(id => selected.has(id)).length;
      box.checked = count > 0 && count === ids.length;
      box.indeterminate = count > 0 && count !== ids.length;
      box.disabled = ids.length === 0 || operating;
    }
    $("count").textContent = selected.size + " selected";
    $("restore").disabled = operating || selected.size === 0 || [...selected].some(id => busyIds.has(id));
    $("delete").disabled = operating || selected.size === 0;
    $("empty").disabled = operating;
  }
  function bindSelection(box, ids) {
    checkboxes.push({ box, ids });
    box.onchange = () => {
      for (const id of ids) box.checked ? selected.add(id) : selected.delete(id);
      updateSelection();
    };
  }
  function group(parent, key, title, rows) {
    const details = element("details", undefined, "bin-group");
    details.open = !collapsed.has(key);
    details.ontoggle = () => details.open ? collapsed.delete(key) : collapsed.add(key);
    const summary = element("summary", title);
    const caption = element("label", undefined, "bin-check");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    caption.append(checkbox, " Select all");
    caption.onclick = event => event.stopPropagation();
    checkbox.onclick = event => event.stopPropagation();
    bindSelection(checkbox, idsFor(rows));
    summary.append(caption);
    details.append(summary);
    parent.append(details);
    return details;
  }
  function renderItems() {
    const target = $("batches");
    target.replaceChildren();
    checkboxes.length = 0;
    busyIds.clear();
    for (const batch of batches) {
      for (const id of batch.busyIds) busyIds.add(id);
    }
    const busy = $("busy-notice");
    busy.classList.toggle("show", busyIds.size > 0);
    busy.textContent = busyIds.size > 0 ? busyText : "";
    const query = $("search").value.trim().toLowerCase();
    const visible = batches.map(batch => ({
      ...batch,
      items: batch.items.filter(item => [item.original, batch.context.title, batch.context.project, batch.date]
        .some(value => value?.toLowerCase().includes(query))),
    })).filter(batch => batch.items.length > 0);
    bindSelection($("select-all"), idsFor(visible));
    if (visible.length === 0) target.append(element("p", query ? "No deleted items match your search." : "The Recycle Bin is empty.", "bin-note"));
    for (const [date, dated] of groupBy(visible, "date")) {
      const dateGroup = group(target, date, date, dated);
      for (const [thread, threaded] of groupBy(dated, "thread")) {
        const threadGroup = group(dateGroup, date + "/" + thread, threaded[0].context.title || "Untitled", threaded);
        for (const batch of threaded) {
          const at = new Date(batch.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 });
          const batchGroup = group(threadGroup, batch.date + "/" + thread + "/" + batch.timestamp, at, [batch]);
          for (const item of batch.items) {
            const row = element("label", undefined, "bin-item");
            const checkbox = element("input");
            checkbox.type = "checkbox";
            bindSelection(checkbox, [item.id]);
            const name = element("span", item.original.split(/[\\/]/).pop() + (item.kind === "folder" ? " (folder)" : item.kind === "link" ? " (link)" : ""));
            name.append(element("span", item.original, "bin-note bin-path"));
            row.append(checkbox, name, element("span", itemSize(item.bytes) + " · " + at, "bin-note"));
            batchGroup.append(row);
          }
        }
      }
    }
    updateSelection();
  }
  async function loadItems() {
    const request = ++listRequest;
    const data = await api("/api/recycle-bin" + QUERY);
    if (request !== listRequest || !$("batches")) return;
    batches = data.batches;
    const damaged = $("damaged-notice");
    damaged.classList.toggle("show", data.damaged.length > 0);
    damaged.replaceChildren();
    $("empty-damaged").hidden = data.damaged.length === 0;
    if (data.damaged.length > 0) {
      const folders = element("ul");
      for (const folder of data.damaged) folders.append(element("li", folder));
      damaged.append(element("summary", data.damaged.length + (data.damaged.length === 1 ? " damaged batch" : " damaged batches")),
        element("p", "Use Open folder to recover files from these locations."), folders);
    }
    const ids = new Set(idsFor(batches));
    for (const id of selected) if (!ids.has(id)) selected.delete(id);
    renderItems();
  }
  async function run(operation) {
    if (operating) return;
    operating = true;
    updateSelection();
    try { await operation(); }
    catch (error) { status(error.message, "err"); }
    finally { operating = false; if ($("count")) updateSelection(); }
  }
  function conflictOptions() {
    const select = element("select");
    for (const [value, label] of [
      ["", "Choose an action"], ["replace", "Replace"], ["backup", "Back up current item, then replace"],
      ["skip", "Skip this item"], ["cancel", "Cancel restore"],
    ]) {
      const option = element("option", label);
      option.value = value;
      select.append(option);
    }
    return select;
  }
  $("restore").onclick = () => run(async () => {
    const prepared = await action({ action: "prepare", ids: [...selected] });
    const container = $("restore-items");
    container.replaceChildren(element("p", "Restore " + prepared.items.length + " item(s) to their original locations?"));
    const conflicts = new Map();
    const paths = element("ul");
    for (const item of prepared.items) {
      if (!item.existing) {
        paths.append(element("li", item.original));
        continue;
      }
      const control = conflictOptions();
      conflicts.set(item.id, control);
      control.required = true;
      const label = element("label", item.original + " already contains a " + item.existing + ".", "conflict-row");
      label.append(control);
      container.append(label);
    }
    if (conflicts.size > 1) {
      const applyAll = conflictOptions();
      const label = element("label", "Apply to all conflicts", "conflict-row");
      label.append(applyAll);
      container.prepend(label);
      applyAll.onchange = () => {
        for (const control of conflicts.values()) control.value = applyAll.value;
      };
    }
    if (paths.childElementCount) container.append(paths);
    restoreDialog.returnValue = "";
    const choice = await new Promise(resolve => {
      restoreDialog.addEventListener("close", () => resolve(restoreDialog.returnValue), { once: true });
      restoreDialog.showModal();
    });
    if (choice !== "restore" || [...conflicts.values()].some(control => control.value === "cancel")) {
      status("Restore cancelled. No items were changed.");
      return;
    }
    const choices = Object.fromEntries([...conflicts].map(([id, control]) => [id, control.value]));
    const result = await action({ action: "restore", confirmation: prepared.confirmation, choices });
    const skipped = result.skipped ? " Skipped " + result.skipped + " item(s)." : "";
    status("Restored " + result.count + " item(s)." + skipped + " " + result.notices.join(" "), result.notices.length ? "warn" : "ok");
    await loadItems();
  });
  $("delete").onclick = () => run(async () => {
    if (!window.confirm("Permanently delete " + selected.size + " selected item(s)?")) return;
    const result = await action({ action: "delete", ids: [...selected] });
    status("Permanently deleted " + result.count + " item(s).");
    await loadItems();
  });
  $("empty").onclick = () => run(async () => {
    emptyDialog.returnValue = "";
    const choice = await new Promise(resolve => {
      emptyDialog.addEventListener("close", () => resolve(emptyDialog.returnValue), { once: true });
      emptyDialog.showModal();
    });
    if (choice !== "empty") return;
    const result = await action({ action: "empty" });
    const damaged = result.damagedCount ? " Permanently deleted " + result.damagedCount + " damaged batch(es)." : "";
    status("Permanently deleted " + result.count + " item(s)." + damaged);
    await loadItems();
  });
  $("open-folder").onclick = () => run(async () => { await action({ action: "open-folder" }); });
  $("close").onclick = () => run(async () => {
    await api("/api/shutdown", {});
    clearInterval(checkBusy);
    document.body.replaceChildren(element("div", "Recycle Bin helper closed.", "closed-screen"));
  });
  $("search").oninput = renderItems;
  window.addEventListener("focus", () => {
    if ($("batches") && !operating) loadItems().catch(error => status(error.message, "err"));
  });
  const checkBusy = setInterval(() => {
    if (busyIds.size && !operating) loadItems().catch(error => status(error.message, "err"));
  }, 3000);
  loadItems().catch(error => status(error.message, "err"));
})();
</script>
</body>
</html>`;
}
