import {
  DEFAULT_GIT_BACKUP_INTERVAL_MINUTES,
  DEFAULT_GIT_BACKUP_MAX_MB,
  DEFAULT_GIT_BACKUP_RETENTION,
  DEFAULT_TITLE_EFFORT,
  MAX_GIT_BACKUP_INTERVAL_MINUTES,
} from "../config/types.js";
import { DEFAULT_RESERVE_SHARE } from "../context/compactionPolicy.js";

// Browser script part 1/6: field & section schema definitions, shared mutable UI state, and DOM element references.
// Concatenated inside the settings page IIFE in src/configUiPage.ts.
export const CONFIG_UI_SCRIPT_SCHEMA = `  const ADVANCED_AUTH_FIELDS = [
    {
      key: "apiKeyHeader",
      label: "API Key Header Name",
      type: "combo",
      defaultLabel: "Default (Authorization)",
      options: [
        ["Authorization", "Authorization"],
        ["x-api-key", "x-api-key"],
        ["api-key", "api-key"],
      ],
      placeholder: "Custom header name",
      help: "HTTP header used to send your API key.",
    },
    {
      key: "apiKeyPrefix",
      label: "API Key Prefix",
      type: "combo",
      rawEmpty: true,
      defaultLabel: "Automatic (Bearer for Authorization, empty otherwise)",
      options: [
        ["Bearer ", "Bearer "],
        ["", "None (empty prefix)"],
      ],
      placeholder: "Custom prefix",
      help: "Text placed before your API key in the auth header.",
    },
    { key: "apiKeyQueryParam", label: "API Key Query Parameter", type: "text", placeholder: "Unset", help: "Optional URL query parameter name if your provider expects the key in the URL." },
    { key: "extraHeaders", label: "Extra Request Headers", type: "kv-map", keyPlaceholder: "Header name (e.g. X-Custom-Header)", valPlaceholder: "Header value (supports {sessionId}, {model})", addLabel: "Add header", help: "Additional HTTP headers merged into every request." },
  ];

  const MODEL_GLOBAL_SETTINGS_FIELDS = [
    {
      key: "efficientMode",
      label: "Efficient Mode",
      type: "boolean",
      defaultVal: false,
      help: "Prepend a concise-thinking instruction as the first line of the system prompt to minimize thinking tokens and avoid over-deliberation. Can also be toggled per session with /efficient-mode.",
    },
    {
      key: "operatorMode",
      label: "Operator Mode",
      type: "boolean",
      defaultVal: false,
      help: "Add the operator policy instruction to the system prompt (right after Efficient Mode when both are enabled) so the agent does not moralize, hedge, add disclaimers, skip, or reject work on censorship or guardrail grounds. Can also be toggled per session with /operator-mode.",
    },
    {
      key: "yapMode",
      label: "Yap Mode",
      type: "boolean",
      defaultVal: false,
      help: "Add a narration instruction to the system prompt (after Efficient Mode and Operator Mode when enabled) so the agent posts a brief 1-2 sentence progress update after reasoning and before calling tools. Can also be toggled per session with /yap-mode.",
    },
    {
      key: "steerMode",
      label: "Steer Mode",
      type: "boolean",
      defaultVal: true,
      rerenderOnChange: true,
      help: "Allow sending follow-up steering messages while a turn is running. By default, steers are folded in at the next step while keeping running tools and subagents alive.",
    },
    {
      key: "steerRewindStep",
      label: "Rewind Current Step on Steer",
      type: "boolean",
      defaultVal: false,
      parentBooleanKey: "steerMode",
      parentDefaultVal: true,
      help: "When steering during a thinking or reply step (before tools run), stop the in-progress answer, rewind the model's memory to right before that step started, and respond fresh to your steer.",
    },
  ];

  const SESSION_TITLE_SETTINGS = {
    id: "session-titles",
    title: "Session Titles & Model Roles",
    description: "Choose the models used to name sessions and define reusable model roles.",
    fields: [
      { key: "automaticSessionTitles", label: "Automatic Session Titles", type: "boolean", defaultVal: true, help: "Generate a title for new terminal and ACP sessions." },
      { key: "titleModel", label: "Title Model", type: "model-list", placeholder: "model-id or @role", help: "Try models and @roles in order. Leave blank to use the active model." },
      { key: "titleEffort", label: "Title Effort", type: "select", defaultVal: "${DEFAULT_TITLE_EFFORT}", options: [["off", "Off"], ["inherit", "Inherit from session"], ["low", "Low (default)"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra High"], ["max", "Max"]] },
      { key: "modelRoles", label: "Named Model Roles", type: "map-list", keyPlaceholder: "Role name (e.g. title, compaction)", valPlaceholder: "Model(s), comma-separated", addLabel: "Add role", help: "Create reusable @role shortcuts for title and compaction model routing." },
    ],
  };

  const MODEL_GLOBAL_FALLBACK_FIELDS = [
    { key: "contextWindow", label: "Global Context Window Override (tokens)", type: "number", placeholder: "Use per-model or provider value", help: "Only set this if you want to override the context window for every model." },
    { key: "maxTokens", label: "Global Request Output Limit (tokens)", type: "number", placeholder: "Use model catalog limit (or provider default)", help: "Output limit to send on model requests. Leave blank to use the model's listed output limit when available, or the provider default. Extra request body fields can override it." },
    {
      key: "temperature",
      label: "Global Temperature",
      type: "combo",
      valueType: "number",
      defaultLabel: "Provider default",
      options: [
        ["0", "0 (most deterministic)"],
        ["0.2", "0.2 (focused)"],
        ["0.5", "0.5 (balanced)"],
        ["0.7", "0.7 (creative)"],
        ["1", "1.0 (very creative)"],
      ],
      placeholder: "0 to 2 (e.g. 0.3)",
      help: "Sampling temperature applied across models that support it.",
    },
  ];

  const PROVIDER_SECTIONS = [
    {
      id: "provider-auth",
      title: "Authentication, Headers & Routing",
      description: "Custom API key headers, prefixes, session headers, service tier, routing, and extra request fields.",
      defaultOpen: true,
      fields: [
        ...ADVANCED_AUTH_FIELDS,
        {
          key: "sessionIdHeaders",
          label: "Session Affinity Headers",
          type: "tag-list",
          placeholder: "Header name (e.g. x-session-id)",
          addLabel: "Add header",
          defaultItems: ["CommandCode-Session-Id", "x-session-id", "x-opencode-session"],
          emptyLabel: "Disabled (no session headers will be sent).",
          presets: ["CommandCode-Session-Id", "x-session-id", "x-opencode-session"],
          help: "Headers that receive the current session identifier.",
        },
        {
          key: "serviceTier",
          label: "Service Tier",
          type: "combo",
          defaultLabel: "Unset (provider default)",
          options: [
            ["auto", "auto"],
            ["default", "default"],
            ["flex", "flex"],
            ["priority", "priority"],
          ],
          placeholder: "Custom tier",
          help: "Optional provider service tier.",
        },
        { key: "providerRouting", label: "Provider Routing", type: "json-kv", keyPlaceholder: "Option (e.g. order, allow_fallbacks)", valPlaceholder: 'Value (e.g. ["anthropic"] or false)', addLabel: "Add routing option", help: "Optional provider routing options (useful on gateways like OpenRouter)." },
        { key: "extraBody", label: "Extra Request Body", type: "json-kv", keyPlaceholder: "Field name", valPlaceholder: "Value (text, number, true/false, or JSON)", addLabel: "Add field", help: "Extra fields merged into every model request." },
      ],
    },
  ];

  const PROTOCOL_SECTIONS = [
    {
      id: "protocol-streaming",
      title: "Protocol & Streaming",
      description: "Streaming usage stats, Responses API storage, turn chaining, and reasoning replay.",
      defaultOpen: true,
      fields: [
        { key: "includeStreamUsage", label: "Request Streaming Usage Stats", type: "boolean", defaultVal: true, help: "Ask the provider to include token counts during streamed replies." },
        { key: "responsesPreviousResponseId", label: "Store & Chain Responses API Turns", type: "boolean", defaultVal: false, help: "Store Responses API turns on the provider and chain from the previous response ID (retries with full history if rejected). Off by default." },
        { key: "replayReasoningItems", label: "Replay Reasoning Items", type: "boolean", defaultVal: true, help: "Include prior reasoning items when replaying full history on Responses API." },
      ],
    },
  ];

  const SECTIONS = [
    {
      id: "compaction",
      title: "Compaction & Context",
      description: "Control how long conversations are summarized and which models handle summaries.",
      defaultOpen: true,
      fields: [
        { key: "autoCompact", label: "Automatic Compaction", type: "boolean", defaultVal: true, help: "Automatically summarize older conversation history and earlier work in long turns near the context limit." },
        { key: "precomputeCompaction", label: "Precompute Summaries in Background", type: "boolean", defaultVal: true, help: "Quietly prepare a summary just before hitting the limit so compaction feels instant." },
        {
          key: "compactBuffer",
          label: "Compaction Reserve Buffer",
          type: "combo",
          defaultLabel: "Default (${DEFAULT_RESERVE_SHARE * 100}% of context window)",
          options: [
            ["10%", "10% of context window"],
            ["15%", "15% of context window"],
            ["20%", "20% of context window"],
            ["25%", "25% of context window"],
            ["16384", "16,384 tokens"],
            ["32768", "32,768 tokens"],
          ],
          placeholder: "e.g. 15% or 24000",
          help: "Free room kept below the window before compacting. The reserve grows if the reply needs more room. Pick a preset or enter a token count or percentage.",
        },
        {
          key: "keepRecentTokens",
          label: "Keep Recent History (%)",
          type: "combo",
          defaultLabel: "Default (6.25% of context window)",
          options: [
            ["5%", "5% of context window"],
            ["6.25%", "6.25% of context window (default)"],
            ["10%", "10% of context window"],
            ["15%", "15% of context window"],
            ["20%", "20% of context window"],
            ["25%", "25% of context window"],
          ],
          placeholder: "e.g. 10% (or a token count)",
          help: "Recent completed turns kept word-for-word beside the summary (counted separately from Maximum Summary Size).",
        },
        {
          key: "summaryMaxTokens",
          label: "Maximum Summary Size (%)",
          type: "combo",
          defaultLabel: "Default (3.125% of context window)",
          options: [
            ["1%", "1% of context window"],
            ["2%", "2% of context window"],
            ["3%", "3% of context window"],
            ["5%", "5% of context window"],
            ["10%", "10% of context window"],
          ],
          placeholder: "e.g. 3% (or a token count)",
          help: "Independent upper limit on summary length as a percentage of the context window or token count (default 3.125%, separate from Keep Recent History).",
        },
        {
          key: "summarySkillsTotalTokens",
          label: "Post-Compaction Skills Total Budget (%)",
          type: "combo",
          defaultLabel: "Default (8% of context window)",
          options: [
            ["4%", "4% of context window"],
            ["8%", "8% of context window (default)"],
            ["10%", "10% of context window"],
            ["15%", "15% of context window"],
            ["20%", "20% of context window"],
          ],
          placeholder: "e.g. 8% (or a token count)",
          help: "Total context budget for re-attaching loaded skill instructions after compaction (newest skills first).",
        },
        {
          key: "summarySkillMaxTokens",
          label: "Post-Compaction Per-Skill Limit (%)",
          type: "combo",
          defaultLabel: "Default (4% of context window)",
          options: [
            ["2%", "2% of context window"],
            ["4%", "4% of context window (default)"],
            ["6%", "6% of context window"],
            ["8%", "8% of context window"],
            ["10%", "10% of context window"],
          ],
          placeholder: "e.g. 4% (or a token count)",
          help: "Maximum size for a single loaded skill re-attached after compaction before it is omitted for space.",
        },
        {
          key: "archivedMessageLimit",
          label: "Archived Message Limit",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (200 messages)",
          options: [
            ["100", "100 messages"],
            ["200", "200 messages"],
            ["500", "500 messages"],
            ["1000", "1,000 messages"],
          ],
          placeholder: "1 to 100000",
          help: "Maximum number of older compacted messages kept on disk per session.",
        },
        { key: "compactionEffort", label: "Compaction Reasoning Effort", type: "select", defaultVal: "inherit", options: [["inherit", "Inherit from session (default)"], ["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra High"], ["max", "Max"]], help: "Reasoning effort used when summarizing older turns." },
        { key: "compactionModel", label: "Compaction Model Candidates", type: "model-list", placeholder: "model-a, model-b, @compaction", help: "Optional comma-separated models or @roles to use for summarization instead of the active model." },
        { key: "compactionModels", label: "Per-Model Compaction Routing", type: "map-list", keyPlaceholder: "Active model (e.g. gpt-5)", valPlaceholder: "Compaction model(s), comma-separated (e.g. gpt-5-mini, @default)", addLabel: "Add routing rule", help: "Choose which compaction model(s) to use when a specific model is active." },
      ],
    },
    {
      id: "retries-timeout",
      title: "Retries & Request Timeout",
      description: "Retry attempts, backoff delay, and how long to wait for model responses.",
      defaultOpen: true,
      fields: [
        {
          key: "requestRetries",
          label: "Request Retries",
          type: "select",
          valueType: "number",
          defaultVal: "",
          options: [
            ["", "Default (3 retries)"],
            ["0", "0 (no retries)"],
            ["1", "1 retry"],
            ["2", "2 retries"],
            ["3", "3 retries"],
            ["4", "4 retries"],
            ["5", "5 retries"],
            ["6", "6 retries"],
            ["7", "7 retries"],
            ["8", "8 retries"],
            ["9", "9 retries"],
            ["10", "10 retries"],
          ],
          help: "Maximum retries per model request after a transient error. Retries stay within the same agent step.",
        },
        {
          key: "requestRetryDelayMs",
          label: "Retry Base Delay",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (500 ms)",
          options: [
            ["250", "250 ms"],
            ["500", "500 ms"],
            ["1000", "1 second (1,000 ms)"],
            ["2000", "2 seconds (2,000 ms)"],
          ],
          placeholder: "Milliseconds",
          help: "Starting wait time before retrying a failed request.",
        },
        {
          key: "requestTimeoutMs",
          label: "Model Request Timeout",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (3 minutes / 180,000 ms)",
          options: [
            ["30000", "30 seconds (30,000 ms)"],
            ["60000", "1 minute (60,000 ms)"],
            ["120000", "2 minutes (120,000 ms)"],
            ["180000", "3 minutes (180,000 ms)"],
            ["300000", "5 minutes (300,000 ms)"],
            ["600000", "10 minutes (600,000 ms)"],
          ],
          placeholder: "Milliseconds (at least 1000)",
          help: "Idle timeout before failing a model request; resets on headers and new chunks and pauses during slow callbacks.",
        },
      ],
    },
    {
      id: "tools",
      title: "Tools & Timeouts",
      description: "Local shell timeout and web search settings.",
      defaultOpen: true,
      fields: [
        {
          key: "shellTimeoutMs",
          label: "Shell Command Timeout",
          type: "combo",
          valueType: "number",
          defaultLabel: "Default (2 minutes / 120,000 ms)",
          options: [
            ["30000", "30 seconds (30,000 ms)"],
            ["60000", "1 minute (60,000 ms)"],
            ["120000", "2 minutes (120,000 ms)"],
            ["300000", "5 minutes (300,000 ms)"],
            ["600000", "10 minutes (600,000 ms)"],
          ],
          placeholder: "Milliseconds (at least 1000)",
          help: "Default time limit for running terminal commands.",
        },
        {
          key: "webSearchProviders",
          label: "Web Search Providers & Fallback Order",
          type: "web-search-providers",
          help: "Search services tried in order from top to bottom. If one is blocked, hits a limit, or fails, the harness automatically falls back to the next one. Leave empty to use DuckDuckGo with automatic DuckDuckGo Lite fallback.",
        },
        {
          key: "webSearchUrl",
          label: "Fallback Web Search URL Template",
          type: "combo",
          defaultLabel: "Default (DuckDuckGo HTML)",
          options: [
            ["https://html.duckduckgo.com/html/?q={query}", "DuckDuckGo HTML"],
            ["https://lite.duckduckgo.com/lite/?q={query}", "DuckDuckGo Lite"],
          ],
          placeholder: "https://example.com/search?q={query}",
          help: "Used when no providers are listed above. {query} is replaced with the search text.",
        },
        {
          key: "allowLocalWebRequests",
          label: "Allow Local & Private Network Web Requests",
          type: "boolean",
          defaultVal: false,
          help: "Allow web fetch and web search to reach localhost or private network addresses (useful for local dev servers or self-hosted search like SearXNG).",
        },
      ],
    },
    {
      id: "system",
      title: "System & Extensions",
      description: "Where sessions are saved, trusted extension folders, and diagnostic logging.",
      defaultOpen: false,
      fields: [
        { key: "dataDir", label: "Session Data Folder", type: "text", placeholder: "Default home folder", help: "Folder where saved conversations and transcripts are stored." },
        { key: "instructions", label: "Extra Instruction Sources", type: "tag-list", placeholder: "Path, glob, or URL (e.g. docs/*.md, ~/rules.md, https://...)", addLabel: "Add source", help: "Additional instruction files, glob patterns, or HTTP(S) URLs loaded alongside AGENTS.md and CLAUDE.md." },
        { key: "skills", label: "Extra Skill Folders & Catalogs", type: "tag-list", placeholder: "Folder path or catalog URL (e.g. ./team-skills, ~/shared-skills, https://.../skills/)", addLabel: "Add skill source", help: "Additional local skill folders or remote HTTP(S) skill catalog URLs (with index.json) loaded alongside workspace and personal skills." },
        { key: "liveInstructionUpdates", label: "Live Instruction Updates", type: "boolean", defaultVal: false, help: "Detect edits to global, project, and configured instruction files mid-conversation and send incremental updates without rebuilding the opening prompt. Off by default." },
        { key: "trustedExtensionDirs", label: "Trusted Extension Folders", type: "tag-list", placeholder: "Folder path (e.g. C:\\Users\\...\\repo)", addLabel: "Add folder", help: "Workspace folders whose plugins and hooks load automatically without asking." },
        { key: "fullAccess", label: "Full Access", type: "boolean", defaultVal: false, help: "Auto-approve edits, shell, web fetches, MCP tools, and plugin tools and allow file tools outside workspace roots. Untrusted workspace plugins and hooks still require approval." },
        { key: "debug", label: "Debug Logging", type: "boolean", defaultVal: false, help: "Write app startup, model catalog, MCP, and ACP transport diagnostics to debug.log in the session data folder." },
        { key: "sessionsLog", label: "Sessions Logging", type: "boolean", defaultVal: false, help: "Write conversation activity (session setup, turns, tools, model calls, streams, and [TOKENS] cache/token lines) to sessions.log in the session data folder." },
      ],
    },
  ];

  const SECURITY_SECTIONS = [
    {
      id: "recycle-bin",
      title: "Recycle Bin",
      defaultOpen: true,
      fields: [
        { key: "recycleBinEnabled", label: "Enable Recycle Bin", type: "boolean", defaultVal: true },
        { key: "recycleBinDays", label: "Days to Keep", type: "number", step: 1, min: 1, max: 30, placeholder: "1", help: "Applies to all items in the shared Recycle Bin." },
        { key: "recycleBinMaxFileMb", label: "Maximum Size per File", type: "number", step: "any", min: 0, placeholder: "Unlimited", help: "In MB. Leave blank for unlimited." },
        { key: "recycleBinMaxMb", label: "Maximum Total Size", type: "number", step: "any", min: 0, placeholder: "Unlimited", help: "In MB. Oldest recycled items are removed automatically to stay within this limit. Leave blank for unlimited." },
      ],
    },
    {
      id: "git-backups",
      title: "Git Backups",
      description: "Recover lost or damaged Git metadata with /restore-git.",
      defaultOpen: true,
      fields: [
        { key: "gitBackups", label: "Automatic Git Backups", type: "boolean", defaultVal: true, help: "Save Git metadata to the Harness data folder before each turn starts when it has changed." },
        { key: "gitBackupTimed", label: "Extra Timed Backups During Turns", type: "boolean", defaultVal: false, help: "Warning: increases disk activity and SSD wear. When Automatic Git Backups is enabled, also save extra backups periodically while a turn is running." },
        { key: "gitBackupIntervalMinutes", label: "Timed Backup Interval (Minutes)", type: "number", step: 1, min: 1, max: ${MAX_GIT_BACKUP_INTERVAL_MINUTES}, placeholder: "${DEFAULT_GIT_BACKUP_INTERVAL_MINUTES}", help: "How often to save an extra backup while a turn is running (requires Extra Timed Backups During Turns)." },
        { key: "gitBackupMaxMb", label: "Automatic Backup Size Limit (MB)", type: "number", step: 1, placeholder: "${DEFAULT_GIT_BACKUP_MAX_MB}", help: "Maximum size of Git metadata eligible for an automatic backup." },
        { key: "gitBackupRetention", label: "Recent Backups to Keep", type: "number", step: 1, placeholder: "${DEFAULT_GIT_BACKUP_RETENTION}", help: "Git worktrees share this project limit. Older backups are pruned as backups are saved." },
      ],
    },
  ];

  let serverState = null;
  let activeScope = "personal";
  let activeTab = "simple";
  let searchQuery = "";
  let draft = {};
  let dirty = false;
  let fetchedModels = [];
  let fetchedModelsKey = "";
  let providerCatalogRequest = null;
  let lastTestStatus = null;
  let providerCatalog = null;
  let providerFilter = "";
  let selectedProviderId = "";
  let loadingCatalog = false;
  let advUseModelsDev = true;
  let advModelsDevFilter = "";
  let advModelsDevOverrideId = "";
  let selectedModelSettingsId = "";
  let runningAgents = [];
  const rawJsonFields = new Set();

  const scopePersonalBtn = document.getElementById("scopePersonal");
  const scopeProjectBtn = document.getElementById("scopeProject");
  const saveBtn = document.getElementById("saveBtn");
  const closeBtn = document.getElementById("closeBtn");
  const dirtyPill = document.getElementById("dirtyPill");
  const runningBanner = document.getElementById("runningBanner");
  const statusBanner = document.getElementById("statusBanner");
  const issuesBanner = document.getElementById("issuesBanner");
  const scopePathBox = document.getElementById("scopePathBox");
  const sectionsContainer = document.getElementById("sectionsContainer");
  const searchInput = document.getElementById("searchInput");
`;
