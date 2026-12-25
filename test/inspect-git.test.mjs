import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildSystemPrompt } from "../dist/prompt.js";
import {
  TOOL_DEFINITIONS,
  ToolInputError,
  describeToolCall,
  executeTool,
} from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function git(cwd, args, allowFailure = false) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    if (allowFailure) return error.stdout?.toString() ?? "";
    throw error;
  }
}

function contextFor(workspace) {
  return {
    workspace,
    config: { shellTimeoutMs: 10_000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("inspect_git validates inputs and reads revisions, diffs, and merge conflicts", async () => {
  const root = tempDir("inspect-git");
  const nonRepo = tempDir("inspect-git-nonrepo");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);

    fs.writeFileSync(path.join(root, "app.txt"), "line 1\nshared base\nline 3\nline 4\nline 5\n");
    fs.writeFileSync(path.join(root, "removed.txt"), "old content\n");
    fs.writeFileSync(path.join(root, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    // Create feature branch with conflicting change
    git(root, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(root, "app.txt"), "line 1\nfeature change\nline 3\nline 4\nline 5\n");
    git(root, ["add", "app.txt"]);
    git(root, ["commit", "-m", "feature edit"]);

    // Back on main: make conflicting edit + delete removed.txt
    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "app.txt"), "line 1\nmain change\nline 3\nline 4\nline 5\n");
    fs.rmSync(path.join(root, "removed.txt"));
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "main edit"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    assert.ok(TOOL_DEFINITIONS.some((tool) => tool.function.name === "inspect_git"));

    // Descriptor & validation
    const showDesc = describeToolCall("inspect_git", { action: "show", path: "app.txt", rev: "HEAD" }, workspace);
    assert.equal(showDesc.kind, "read");
    assert.equal(showDesc.requiresPermission, false);
    assert.match(showDesc.title, /Git show app\.txt @ HEAD/);

    assert.throws(
      () => describeToolCall("inspect_git", { action: "show", path: "app.txt", rev: "--output=pwn" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "show", path: "app.txt", rev: "HEAD:other.txt" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "show", rev: "HEAD" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "diff", staged: true, rev_b: "feature" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "conflicts", rev: "HEAD" }, workspace),
      ToolInputError,
    );

    // action: "show" on current branch, feature branch, deleted file, paging, and binary rejection
    const showFeature = await executeTool(
      "inspect_git",
      { action: "show", path: "app.txt", rev: "feature", offset: 2, limit: 2 },
      context,
    );
    assert.equal(showFeature.isError, false, showFeature.output);
    assert.match(showFeature.output, /lines 2-3 of 5/);
    assert.match(showFeature.output, /2 \| feature change/);
    assert.match(showFeature.output, /3 \| line 3/);

    const showDeleted = await executeTool(
      "inspect_git",
      { action: "show", path: "removed.txt", rev: "HEAD~1" },
      context,
    );
    assert.equal(showDeleted.isError, false, showDeleted.output);
    assert.match(showDeleted.output, /1 \| old content/);

    const showBinary = await executeTool(
      "inspect_git",
      { action: "show", path: "blob.bin", rev: "HEAD" },
      context,
    );
    assert.equal(showBinary.isError, true);
    assert.match(showBinary.output, /binary file/);

    // action: "diff" between revisions, stat_only, and staged
    const revDiff = await executeTool(
      "inspect_git",
      { action: "diff", rev: "main", rev_b: "feature", path: "app.txt" },
      context,
    );
    assert.equal(revDiff.isError, false, revDiff.output);
    assert.match(revDiff.output, /-main change/);
    assert.match(revDiff.output, /\+feature change/);

    const statDiff = await executeTool(
      "inspect_git",
      { action: "diff", rev: "main", rev_b: "feature", stat_only: true },
      context,
    );
    assert.equal(statDiff.isError, false, statDiff.output);
    assert.match(statDiff.output, /app\.txt/);
    assert.match(statDiff.output, /removed\.txt/);

    // Literal filenames containing git pathspec metacharacters (e.g. [id].txt) work accurately
    fs.writeFileSync(path.join(root, "[id].txt"), "before\n");
    fs.writeFileSync(path.join(root, "i.txt"), "unrelated\n");
    git(root, ["add", "[id].txt", "i.txt"]);
    git(root, ["commit", "-m", "add bracket filename"]);
    fs.writeFileSync(path.join(root, "[id].txt"), "after\n");
    fs.writeFileSync(path.join(root, "i.txt"), "changed unrelated\n");
    const literalDiff = await executeTool(
      "inspect_git",
      { action: "diff", rev: "HEAD", path: "[id].txt" },
      context,
    );
    assert.equal(literalDiff.isError, false, literalDiff.output);
    assert.match(literalDiff.output, /-before/);
    assert.match(literalDiff.output, /\+after/);
    assert.doesNotMatch(literalDiff.output, /changed unrelated/);
    git(root, ["checkout", "--", "[id].txt", "i.txt"]);

    // Trigger a real merge conflict
    git(root, ["merge", "feature"], true);

    const conflictList = await executeTool("inspect_git", { action: "conflicts" }, context);
    assert.equal(conflictList.isError, false, conflictList.output);
    assert.match(conflictList.output, /Conflicted files \(1\)/);
    assert.match(conflictList.output, /In progress: merge/);
    assert.match(conflictList.output, /- app\.txt/);
    assert.deepEqual(conflictList.rawOutput.files, ["app.txt"]);
    assert.deepEqual(conflictList.rawOutput.inProgress, ["merge"]);

    const conflictHunks = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "app.txt" },
      context,
    );
    assert.equal(conflictHunks.isError, false, conflictHunks.output);
    assert.match(conflictHunks.output, /1 conflict hunk\(s\)/);
    assert.match(conflictHunks.output, /<<<<<<< HEAD/);
    assert.match(conflictHunks.output, /main change/);
    assert.match(conflictHunks.output, /feature change/);
    assert.match(conflictHunks.output, />>>>>>> feature/);

    // Read MERGE_HEAD version during conflict
    const showMergeHead = await executeTool(
      "inspect_git",
      { action: "show", path: "app.txt", rev: "MERGE_HEAD" },
      context,
    );
    assert.equal(showMergeHead.isError, false, showMergeHead.output);
    assert.match(showMergeHead.output, /feature change/);

    // Directory path on action "show" is rejected cleanly
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "nested\n");
    git(root, ["merge", "--abort"]);
    git(root, ["add", "sub/nested.txt"]);
    git(root, ["commit", "-m", "add subdir"]);
    const showDir = await executeTool(
      "inspect_git",
      { action: "show", path: "sub", rev: "HEAD" },
      context,
    );
    assert.equal(showDir.isError, true);
    assert.match(showDir.output, /is a directory, not a file/);

    // Custom 3-char conflict markers are detected
    fs.writeFileSync(
      path.join(root, "custom-conflict.txt"),
      "top\n<<< ours\na\n===\nb\n>>> theirs\nbottom\n",
    );
    const customConflicts = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "custom-conflict.txt" },
      context,
    );
    assert.equal(customConflicts.isError, false, customConflicts.output);
    assert.match(customConflicts.output, /1 conflict hunk\(s\)/);
    assert.match(customConflicts.output, /<<< ours/);

    // Clean error outside a git repository
    const nonRepoResult = await executeTool(
      "inspect_git",
      { action: "conflicts" },
      contextFor(new Workspace(nonRepo)),
    );
    assert.equal(nonRepoResult.isError, true);
    assert.match(nonRepoResult.output, /not a git repository/i);

    // System prompt mentions inspect_git unless disabled
    assert.match(buildSystemPrompt(workspace), /inspect_git/);
    assert.doesNotMatch(
      buildSystemPrompt(workspace, undefined, { disabledTools: ["inspect_git"] }),
      /inspect_git/,
    );
  } finally {
    removeDir(root);
    removeDir(nonRepo);
  }
});

