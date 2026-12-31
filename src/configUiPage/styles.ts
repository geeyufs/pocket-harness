// Stylesheet for the local settings UI page (embedded inside <style> by src/configUiPage.ts).
export const CONFIG_UI_STYLES = `  :root {
    color-scheme: light dark;
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #f0f2f5;
    --border: #d9dee7;
    --text: #161b26;
    --muted: #5c667a;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --accent-soft: rgba(37, 99, 235, 0.1);
    --ok: #15803d;
    --ok-soft: rgba(21, 128, 61, 0.12);
    --warn: #b45309;
    --warn-soft: rgba(180, 83, 9, 0.12);
    --err: #b91c1c;
    --err-soft: rgba(185, 28, 28, 0.12);
    --radius: 10px;
    --shadow: 0 1px 2px rgba(16, 24, 40, 0.05);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1218;
      --surface: #171c26;
      --surface-2: #1f2633;
      --border: #2c3547;
      --text: #eef2f7;
      --muted: #98a4b8;
      --accent: #60a5fa;
      --accent-hover: #3b82f6;
      --accent-soft: rgba(96, 165, 250, 0.14);
      --ok: #4ade80;
      --ok-soft: rgba(74, 222, 128, 0.14);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.14);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.14);
      --shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }
  }
  * { box-sizing: border-box; }
  html {
    overflow-y: scroll;
    scrollbar-gutter: stable;
  }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    background: var(--bg);
    color: var(--text);
  }
  .topbar {
    position: sticky;
    top: 0;
    z-index: 20;
    min-height: 58px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    padding: 12px 20px;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: space-between;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    border: 1px solid var(--border);
  }
  .pill.dirty {
    background: var(--warn-soft);
    color: var(--warn);
    border-color: transparent;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .scope-toggle {
    display: inline-flex;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 2px;
  }
  .scope-toggle button {
    border: none;
    background: transparent;
    color: var(--muted);
    padding: 5px 10px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .scope-toggle button.active {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow);
  }
  button.btn {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    padding: 7px 13px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    transition: background 0.12s ease, border-color 0.12s ease;
  }
  button.btn:hover:not(:disabled) {
    background: var(--surface-2);
  }
  button.btn.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  button.btn.primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
  }
  button.btn.ghost {
    border-color: transparent;
    background: transparent;
    color: var(--muted);
  }
  button.btn.ghost:hover:not(:disabled) {
    background: var(--surface-2);
    color: var(--text);
  }
  button.btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .layout {
    max-width: 1040px;
    margin: 0 auto;
    padding: 20px;
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    gap: 20px;
    align-items: start;
  }
  @media (max-width: 780px) {
    .layout { grid-template-columns: 1fr; padding: 14px; }
  }
  .sidebar {
    position: sticky;
    top: 72px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  @media (max-width: 780px) {
    .sidebar { position: static; }
  }
  .search-input {
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font-size: 13px;
    margin-bottom: 4px;
  }
  .nav-btn {
    text-align: left;
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: 9px 12px;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 550;
    cursor: pointer;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .nav-btn:hover { background: var(--surface); color: var(--text); }
  .nav-btn.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 650;
  }
  .scope-path {
    margin-top: 8px;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 11.5px;
    color: var(--muted);
    word-break: break-all;
  }
  .scope-path strong {
    display: block;
    color: var(--text);
    margin-bottom: 2px;
  }
  .main {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .banner {
    padding: 11px 14px;
    border-radius: var(--radius);
    font-size: 13px;
    display: none;
  }
  .banner.show { display: block; }
  .banner.ok { background: var(--ok-soft); color: var(--ok); }
  .banner.warn { background: var(--warn-soft); color: var(--warn); }
  .banner.err { background: var(--err-soft); color: var(--err); }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px 20px;
    box-shadow: var(--shadow);
  }
  .card-header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    margin-bottom: 14px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  .card-header h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
  }
  .card-header p {
    margin: 2px 0 0;
    font-size: 12.5px;
    color: var(--muted);
  }
  .field-list {
    display: flex;
    flex-direction: column;
    gap: 0;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 0;
    border-top: 1px solid var(--border);
  }
  .field:first-child {
    padding-top: 2px;
    border-top: none;
  }
  .field:last-child {
    padding-bottom: 2px;
  }
  .field.hidden { display: none; }
  .field.boolean-field {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .field.field-suboption {
    margin-left: 16px;
    padding-left: 14px;
    border-left: 2px solid var(--border);
  }
  .field.field-suboption.disabled {
    opacity: 0.55;
  }
  .field-head {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .field-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .field label {
    font-weight: 600;
    font-size: 13.5px;
    color: var(--text);
  }
  .field-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }
  .badge {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 999px;
    font-weight: 550;
  }
  .badge.override {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .badge.required {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .mini-link {
    border: none;
    background: none;
    color: var(--muted);
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
    padding: 0 2px;
    text-decoration: none;
  }
  .mini-link:hover {
    color: var(--accent);
    text-decoration: underline;
  }
  .field-help {
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.45;
  }
  .switch {
    position: relative;
    display: inline-block;
    width: 38px;
    height: 22px;
    flex-shrink: 0;
  }
  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
    position: absolute;
  }
  .switch-slider {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    background: var(--border);
    transition: background 0.15s ease;
    cursor: pointer;
  }
  .switch-slider::before {
    content: "";
    position: absolute;
    width: 16px;
    height: 16px;
    left: 3px;
    top: 3px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s ease;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  }
  .switch input:checked + .switch-slider {
    background: var(--accent);
  }
  .switch input:checked + .switch-slider::before {
    transform: translateX(16px);
  }
  .switch input:focus-visible + .switch-slider {
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .title-model-row {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
    gap: 12px;
  }
  @media (max-width: 640px) {
    .title-model-row { grid-template-columns: 1fr; }
  }
  .input-row {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  input[type="text"],
  input[type="search"],
  input[type="password"],
  input[type="number"],
  select,
  textarea {
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font-family: inherit;
    font-size: 13.5px;
  }
  input[type="search"] {
    -webkit-appearance: none;
    appearance: none;
  }
  textarea {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    min-height: 76px;
    resize: vertical;
  }
  input:focus, select:focus, textarea:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .toggle-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .toggle-row input[type="checkbox"] {
    width: 17px;
    height: 17px;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .test-box {
    margin-top: 10px;
    padding: 12px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .test-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    justify-content: space-between;
  }
  .test-status {
    font-size: 12.5px;
    color: var(--muted);
  }
  .test-status.ok { color: var(--ok); }
  .test-status.err { color: var(--err); }
  .setup-note {
    padding: 9px 12px;
    border-radius: 8px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12.5px;
    margin-bottom: 14px;
  }
  .closed-screen {
    max-width: 460px;
    margin: 90px auto;
    text-align: center;
    padding: 28px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
  }
  details.sub-panel {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    background: var(--surface-2);
  }
  details.sub-panel > summary {
    cursor: pointer;
    font-weight: 600;
    font-size: 13px;
    color: var(--text);
    user-select: none;
  }
  details.sub-panel[open] > summary {
    margin-bottom: 12px;
  }
  details.card > summary.card-summary {
    list-style: none;
    cursor: pointer;
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    user-select: none;
  }
  details.card > summary.card-summary::-webkit-details-marker { display: none; }
  details.card[open] > summary.card-summary {
    margin-bottom: 14px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  details.card > summary.card-summary h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
  }
  details.card > summary.card-summary p {
    margin: 2px 0 0;
    font-size: 12.5px;
    color: var(--muted);
  }
  .chevron {
    font-size: 12px;
    color: var(--muted);
    transition: transform 0.15s ease;
  }
  details.card[open] .chevron {
    transform: rotate(90deg);
  }
  .kv-editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .kv-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1.3fr) auto;
    gap: 8px;
    align-items: center;
  }
  .kv-row.effort-row {
    grid-template-columns: minmax(140px, 1fr) minmax(0, 1.8fr) auto;
  }
  @media (max-width: 640px) {
    .kv-row, .kv-row.effort-row {
      grid-template-columns: 1fr;
    }
    .kv-arrow { display: none; }
  }
  .kv-arrow {
    color: var(--muted);
    font-size: 13px;
    user-select: none;
  }
  .kv-actions {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }
  .kv-empty {
    font-size: 12px;
    color: var(--muted);
  }
  .chip-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-size: 12.5px;
    color: var(--text);
  }
  .chip button {
    border: none;
    background: none;
    color: var(--muted);
    cursor: pointer;
    padding: 0;
    font-size: 14px;
    line-height: 1;
  }
  .chip button:hover {
    color: var(--err);
  }
  .ws-editor,
  .ws-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .ws-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  .ws-card-top {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  .ws-card-top select {
    flex: 1 1 220px;
  }
  .ws-card-controls {
    display: inline-flex;
    gap: 4px;
    margin-left: auto;
  }
  .ws-custom-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .ws-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }`;
