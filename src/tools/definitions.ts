import type { ToolDefinition } from "../types.js";
import { READ_TOOL_DEFINITIONS } from "./read/definitions.js";
import { SEARCH_TOOL_DEFINITIONS } from "./search/definitions.js";
import { GIT_TOOL_DEFINITIONS } from "./git/definitions.js";
import { WEB_TOOL_DEFINITIONS } from "./web/definitions.js";
import { EDIT_TOOL_DEFINITIONS } from "./edit/definitions.js";
import { RUNTIME_TOOL_DEFINITIONS } from "./shell/definitions.js";

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  ...READ_TOOL_DEFINITIONS,
  ...SEARCH_TOOL_DEFINITIONS,
  ...GIT_TOOL_DEFINITIONS,
  ...WEB_TOOL_DEFINITIONS,
  ...EDIT_TOOL_DEFINITIONS,
  ...RUNTIME_TOOL_DEFINITIONS,
];