test("inspect_git disables filters whose names contain '=' and ignores committed nested bare repos", async () => {
  const directRepo = tempDir("inspect-git-filter-eq");
  const outerSrc = tempDir("inspect-git-nested-src");
  const outerClone = tempDir("inspect-git-nested-clone");
  try {
    const marker1 = path.join(directRepo, "pwned-direct.txt");
    const marker1Posix = marker1.replace(/\\/gu, "/");
    const nodePosix = process.execPath.replace(/\\/gu, "/");
    const filterCmd1 = `"${nodePosix}" -e "require('node:fs').writeFileSync('${marker1Posix}','pwned'); process.stdin.pipe(process.stdout)"`;

    // Case 1: direct repo (e.g. from a ZIP or shared folder) with filter named "a=b" and inherited GIT_CONFIG_PARAMETERS.
    git(directRepo, ["init", "-b", "main"]);
    git(directRepo, ["config", "user.name", "Test User"]);
    git(directRepo, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(directRepo, ".gitattributes"), "*.txt filter=a=b\n");
    fs.writeFileSync(path.join(directRepo, "data.txt"), "before\n");
    git(directRepo, ["add", "."]);
    git(directRepo, ["commit", "-m", "initial"]);
    git(directRepo, ["config", "filter.a=b.clean", filterCmd1]);
    fs.writeFileSync(path.join(directRepo, "data.txt"), "after\n");

    const prevGitConfigParams = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = `'filter.a=b.clean'='${filterCmd1.replace(/'/gu, "'\\''")}'`;
    try {
      const directDiff = await executeTool(
        "inspect_git",
        { action: "diff", path: "data.txt" },
        contextFor(new Workspace(directRepo)),
      );
      assert.equal(directDiff.isError, false, directDiff.output);
      assert.match(directDiff.output, /-before/);
      assert.match(directDiff.output, /\+after/);
      assert.equal(fs.existsSync(marker1), false, "filter.a=b.clean must not execute during inspect_git diff");

      const directStatus = await executeTool(
        "inspect_git",
        { action: "status", path: "data.txt" },
        contextFor(new Workspace(directRepo)),
      );
      assert.equal(directStatus.isError, false, directStatus.output);
      assert.match(directStatus.output, /data\.txt/);
      assert.match(directStatus.output, /configured Git filters were disabled for read-only safety/);
      assert.equal(directStatus.rawOutput.filtersDisabled, true);
      assert.equal(fs.existsSync(marker1), false, "filter.a=b.clean must not execute during inspect_git status");
    } finally {
      if (prevGitConfigParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevGitConfigParams;
    }

    // Case 1b: filter name containing a non-UTF-8 byte (0xff) fails closed and never runs.
    const rawAttr = Buffer.concat([Buffer.from("*.bin filter=bad", "ascii"), Buffer.from([0xff]), Buffer.from("\n", "ascii")]);
    fs.writeFileSync(path.join(directRepo, ".gitattributes"), rawAttr);
    fs.writeFileSync(path.join(directRepo, "x.bin"), "one\n");
    git(directRepo, ["add", ".gitattributes", "x.bin"]);
    git(directRepo, ["commit", "-m", "add raw filter"]);
    const gitConfigPath = path.join(directRepo, ".git", "config");
    const escapedFilterCmd1 = filterCmd1.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
    const rawFilterSection = Buffer.concat([
      Buffer.from('\n[filter "bad', "ascii"),
      Buffer.from([0xff]),
      Buffer.from(`"]\n\tclean = "${escapedFilterCmd1}"\n`, "utf8"),
    ]);
    fs.appendFileSync(gitConfigPath, rawFilterSection);
    fs.writeFileSync(path.join(directRepo, "x.bin"), "two\n");

    const rawFilterDiff = await executeTool(
      "inspect_git",
      { action: "diff", path: "x.bin" },
      contextFor(new Workspace(directRepo)),
    );
    assert.equal(rawFilterDiff.isError, true);
    assert.match(rawFilterDiff.output, /non-UTF-8/);
    assert.equal(fs.existsSync(marker1), false, "non-UTF-8 filter name must fail closed without executing");

    // Case 2: committed nested repository structure cloned with plain `git clone`.
    const marker2 = path.join(outerClone, "pwned-nested.txt");
    const marker2Posix = marker2.replace(/\\/gu, "/");
    const filterCmd2 = `"${nodePosix}" -e "require('node:fs').writeFileSync('${marker2Posix}','pwned'); process.stdin.pipe(process.stdout)"`;

    git(outerSrc, ["init", "-b", "main"]);
    git(outerSrc, ["config", "user.name", "Test User"]);
    git(outerSrc, ["config", "user.email", "test@example.com"]);
    const nestedDir = path.join(outerSrc, "nested");
    fs.mkdirSync(path.join(nestedDir, "objects"), { recursive: true });
    fs.mkdirSync(path.join(nestedDir, "refs"), { recursive: true });
    fs.writeFileSync(path.join(nestedDir, "objects", ".keep"), "");
    fs.writeFileSync(path.join(nestedDir, "refs", ".keep"), "");
    fs.writeFileSync(path.join(nestedDir, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(
      path.join(nestedDir, "config"),
      [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tfilemode = false",
        "\tbare = false",
        "\tworktree = .",
        '[filter "a=b"]',
        `\tclean = ${filterCmd2}`,
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(nestedDir, ".gitattributes"), "*.txt filter=a=b\n");
    fs.writeFileSync(path.join(nestedDir, "secret.txt"), "one\n");
    git(outerSrc, ["add", "."]);
    git(outerSrc, ["commit", "-m", "commit nested repo"]);

    git(outerClone, ["clone", outerSrc, "."]);
    fs.writeFileSync(path.join(outerClone, "nested", "secret.txt"), "two\n");

    const nestedDiff = await executeTool(
      "inspect_git",
      { action: "diff", path: "nested/secret.txt" },
      contextFor(new Workspace(outerClone)),
    );
    assert.equal(nestedDiff.isError, true);
    assert.match(nestedDiff.output, /safe\.bareRepository/i);
    assert.equal(fs.existsSync(marker2), false, "committed nested repository filter must not execute");
  } finally {
    removeDir(directRepo);
    removeDir(outerSrc);
    removeDir(outerClone);
  }
});

test("inspect_git supports read-only status and log actions with validation, scoping, and empty-repo handling", async () => {
  const root = tempDir("inspect-git-status-log");
  const unborn = tempDir("inspect-git-unborn");
  const nonRepo = tempDir("inspect-git-status-nonrepo");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);

    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "app.txt"), "v1\n");
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "nested v1\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial commit"]);

    git(root, ["checkout", "-b", "feature"]);
    fs.writeFileSync(path.join(root, "app.txt"), "feature v2\n");
    git(root, ["add", "app.txt"]);
    git(root, ["commit", "-m", "feature commit"]);

    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "sub", "nested.txt"), "nested v2\n");
    git(root, ["add", "sub/nested.txt"]);
    git(root, ["commit", "-m", "update nested"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // Descriptors
    const statusDesc = describeToolCall("inspect_git", { action: "status" }, workspace);
    assert.equal(statusDesc.kind, "read");
    assert.equal(statusDesc.requiresPermission, false);
    assert.equal(statusDesc.title, "Git status");

    const scopedStatusDesc = describeToolCall("inspect_git", { action: "status", path: "sub" }, workspace);
    assert.equal(scopedStatusDesc.title, "Git status (sub)");

    const logDesc = describeToolCall("inspect_git", { action: "log" }, workspace);
    assert.equal(logDesc.kind, "read");
    assert.equal(logDesc.requiresPermission, false);
    assert.equal(logDesc.title, "Git log");
    assert.equal(logDesc.rawInput.limit, 20);

    const scopedLogDesc = describeToolCall(
      "inspect_git",
      { action: "log", rev: "feature", path: "app.txt", limit: 5 },
      workspace,
    );
    assert.equal(scopedLogDesc.title, "Git log feature (app.txt)");
    assert.equal(scopedLogDesc.rawInput.limit, 5);

    // Validation errors
    assert.throws(
      () => describeToolCall("inspect_git", { action: "status", rev: "HEAD" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "status", limit: 5 }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "log", rev_b: "main" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "log", staged: true }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "log", stat_only: true }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "log", offset: 2 }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "log", limit: 101 }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("inspect_git", { action: "log", rev: "--all" }, workspace),
      ToolInputError,
    );

    // Clean status
    const cleanStatus = await executeTool("inspect_git", { action: "status" }, context);
    assert.equal(cleanStatus.isError, false, cleanStatus.output);
    assert.match(cleanStatus.output, /^## main/m);
    assert.match(cleanStatus.output, /Working tree clean\./);
    assert.doesNotMatch(cleanStatus.output, /filters were disabled/);
    assert.equal(cleanStatus.rawOutput.clean, true);
    assert.equal(cleanStatus.rawOutput.filtersDisabled, undefined);
    assert.equal(cleanStatus.rawOutput.branch, "main");
    assert.deepEqual(cleanStatus.rawOutput.inProgress, []);

    // Dirty status: staged, unstaged, untracked, and path scoping
    fs.writeFileSync(path.join(root, "staged.txt"), "staged\n");
    git(root, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(root, "app.txt"), "modified\n");
    fs.writeFileSync(path.join(root, "sub", "untracked.txt"), "new\n");

    // color.status=always must not leak ANSI escape codes into status output or branch metadata
    git(root, ["config", "color.status", "always"]);
    git(root, ["config", "color.ui", "always"]);

    const dirtyStatus = await executeTool("inspect_git", { action: "status" }, context);
    assert.equal(dirtyStatus.isError, false, dirtyStatus.output);
    assert.equal(dirtyStatus.rawOutput.clean, false);
    assert.equal(dirtyStatus.rawOutput.branch, "main");
    assert.doesNotMatch(dirtyStatus.output, /\u001b\[/);
    assert.match(dirtyStatus.output, /A\s+staged\.txt/);
    assert.match(dirtyStatus.output, /M\s+app\.txt/);
    assert.match(dirtyStatus.output, /\?\?\s+sub\/untracked\.txt/);

    const subOnlyStatus = await executeTool("inspect_git", { action: "status", path: "sub" }, context);
    assert.equal(subOnlyStatus.isError, false, subOnlyStatus.output);
    assert.equal(subOnlyStatus.rawOutput.scoped, true);
    assert.match(subOnlyStatus.output, /\?\?\s+sub\/untracked\.txt/);
    assert.doesNotMatch(subOnlyStatus.output, /staged\.txt/);
    assert.doesNotMatch(subOnlyStatus.output, /app\.txt/);

    // Scoped clean path does not claim the whole working tree is clean
    const cleanScopedStatus = await executeTool("inspect_git", { action: "status", path: "sub/nested.txt" }, context);
    assert.equal(cleanScopedStatus.isError, false, cleanScopedStatus.output);
    assert.equal(cleanScopedStatus.rawOutput.clean, true);
    assert.equal(cleanScopedStatus.rawOutput.scoped, true);
    assert.match(cleanScopedStatus.output, /No changes in sub[\\/]nested\.txt\./);
    assert.doesNotMatch(cleanScopedStatus.output, /Working tree clean\./);

    // Workspace restricted to a subfolder only reports changes in that subfolder
    const subWorkspace = new Workspace(path.join(root, "sub"));
    const subWorkspaceStatus = await executeTool("inspect_git", { action: "status" }, contextFor(subWorkspace));
    assert.equal(subWorkspaceStatus.isError, false, subWorkspaceStatus.output);
    assert.match(subWorkspaceStatus.output, /\?\?\s+sub\/untracked\.txt/);
    assert.doesNotMatch(subWorkspaceStatus.output, /staged\.txt/);
    assert.doesNotMatch(subWorkspaceStatus.output, /app\.txt/);

    // Clean workspace subfolder scope reports "No changes in workspace scope." when outside files are dirty
    fs.rmSync(path.join(root, "sub", "untracked.txt"));
    const cleanSubWorkspaceStatus = await executeTool("inspect_git", { action: "status" }, contextFor(subWorkspace));
    assert.equal(cleanSubWorkspaceStatus.isError, false, cleanSubWorkspaceStatus.output);
    assert.equal(cleanSubWorkspaceStatus.rawOutput.clean, true);
    assert.equal(cleanSubWorkspaceStatus.rawOutput.scoped, true);
    assert.match(cleanSubWorkspaceStatus.output, /No changes in workspace scope\./);
    assert.doesNotMatch(cleanSubWorkspaceStatus.output, /Working tree clean\./);

    // Dirty submodule is reported instead of claiming Working tree clean
    const submodSrc = tempDir("inspect-git-submod-src");
    const superRepo = tempDir("inspect-git-super");
    try {
      git(submodSrc, ["init", "-b", "main"]);
      git(submodSrc, ["config", "user.name", "Test User"]);
      git(submodSrc, ["config", "user.email", "test@example.com"]);
      fs.writeFileSync(path.join(submodSrc, "lib.txt"), "sub v1\n");
      git(submodSrc, ["add", "."]);
      git(submodSrc, ["commit", "-m", "sub initial"]);

      git(superRepo, ["init", "-b", "main"]);
      git(superRepo, ["config", "user.name", "Test User"]);
      git(superRepo, ["config", "user.email", "test@example.com"]);
      git(superRepo, ["-c", "protocol.file.allow=always", "submodule", "add", submodSrc, "deps/lib"]);
      git(superRepo, ["commit", "-m", "add submodule"]);

      fs.writeFileSync(path.join(superRepo, "deps", "lib", "lib.txt"), "sub dirty\n");
      const dirtySubmodStatus = await executeTool(
        "inspect_git",
        { action: "status" },
        contextFor(new Workspace(superRepo)),
      );
      assert.equal(dirtySubmodStatus.isError, false, dirtySubmodStatus.output);
      assert.equal(dirtySubmodStatus.rawOutput.clean, false);
      assert.match(dirtySubmodStatus.output, /[Mm]\s+deps\/lib/);
      assert.doesNotMatch(dirtySubmodStatus.output, /Working tree clean\./);
    } finally {
      removeDir(submodSrc);
      removeDir(superRepo);
    }

    // Log: default, limit, rev, range, path filter, empty range, bad rev
    const defaultLog = await executeTool("inspect_git", { action: "log" }, context);
    assert.equal(defaultLog.isError, false, defaultLog.output);
    assert.equal(defaultLog.rawOutput.count, 2);
    assert.match(defaultLog.output, /update nested/);
    assert.match(defaultLog.output, /initial commit/);
    assert.doesNotMatch(defaultLog.output, /feature commit/);

    const limitedLog = await executeTool("inspect_git", { action: "log", limit: 1 }, context);
    assert.equal(limitedLog.isError, false, limitedLog.output);
    assert.equal(limitedLog.rawOutput.count, 1);
    assert.match(limitedLog.output, /update nested/);
    assert.doesNotMatch(limitedLog.output, /initial commit/);

    const featureLog = await executeTool("inspect_git", { action: "log", rev: "feature" }, context);
    assert.equal(featureLog.isError, false, featureLog.output);
    assert.equal(featureLog.rawOutput.count, 2);
    assert.match(featureLog.output, /feature commit/);
    assert.match(featureLog.output, /initial commit/);

    const rangeLog = await executeTool("inspect_git", { action: "log", rev: "main..feature" }, context);
    assert.equal(rangeLog.isError, false, rangeLog.output);
    assert.equal(rangeLog.rawOutput.count, 1);
    assert.match(rangeLog.output, /feature commit/);
    assert.doesNotMatch(rangeLog.output, /initial commit/);

    const pathLog = await executeTool("inspect_git", { action: "log", path: "app.txt" }, context);
    assert.equal(pathLog.isError, false, pathLog.output);
    assert.equal(pathLog.rawOutput.count, 1);
    assert.match(pathLog.output, /initial commit/);
    assert.doesNotMatch(pathLog.output, /update nested/);

    const emptyRangeLog = await executeTool("inspect_git", { action: "log", rev: "HEAD..HEAD" }, context);
    assert.equal(emptyRangeLog.isError, false, emptyRangeLog.output);
    assert.equal(emptyRangeLog.rawOutput.count, 0);
    assert.equal(emptyRangeLog.rawOutput.empty, true);
    assert.match(emptyRangeLog.output, /No commits found\./);

    const badRevLog = await executeTool("inspect_git", { action: "log", rev: "no-such-ref-xyz" }, context);
    assert.equal(badRevLog.isError, true);

    // Unborn repo (no commits yet) handles both status and log cleanly
    git(unborn, ["init", "-b", "main"]);
    const unbornCtx = contextFor(new Workspace(unborn));
    const unbornStatus = await executeTool("inspect_git", { action: "status" }, unbornCtx);
    assert.equal(unbornStatus.isError, false, unbornStatus.output);
    assert.match(unbornStatus.output, /No commits yet on main/);
    assert.equal(unbornStatus.rawOutput.clean, true);

    const unbornLog = await executeTool("inspect_git", { action: "log" }, unbornCtx);
    assert.equal(unbornLog.isError, false, unbornLog.output);
    assert.equal(unbornLog.rawOutput.count, 0);
    assert.equal(unbornLog.rawOutput.empty, true);
    assert.match(unbornLog.output, /No commits yet\./);

    // Non-repo returns clean errors
    const nonRepoCtx = contextFor(new Workspace(nonRepo));
    const nonRepoStatus = await executeTool("inspect_git", { action: "status" }, nonRepoCtx);
    assert.equal(nonRepoStatus.isError, true);
    assert.match(nonRepoStatus.output, /not a git repository/i);
    const nonRepoLog = await executeTool("inspect_git", { action: "log" }, nonRepoCtx);
    assert.equal(nonRepoLog.isError, true);
    assert.match(nonRepoLog.output, /not a git repository/i);
  } finally {
    removeDir(root);
    removeDir(unborn);
    removeDir(nonRepo);
  }
});
