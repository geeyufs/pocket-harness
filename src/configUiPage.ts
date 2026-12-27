import { APP_TITLE, VERSION } from "./version.js";
import { CONFIG_UI_STYLES } from "./configUiPage/styles.js";
import { CONFIG_UI_SCRIPT_SCHEMA } from "./configUiPage/scriptSchema.js";
import { CONFIG_UI_SCRIPT_SIMPLE_SETUP } from "./configUiPage/scriptSimpleSetup.js";
import { CONFIG_UI_SCRIPT_ADVANCED_SETUP } from "./configUiPage/scriptAdvancedSetup.js";
import { CONFIG_UI_SCRIPT_MODEL_SETTINGS } from "./configUiPage/scriptModelSettings.js";
import { CONFIG_UI_SCRIPT_FIELDS } from "./configUiPage/scriptFields.js";
import { CONFIG_UI_SCRIPT_ACTIONS } from "./configUiPage/scriptActions.js";

export function renderHtml(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${APP_TITLE} — Settings</title>
<style>
${CONFIG_UI_STYLES}
</style>
</head>
<body>
<div id="app">
  <header class="topbar">
    <div class="brand">
      <h1>${APP_TITLE} Settings</h1>
      <span class="pill" id="versionPill">v${VERSION}</span>
      <button type="button" class="btn primary" id="saveBtn" disabled>Save changes</button>
      <span class="pill dirty" id="dirtyPill" style="display:none;">Unsaved changes</span>
    </div>
    <div class="actions">
      <div class="scope-toggle" role="group" aria-label="Save location">
        <button type="button" id="scopePersonal">Personal</button>
        <button type="button" id="scopeProject">Project</button>
      </div>
      <button type="button" class="btn ghost" id="closeBtn">Close helper</button>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar">
      <input type="search" id="searchInput" class="search-input" placeholder="Filter settings..." aria-label="Filter settings" />
      <button type="button" class="nav-btn active" data-tab="simple">Simple Setup</button>
      <button type="button" class="nav-btn" data-tab="advanced">Advanced Setup</button>
      <button type="button" class="nav-btn" data-tab="provider">Provider Settings</button>
      <button type="button" class="nav-btn" data-tab="protocol">Protocol Settings</button>
      <button type="button" class="nav-btn" data-tab="harness">Harness Settings</button>
      <button type="button" class="nav-btn" data-tab="security">Security &amp; Sandbox</button>
      <button type="button" class="nav-btn" data-tab="models">Model Settings</button>
      <div class="scope-path" id="scopePathBox"></div>
    </aside>

    <main class="main">
      <div id="runningBanner" class="banner err" role="alert"></div>
      <div id="statusBanner" class="banner" role="status" aria-live="polite"></div>
      <div id="issuesBanner" class="banner warn"></div>
      <div id="sectionsContainer"></div>
    </main>
  </div>
</div>

<script>
(() => {
  const TOKEN = ${safeToken};

${CONFIG_UI_SCRIPT_SCHEMA}
${CONFIG_UI_SCRIPT_SIMPLE_SETUP}
${CONFIG_UI_SCRIPT_ADVANCED_SETUP}
${CONFIG_UI_SCRIPT_MODEL_SETTINGS}
${CONFIG_UI_SCRIPT_FIELDS}
${CONFIG_UI_SCRIPT_ACTIONS}
})();
</script>
</body>
</html>`;
}
