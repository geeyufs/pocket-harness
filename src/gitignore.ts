export { extractExactGlobPath, extractGlobDirectoryPrefix, compilePathGlob } from "./gitignore/glob.js";
export type { GitIgnoreWalkState, GitIgnoreWalkOptions, WorkspaceFileEntry, IgnoreRule } from "./gitignore/glob.js";
export { readIgnoreFileSync, readRulesForDirectorySync, isIgnored, findIgnoredAncestorPath, walkGitIgnoredFiles } from "./gitignore/walk.js";
