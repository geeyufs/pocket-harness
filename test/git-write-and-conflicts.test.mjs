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
  prepareEdit,
  prepareGitCommitApproval,
  prepareGitWriteApproval,
  toolKindForName,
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
    config: { shellTimeoutMs: 15_000, webSearchUrl: "" },
    signal: new AbortController().signal,
  };
}

test("resolve_conflicts resolves 2-way, diff3, empty-side, CRLF, and custom hunks cleanly", async () => {
  const root = tempDir("resolve-conflicts");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    assert.ok(TOOL_DEFINITIONS.some((t) => t.function.name === "resolve_conflicts"));
    assert.equal(toolKindForName("resolve_conflicts"), "edit");

    // 1. Multi-hunk file with 2-way, diff3, empty-ours, and custom replacement
    const sample = [
      "header",
      "<<<<<<< HEAD",
      "ours-1",
      "=======",
      "theirs-1",
      ">>>>>>> feature",
      "middle-a",
      "<<<<<<< HEAD",
      "ours-2",
      "||||||| base",
      "base-2",
      "=======",
      "theirs-2",
      ">>>>>>> feature",
      "middle-b",
      "<<<<<<< HEAD",
      "=======",
      "added-on-theirs",
      ">>>>>>> feature",
      "middle-c",
      "<<<<<<< HEAD",
      "left",
      "=======",
      "right",
      ">>>>>>> feature",
      "footer",
      "",
    ].join("\n");

    const filePath = path.join(root, "conflict.txt");
    fs.writeFileSync(filePath, sample, "utf8");

    const desc = describeToolCall(
      "resolve_conflicts",
      {
        path: "conflict.txt",
        resolutions: [
          { index: 1, choice: "ours" },
          { index: 2, choice: "both" },
          { index: 3, choice: "ours" },
          { index: 4, choice: "custom", content: "merged-left-and-right\n" },
        ],
      },
      workspace,
    );
    assert.equal(desc.kind, "edit");
    assert.equal(desc.requiresPermission, true);
    assert.match(desc.title, /Resolve conflicts in conflict\.txt/);
    assert.deepEqual(desc.locations, [{ path: fs.realpathSync.native(filePath) }]);

    // Verify diff preview via prepareEdit before committing
    const prepared = await prepareEdit(
      "resolve_conflicts",
      {
        path: "conflict.txt",
        resolutions: [
          { index: 1, choice: "ours" },
          { index: 2, choice: "both" },
          { index: 3, choice: "ours" },
          { index: 4, choice: "custom", content: "merged-left-and-right\n" },
        ],
      },
      context,
    );
    assert.equal(prepared.result.isError, false);
    assert.ok(Array.isArray(prepared.result.acpContent));
    assert.equal(prepared.result.acpContent[0]?.type, "diff");
    await prepared.commit();

    const expected = [
      "header",
      "ours-1",
      "middle-a",
      "ours-2",
      "theirs-2",
      "middle-b",
      "middle-c",
      "merged-left-and-right",
      "footer",
      "",
    ].join("\n");
    assert.equal(fs.readFileSync(filePath, "utf8"), expected);

    // 2. default_choice + CRLF preservation + custom deletion ("")
    const crlfPath = path.join(root, "crlf.txt");
    const crlfSample = [
      "top",
      "<<<<<<< HEAD",
      "a",
      "=======",
      "b",
      ">>>>>>> feat",
      "mid",
      "<<<<<<< HEAD",
      "c",
      "=======",
      "d",
      ">>>>>>> feat",
      "end",
      "",
    ].join("\r\n");
    fs.writeFileSync(crlfPath, crlfSample, "utf8");

    const crlfRes = await executeTool(
      "resolve_conflicts",
      {
        path: "crlf.txt",
        resolutions: [{ index: 1, choice: "custom", content: "" }],
        default_choice: "theirs",
      },
      context,
    );
    assert.equal(crlfRes.isError, false, crlfRes.output);
    assert.equal(
      fs.readFileSync(crlfPath, "utf8"),
      ["top", "mid", "d", "end", ""].join("\r\n"),
    );
  } finally {
    removeDir(root);
  }
});

test("resolve_conflicts rejects invalid inputs, missing hunks, unclosed markers, and conflict markers in custom content", async () => {
  const root = tempDir("resolve-conflicts-errors");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // Input validation errors
    assert.throws(
      () => describeToolCall("resolve_conflicts", { path: "a.txt" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          { path: "a.txt", default_choice: "custom" },
          workspace,
        ),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          {
            path: "a.txt",
            resolutions: [
              { index: 1, choice: "ours" },
              { index: 1, choice: "theirs" },
            ],
          },
          workspace,
        ),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          {
            path: "a.txt",
            resolutions: [{ index: 1, choice: "custom" }],
          },
          workspace,
        ),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          {
            path: "a.txt",
            resolutions: [{ index: 1, choice: "ours", content: "unexpected" }],
          },
          workspace,
        ),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          {
            path: "a.txt",
            resolutions: [
              {
                index: 1,
                choice: "custom",
                content: "<<<<<<< HEAD\nbad\n=======\nstill bad\n>>>>>>> branch",
              },
            ],
          },
          workspace,
        ),
      ToolInputError,
    );

    // Clean file with no conflict markers
    const cleanPath = path.join(root, "clean.txt");
    fs.writeFileSync(cleanPath, "hello\nworld\n", "utf8");
    const noMarkers = await executeTool(
      "resolve_conflicts",
      { path: "clean.txt", default_choice: "ours" },
      context,
    );
    assert.equal(noMarkers.isError, true);
    assert.match(noMarkers.output, /No conflict markers found/);

    // Missing hunk resolution & out-of-range hunk index
    const twoHunksPath = path.join(root, "two.txt");
    const twoHunks = [
      "<<<<<<< HEAD",
      "1a",
      "=======",
      "1b",
      ">>>>>>> feat",
      "<<<<<<< HEAD",
      "2a",
      "=======",
      "2b",
      ">>>>>>> feat",
      "",
    ].join("\n");
    fs.writeFileSync(twoHunksPath, twoHunks, "utf8");

    const missingHunk = await executeTool(
      "resolve_conflicts",
      { path: "two.txt", resolutions: [{ index: 1, choice: "ours" }] },
      context,
    );
    assert.equal(missingHunk.isError, true);
    assert.match(missingHunk.output, /Missing resolution for conflict hunk\(s\) 2/);
    assert.equal(fs.readFileSync(twoHunksPath, "utf8"), twoHunks);

    const outOfRange = await executeTool(
      "resolve_conflicts",
      {
        path: "two.txt",
        resolutions: [
          { index: 1, choice: "ours" },
          { index: 2, choice: "ours" },
          { index: 3, choice: "ours" },
        ],
      },
      context,
    );
    assert.equal(outOfRange.isError, true);
    assert.match(outOfRange.output, /Conflict hunk 3 does not exist/);

    // Unclosed / malformed conflict marker
    const malformedPath = path.join(root, "malformed.txt");
    fs.writeFileSync(malformedPath, "ok\n<<<<<<< HEAD\nunclosed\n", "utf8");
    const malformed = await executeTool(
      "resolve_conflicts",
      { path: "malformed.txt", default_choice: "ours" },
      context,
    );
    assert.equal(malformed.isError, true);
    assert.match(malformed.output, /unclosed conflict starting at line 2/);
  } finally {
    removeDir(root);
  }
});

test("git_write stages, unstages (including unborn HEAD), commits multi-line messages, and amends", async () => {
  const root = tempDir("git-write");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    assert.ok(TOOL_DEFINITIONS.some((t) => t.function.name === "git_write"));
    assert.equal(toolKindForName("git_write"), "execute");

    // Create initial files (before first commit -> unborn HEAD)
    fs.writeFileSync(path.join(root, "a.txt"), "alpha\n", "utf8");
    fs.writeFileSync(path.join(root, "b.txt"), "beta\n", "utf8");

    const stageDesc = describeToolCall(
      "git_write",
      { action: "stage", paths: ["a.txt", "b.txt"] },
      workspace,
    );
    assert.equal(stageDesc.kind, "execute");
    assert.equal(stageDesc.requiresPermission, true);
    assert.match(stageDesc.title, /Git stage 2 path\(s\): a\.txt, b\.txt/);

    const stageRes = await executeTool(
      "git_write",
      { action: "stage", paths: ["a.txt", "b.txt"] },
      context,
    );
    assert.equal(stageRes.isError, false, stageRes.output);
    assert.match(stageRes.output, /Staged 2 path\(s\)/);

    // Unstage one file on unborn HEAD (no commits yet)
    const unstageUnborn = await executeTool(
      "git_write",
      { action: "unstage", paths: ["b.txt"] },
      context,
    );
    assert.equal(unstageUnborn.isError, false, unstageUnborn.output);
    const statusAfterUnstage = git(root, ["status", "--short"]);
    assert.match(statusAfterUnstage, /^A\s+a\.txt/m);
    assert.match(statusAfterUnstage, /^\?\?\s+b\.txt/m);

    // Commit with multi-line message containing quotes, backticks, and $variables
    const commitMsg = 'feat: add "alpha" with $vars and `ticks`\n\nSecond paragraph line 1.\nSecond paragraph line 2.';
    const commitDesc = describeToolCall(
      "git_write",
      { action: "commit", message: commitMsg },
      workspace,
    );
    assert.equal(commitDesc.requiresPermission, true);
    assert.match(commitDesc.title, /Git commit: "feat: add "alpha" with \$vars and `ticks`"/);

    const commitRes = await executeTool(
      "git_write",
      { action: "commit", message: commitMsg },
      context,
    );
    assert.equal(commitRes.isError, false, commitRes.output);
    assert.equal(git(root, ["log", "-1", "--pretty=%B"]).trim(), commitMsg);

    // Stage all, then unstage all on repo with HEAD
    fs.writeFileSync(path.join(root, "a.txt"), "alpha-2\n", "utf8");
    const stageAll = await executeTool("git_write", { action: "stage", all: true }, context);
    assert.equal(stageAll.isError, false, stageAll.output);
    assert.match(git(root, ["diff", "--cached", "--name-only"]), /a\.txt/);
    assert.match(git(root, ["diff", "--cached", "--name-only"]), /b\.txt/);

    const unstageAll = await executeTool("git_write", { action: "unstage", all: true }, context);
    assert.equal(unstageAll.isError, false, unstageAll.output);
    assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "");

    // Stage b.txt and amend previous commit
    await executeTool("git_write", { action: "stage", paths: ["b.txt"] }, context);
    const amendRes = await executeTool(
      "git_write",
      { action: "commit", message: "feat: amended with beta", amend: true },
      context,
    );
    assert.equal(amendRes.isError, false, amendRes.output);
    assert.equal(git(root, ["rev-list", "--count", "HEAD"]).trim(), "1");
    assert.equal(git(root, ["log", "-1", "--pretty=%s"]).trim(), "feat: amended with beta");

    // Committing with nothing staged fails cleanly
    const emptyCommit = await executeTool(
      "git_write",
      { action: "commit", message: "should fail" },
      context,
    );
    assert.equal(emptyCommit.isError, true);
    assert.match(emptyCommit.output, /nothing|no changes/i);
  } finally {
    removeDir(root);
  }
});

test("git_write rejects invalid arguments, .git paths, and outside-workspace paths", async () => {
  const root = tempDir("git-write-validation");
  const outside = tempDir("git-write-outside");
  try {
    const workspace = new Workspace(root);

    assert.throws(
      () => describeToolCall("git_write", { action: "push" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "stage" }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "stage", paths: ["a.txt"], all: true }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "stage", paths: [".git/config"] }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "stage", paths: [path.join(outside, "x.txt")] }, workspace),
      Error,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "commit", message: "   " }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "commit", message: "ok", paths: ["a.txt"] }, workspace),
      ToolInputError,
    );
    assert.throws(
      () => describeToolCall("git_write", { action: "stage", all: true, amend: true }, workspace),
      ToolInputError,
    );

    // End-to-end conflict resolve + stage + commit in a real git merge
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(root, "merge.txt"), "line1\nbase\nline3\n", "utf8");
    git(root, ["add", "merge.txt"]);
    git(root, ["commit", "-m", "base"]);

    git(root, ["checkout", "-b", "side"]);
    fs.writeFileSync(path.join(root, "merge.txt"), "line1\nside\nline3\n", "utf8");
    git(root, ["add", "merge.txt"]);
    git(root, ["commit", "-m", "side"]);

    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "merge.txt"), "line1\nmain\nline3\n", "utf8");
    git(root, ["add", "merge.txt"]);
    git(root, ["commit", "-m", "main"]);

    git(root, ["merge", "side"], true);
    const context = contextFor(workspace);

    const conflicts = await executeTool("inspect_git", { action: "conflicts", path: "merge.txt" }, context);
    assert.equal(conflicts.isError, false, conflicts.output);
    assert.match(conflicts.output, /1 conflict hunk/);

    const resolved = await executeTool(
      "resolve_conflicts",
      { path: "merge.txt", resolutions: [{ index: 1, choice: "both" }] },
      context,
    );
    assert.equal(resolved.isError, false, resolved.output);
    assert.equal(fs.readFileSync(path.join(root, "merge.txt"), "utf8"), "line1\nmain\nside\nline3\n");

    const staged = await executeTool("git_write", { action: "stage", paths: ["merge.txt"] }, context);
    assert.equal(staged.isError, false, staged.output);

    const committed = await executeTool("git_write", { action: "commit", message: "Merge side into main" }, context);
    assert.equal(committed.isError, false, committed.output);
    assert.equal(git(root, ["status", "--short"]).trim(), "");

    // Subdirectory workspace scoping: all: true only stages/unstages inside the workspace root
    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(root, "top.txt"), "top\n", "utf8");
    fs.writeFileSync(path.join(subDir, "inside.txt"), "inside\n", "utf8");
    const subWorkspace = new Workspace(subDir);
    const subContext = contextFor(subWorkspace);

    const subStage = await executeTool("git_write", { action: "stage", all: true }, subContext);
    assert.equal(subStage.isError, false, subStage.output);
    const stagedNames = git(root, ["diff", "--cached", "--name-only"]).trim().split(/\r?\n/u);
    assert.deepEqual(stagedNames, ["sub/inside.txt"]);

    const subUnstage = await executeTool("git_write", { action: "unstage", all: true }, subContext);
    assert.equal(subUnstage.isError, false, subUnstage.output);
    assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "");

    // System prompt mentions both tools unless disabled
    const promptAll = buildSystemPrompt(workspace);
    assert.match(promptAll, /resolve_conflicts/);
    assert.match(promptAll, /git_write/);
    const promptDisabled = buildSystemPrompt(workspace, undefined, {
      disabledTools: ["resolve_conflicts", "git_write"],
    });
    assert.doesNotMatch(promptDisabled, /resolve_conflicts/);
    assert.doesNotMatch(promptDisabled, /git_write/);
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});

test("resolve_conflicts handles abandoned openers, rST underlines, shell heredocs, mixed EOLs, 9-char markers, and 150k-line hunks", async () => {
  const root = tempDir("resolve-conflicts-regression");
  try {
    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // 1. Abandoned opener before a valid hunk must be rejected without modifying the file
    const abandonedPath = path.join(root, "abandoned.txt");
    const abandonedContent = [
      "<<<<<<< abandoned",
      "important untouched text",
      "<<<<<<< HEAD",
      "ours",
      "=======",
      "theirs",
      ">>>>>>> feat",
      "",
    ].join("\n");
    fs.writeFileSync(abandonedPath, abandonedContent, "utf8");
    const abandonedRes = await executeTool(
      "resolve_conflicts",
      { path: "abandoned.txt", default_choice: "theirs" },
      context,
    );
    assert.equal(abandonedRes.isError, true);
    assert.match(abandonedRes.output, /unclosed conflict starting at line 1/i);
    assert.equal(fs.readFileSync(abandonedPath, "utf8"), abandonedContent);

    // 2. rST 7-char ======= heading underline & shell << EOF must not break resolution
    const docPath = path.join(root, "doc.rst");
    const docContent = [
      "Heading",
      "=======",
      "cat << EOF",
      "hello",
      "EOF",
      "<<<<<<< HEAD",
      "v1",
      "=======",
      "v2",
      ">>>>>>> feat",
      "",
    ].join("\n");
    fs.writeFileSync(docPath, docContent, "utf8");
    const docRes = await executeTool(
      "resolve_conflicts",
      { path: "doc.rst", resolutions: [{ index: 1, choice: "theirs" }] },
      context,
    );
    assert.equal(docRes.isError, false, docRes.output);
    assert.equal(
      fs.readFileSync(docPath, "utf8"),
      ["Heading", "=======", "cat << EOF", "hello", "EOF", "v2", ""].join("\n"),
    );

    // 3. Orphaned 9-char markers in custom content are rejected
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          {
            path: "doc.rst",
            resolutions: [{ index: 1, choice: "custom", content: "ok\n<<<<<<<<< stray\n" }],
          },
          workspace,
        ),
      ToolInputError,
    );
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          {
            path: "doc.rst",
            resolutions: [{ index: 1, choice: "custom", content: "ok\n>>>>>>>>> stray\n" }],
          },
          workspace,
        ),
      ToolInputError,
    );

    // 4. Mixed CRLF/LF file preserves untouched line endings outside the conflict hunk
    const mixedPath = path.join(root, "mixed.txt");
    const mixedContent =
      "above-crlf\r\n" +
      "<<<<<<< HEAD\nours-lf\n=======\ntheirs-lf\n>>>>>>> feat\n" +
      "below-crlf\r\n";
    fs.writeFileSync(mixedPath, mixedContent, "utf8");
    const mixedRes = await executeTool(
      "resolve_conflicts",
      { path: "mixed.txt", default_choice: "theirs" },
      context,
    );
    assert.equal(mixedRes.isError, false, mixedRes.output);
    assert.equal(
      fs.readFileSync(mixedPath, "utf8"),
      "above-crlf\r\ntheirs-lf\nbelow-crlf\r\n",
    );

    // 5. Large 150,000-line hunk resolves without exceeding call stack
    const bigPath = path.join(root, "big.txt");
    const bigSide = Array.from({ length: 150_000 }, (_, i) => `x${i}`).join("\n");
    fs.writeFileSync(
      bigPath,
      `head\n<<<<<<< HEAD\n${bigSide}\n=======\nsmall\n>>>>>>> feat\ntail\n`,
      "utf8",
    );
    const bigRes = await executeTool(
      "resolve_conflicts",
      { path: "big.txt", default_choice: "ours" },
      context,
    );
    assert.equal(bigRes.isError, false, bigRes.output);
    const bigOut = fs.readFileSync(bigPath, "utf8");
    assert.ok(bigOut.startsWith("head\nx0\n"));
    assert.ok(bigOut.endsWith("\nx149999\ntail\n"));
  } finally {
    removeDir(root);
  }
});

test("git_write protects active merges, workspace scope, private dirs, env isolation, unborn edited unstage, and 350 long paths", async () => {
  const root = tempDir("git-write-regression");
  const otherRepo = tempDir("git-write-other-repo");
  try {
    // Set up main repo
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);

    // Set up second repo for GIT_DIR/GIT_WORK_TREE env-override test
    git(otherRepo, ["init", "-b", "main"]);
    git(otherRepo, ["config", "user.name", "Other User"]);
    git(otherRepo, ["config", "user.email", "other@example.com"]);
    fs.writeFileSync(path.join(otherRepo, "other.txt"), "other\n", "utf8");

    // 1. Unborn HEAD: stage file, edit it on disk, unstage succeeds and preserves edited working file
    const workspace = new Workspace(root);
    const context = contextFor(workspace);
    const unbornFile = path.join(root, "unborn.txt");
    fs.writeFileSync(unbornFile, "version-1\n", "utf8");
    assert.equal(
      (await executeTool("git_write", { action: "stage", paths: ["unborn.txt"] }, context)).isError,
      false,
    );
    fs.writeFileSync(unbornFile, "version-2-edited\n", "utf8");
    const unstageEdited = await executeTool(
      "git_write",
      { action: "unstage", paths: ["unborn.txt"] },
      context,
    );
    assert.equal(unstageEdited.isError, false, unstageEdited.output);
    assert.equal(fs.readFileSync(unbornFile, "utf8"), "version-2-edited\n");
    assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "");

    // Create base commit
    fs.writeFileSync(path.join(root, "conflict.txt"), "base\n", "utf8");
    fs.writeFileSync(path.join(root, "clean.txt"), "clean\n", "utf8");
    git(root, ["add", "conflict.txt", "clean.txt"]);
    git(root, ["commit", "-m", "initial"]);
    fs.rmSync(unbornFile);

    // 2. Active merge protection: unstage all and unstage conflicted file must refuse & preserve MERGE_HEAD
    git(root, ["checkout", "-b", "side"]);
    fs.writeFileSync(path.join(root, "conflict.txt"), "side\n", "utf8");
    git(root, ["add", "conflict.txt"]);
    git(root, ["commit", "-m", "side"]);

    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "conflict.txt"), "main\n", "utf8");
    git(root, ["add", "conflict.txt"]);
    git(root, ["commit", "-m", "main"]);

    git(root, ["merge", "side"], true);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));

    const unstageAllMerge = await executeTool("git_write", { action: "unstage", all: true }, context);
    assert.equal(unstageAllMerge.isError, true);
    assert.match(unstageAllMerge.output, /Cannot unstage conflicted\/unmerged path/);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));
    assert.match(git(root, ["ls-files", "-u"]), /conflict\.txt/);

    const unstageConflict = await executeTool(
      "git_write",
      { action: "unstage", paths: ["conflict.txt"] },
      context,
    );
    assert.equal(unstageConflict.isError, true);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));
    assert.match(git(root, ["ls-files", "-u"]), /conflict\.txt/);

    // Unstaging a non-conflicted file during an active merge works and preserves MERGE_HEAD
    fs.writeFileSync(path.join(root, "clean.txt"), "clean-edited\n", "utf8");
    await executeTool("git_write", { action: "stage", paths: ["clean.txt"] }, context);
    const unstageClean = await executeTool(
      "git_write",
      { action: "unstage", paths: ["clean.txt"] },
      context,
    );
    assert.equal(unstageClean.isError, false, unstageClean.output);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));
    assert.match(git(root, ["ls-files", "-u"]), /conflict\.txt/);

    git(root, ["merge", "--abort"]);
    git(root, ["checkout", "--", "clean.txt"]);

    // 3. Subdirectory workspace cannot commit staged files outside its root and does not leak sibling paths
    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(root, "outside-secret.txt"), "outside\n", "utf8");
    fs.writeFileSync(path.join(subDir, "inside.txt"), "inside\n", "utf8");
    git(root, ["add", "outside-secret.txt", "sub/inside.txt"]);

    const subWorkspace = new Workspace(subDir);
    const subContext = contextFor(subWorkspace);

    const subCommit = await executeTool(
      "git_write",
      { action: "commit", message: "should fail" },
      subContext,
    );
    assert.equal(subCommit.isError, true);
    assert.match(subCommit.output, /outside the workspace scope/i);
    assert.doesNotMatch(subCommit.output, /outside-secret\.txt/);

    const subAmend = await executeTool(
      "git_write",
      { action: "commit", message: "should also fail", amend: true },
      subContext,
    );
    assert.equal(subAmend.isError, true);
    assert.match(subAmend.output, /outside the workspace scope/i);

    fs.writeFileSync(path.join(subDir, "inside.txt"), "inside-2\n", "utf8");
    const subStageSummary = await executeTool(
      "git_write",
      { action: "stage", paths: ["inside.txt"] },
      subContext,
    );
    assert.equal(subStageSummary.isError, false, subStageSummary.output);
    assert.doesNotMatch(subStageSummary.output, /outside-secret\.txt/);
    git(root, ["reset", "-q", "HEAD"]);
    fs.rmSync(path.join(root, "outside-secret.txt"));

    // 4. Private application storage is excluded from bulk staging and blocked on commit
    const privateDir = path.join(root, ".private-app-data");
    fs.mkdirSync(privateDir, { recursive: true });
    fs.writeFileSync(path.join(privateDir, "session.json"), '{"secret":true}\n', "utf8");
    const privateWorkspace = new Workspace(root, [], { privateDirectories: [privateDir] });
    const privateContext = contextFor(privateWorkspace);

    const stageWithPrivate = await executeTool(
      "git_write",
      { action: "stage", all: true },
      privateContext,
    );
    assert.equal(stageWithPrivate.isError, false, stageWithPrivate.output);
    assert.match(stageWithPrivate.output, /Excluded 1 private application path/);
    assert.doesNotMatch(git(root, ["diff", "--cached", "--name-only"]), /\.private-app-data/);

    // Manually staging a private file must block commit
    git(root, ["add", ".private-app-data/session.json"]);
    const commitPrivate = await executeTool(
      "git_write",
      { action: "commit", message: "blocked private" },
      privateContext,
    );
    assert.equal(commitPrivate.isError, true);
    assert.match(commitPrivate.output, /private application storage/i);
    git(root, ["reset", "-q", "HEAD"]);

    // 5. Inherited GIT_DIR / GIT_WORK_TREE cannot redirect git_write to another repository
    const prevGitDir = process.env.GIT_DIR;
    const prevGitWorkTree = process.env.GIT_WORK_TREE;
    try {
      process.env.GIT_DIR = path.join(otherRepo, ".git");
      process.env.GIT_WORK_TREE = otherRepo;
      const envStage = await executeTool(
        "git_write",
        { action: "stage", paths: ["sub/inside.txt"] },
        context,
      );
      assert.equal(envStage.isError, false, envStage.output);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevGitWorkTree;
    }
    assert.equal(git(otherRepo, ["diff", "--cached", "--name-only"]).trim(), "");
    assert.match(git(root, ["diff", "--cached", "--name-only"]), /sub\/inside\.txt/);
    git(root, ["reset", "-q", "HEAD"]);

    // 6. 350 long filenames stage and unstage in one call without ENAMETOOLONG
    const longDir = path.join(root, "long-batch");
    fs.mkdirSync(longDir, { recursive: true });
    const longPaths = [];
    for (let i = 0; i < 350; i++) {
      const name = `file-${String(i).padStart(3, "0")}-${"a".repeat(95)}.txt`;
      fs.writeFileSync(path.join(longDir, name), `${i}\n`, "utf8");
      longPaths.push(path.join("long-batch", name));
    }
    const stageMany = await executeTool("git_write", { action: "stage", paths: longPaths }, context);
    assert.equal(stageMany.isError, false, stageMany.output);
    const stagedCount = git(root, ["diff", "--cached", "--name-only"])
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean).length;
    assert.equal(stagedCount, 350);

    const unstageMany = await executeTool(
      "git_write",
      { action: "unstage", paths: longPaths },
      context,
    );
    assert.equal(unstageMany.isError, false, unstageMany.output);
    assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "");
  } finally {
    removeDir(root);
    removeDir(otherRepo);
  }
});

test("round-2 regressions: rename scope, file-to-dir private exclusion, already-staged deletion, private stat filtering, and short markers", async () => {
  const root = tempDir("git-write-r2");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);

    fs.writeFileSync(path.join(root, "outside.txt"), "same content for rename detection\n", "utf8");
    fs.writeFileSync(path.join(root, "app"), "tracked file named app\n", "utf8");
    fs.writeFileSync(path.join(root, "to-delete.txt"), "delete me\n", "utf8");
    fs.writeFileSync(path.join(root, "to-modify.txt"), "before\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "base"]);

    // 1. Rename from outside.txt -> sub/inside.txt must be blocked when committing from sub/
    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.renameSync(path.join(root, "outside.txt"), path.join(subDir, "inside.txt"));
    git(root, ["add", "-A"]);
    const subWorkspace = new Workspace(subDir);
    const subContext = contextFor(subWorkspace);
    const renameCommit = await executeTool(
      "git_write",
      { action: "commit", message: "should reject rename deleting outside.txt" },
      subContext,
    );
    assert.equal(renameCommit.isError, true);
    assert.match(renameCommit.output, /outside the workspace scope/i);
    git(root, ["reset", "--hard", "HEAD"]);

    // 2. Replacing tracked file `app` with dir `app/` containing private dir must NOT stage private file
    fs.rmSync(path.join(root, "app"));
    const appDir = path.join(root, "app");
    const protectedDir = path.join(appDir, "protected");
    fs.mkdirSync(protectedDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "public.txt"), "public\n", "utf8");
    fs.writeFileSync(path.join(protectedDir, "session.json"), '{"secret":1}\n', "utf8");

    const privateWorkspace = new Workspace(root, [], { privateDirectories: [protectedDir] });
    const privateContext = contextFor(privateWorkspace);
    const stageApp = await executeTool("git_write", { action: "stage", all: true }, privateContext);
    assert.equal(stageApp.isError, false, stageApp.output);
    const stagedAfterApp = git(root, ["diff", "--cached", "--name-only"]);
    assert.match(stagedAfterApp, /app\/public\.txt/);
    assert.doesNotMatch(stagedAfterApp, /protected\/session\.json/);

    // 3. Staged summary must not expose an already-staged private file
    git(root, ["add", "app/protected/session.json"]);
    fs.writeFileSync(path.join(root, "to-modify.txt"), "after-private-check\n", "utf8");
    const stagePublic = await executeTool(
      "git_write",
      { action: "stage", paths: ["to-modify.txt"] },
      privateContext,
    );
    assert.equal(stagePublic.isError, false, stagePublic.output);
    assert.doesNotMatch(stagePublic.output, /protected\/session\.json/);
    git(root, ["reset", "--hard", "HEAD"]);
    fs.rmSync(appDir, { recursive: true, force: true });

    // 4. Already-staged deletion + new working-tree modification must not break `stage all`
    git(root, ["rm", "-q", "to-delete.txt"]);
    fs.writeFileSync(path.join(root, "to-modify.txt"), "modified\n", "utf8");
    const workspace = new Workspace(root);
    const context = contextFor(workspace);
    const stageWithStagedDel = await executeTool("git_write", { action: "stage", all: true }, context);
    assert.equal(stageWithStagedDel.isError, false, stageWithStagedDel.output);
    assert.match(git(root, ["diff", "--cached", "--name-only"]), /to-modify\.txt/);

    // 5. Short conflict markers: 2-char conflict, bash `<<<` inside 7-char hunk, and 3-char custom `>>>` rejection
    const twoCharPath = path.join(root, "two-char.txt");
    fs.writeFileSync(twoCharPath, "top\n<< ours\na\n==\nb\n>> theirs\nbottom\n", "utf8");
    const inspectTwo = await executeTool("inspect_git", { action: "conflicts", path: "two-char.txt" }, context);
    assert.equal(inspectTwo.isError, false, inspectTwo.output);
    assert.match(inspectTwo.output, /1 conflict hunk/);
    const resolveTwo = await executeTool(
      "resolve_conflicts",
      { path: "two-char.txt", default_choice: "theirs" },
      context,
    );
    assert.equal(resolveTwo.isError, false, resolveTwo.output);
    assert.equal(fs.readFileSync(twoCharPath, "utf8"), "top\nb\nbottom\n");

    const bashHunkPath = path.join(root, "bash-hunk.sh");
    fs.writeFileSync(
      bashHunkPath,
      "<<<<<<< HEAD\ncat <<< 'hello'\n=======\ncat <<< 'world'\n>>>>>>> feat\n",
      "utf8",
    );
    const resolveBash = await executeTool(
      "resolve_conflicts",
      { path: "bash-hunk.sh", default_choice: "ours" },
      context,
    );
    assert.equal(resolveBash.isError, false, resolveBash.output);
    assert.equal(fs.readFileSync(bashHunkPath, "utf8"), "cat <<< 'hello'\n");

    const threeCharPath = path.join(root, "three-char.txt");
    fs.writeFileSync(threeCharPath, "<<< ours\na\n===\nb\n>>> theirs\n", "utf8");
    const rejectThreeCustom = await executeTool(
      "resolve_conflicts",
      { path: "three-char.txt", resolutions: [{ index: 1, choice: "custom", content: ">>> unresolved\n" }] },
      context,
    );
    assert.equal(rejectThreeCustom.isError, true);
    assert.match(rejectThreeCustom.output, /conflict marker/i);
  } finally {
    removeDir(root);
  }
});

test("conflict fingerprint detects stale edits and commit approval preview rechecks HEAD and index", async () => {
  const root = tempDir("git-expansions");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // 1. inspect_git returns a conflict fingerprint; matching fingerprint succeeds, stale fingerprint fails
    const conflictPath = path.join(root, "fp.txt");
    fs.writeFileSync(
      conflictPath,
      "top\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\nbottom\n",
      "utf8",
    );
    const inspected = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "fp.txt" },
      context,
    );
    assert.equal(inspected.isError, false, inspected.output);
    const fp = inspected.rawOutput?.fingerprint;
    assert.equal(typeof fp, "string");
    assert.match(fp, /^[0-9a-f]{24}$/);
    assert.match(inspected.output, new RegExp(`fingerprint: ${fp}`));

    // Invalid fingerprint format rejected
    assert.throws(
      () =>
        describeToolCall(
          "resolve_conflicts",
          { path: "fp.txt", default_choice: "ours", fingerprint: "not-hex" },
          workspace,
        ),
      ToolInputError,
    );

    // Mutate file after inspection -> stale fingerprint must be rejected without editing file
    const mutated = "changed-top\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\nbottom\n";
    fs.writeFileSync(conflictPath, mutated, "utf8");
    const staleResolve = await executeTool(
      "resolve_conflicts",
      { path: "fp.txt", default_choice: "ours", fingerprint: fp },
      context,
    );
    assert.equal(staleResolve.isError, true);
    assert.match(staleResolve.output, /fingerprint mismatch/i);
    assert.equal(fs.readFileSync(conflictPath, "utf8"), mutated);

    // Re-inspect and resolve with fresh fingerprint -> succeeds
    const reInspected = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "fp.txt" },
      context,
    );
    const freshFp = reInspected.rawOutput?.fingerprint;
    assert.notEqual(freshFp, fp);
    const okResolve = await executeTool(
      "resolve_conflicts",
      { path: "fp.txt", default_choice: "ours", fingerprint: freshFp },
      context,
    );
    assert.equal(okResolve.isError, false, okResolve.output);
    assert.equal(fs.readFileSync(conflictPath, "utf8"), "changed-top\nours\nbottom\n");

    // 2. Commit approval preview shows repo, branch, HEAD, staged paths, and rechecks HEAD + index
    fs.writeFileSync(path.join(root, "one.txt"), "one\n", "utf8");
    git(root, ["add", "one.txt"]);
    git(root, ["commit", "-m", "first commit"]);

    fs.writeFileSync(path.join(root, "two.txt"), "two\n", "utf8");
    git(root, ["add", "two.txt"]);

    const approval = await prepareGitCommitApproval(
      { action: "commit", message: "second commit" },
      context,
    );
    assert.equal(approval.snapshot.branch, "main");
    assert.ok(approval.snapshot.head);
    assert.deepEqual(approval.snapshot.stagedPaths, ["two.txt"]);
    const previewText = approval.preview[0]?.type === "content" ? approval.preview[0].content.text : "";
    assert.match(previewText, /Action: Create commit/);
    assert.match(previewText, /Branch: main/);
    assert.match(previewText, /first commit/);
    assert.match(previewText, /- two\.txt/);

    // Mutate staged index while awaiting approval -> commit must abort
    fs.writeFileSync(path.join(root, "three.txt"), "three\n", "utf8");
    git(root, ["add", "three.txt"]);
    const staleIndexCommit = await executeTool(
      "git_write",
      { action: "commit", message: "second commit" },
      { ...context, expectedGitCommitSnapshot: approval.snapshot },
    );
    assert.equal(staleIndexCommit.isError, true);
    assert.match(staleIndexCommit.output, /branch, HEAD, merge state, or staged index changed/i);

    // Refresh approval and verify HEAD change while awaiting approval also aborts
    const approval2 = await prepareGitCommitApproval(
      { action: "commit", message: "amended commit", amend: true },
      context,
    );
    const amendPreview = approval2.preview[0]?.type === "content" ? approval2.preview[0].content.text : "";
    assert.match(amendPreview, /Action: Amend HEAD commit/);

    // Advance HEAD behind its back
    git(root, ["commit", "--allow-empty", "-m", "concurrent commit"]);
    const staleHeadCommit = await executeTool(
      "git_write",
      { action: "commit", message: "amended commit", amend: true },
      { ...context, expectedGitCommitSnapshot: approval2.snapshot },
    );
    assert.equal(staleHeadCommit.isError, true);
    assert.match(staleHeadCommit.output, /branch, HEAD, merge state, or staged index changed/i);

    // Fresh approval with unchanged HEAD and index succeeds
    fs.writeFileSync(path.join(root, "four.txt"), "four\n", "utf8");
    git(root, ["add", "four.txt"]);
    const approval3 = await prepareGitCommitApproval(
      { action: "commit", message: "clean commit" },
      context,
    );
    const okCommit = await executeTool(
      "git_write",
      { action: "commit", message: "clean commit" },
      { ...context, expectedGitCommitSnapshot: approval3.snapshot },
    );
    assert.equal(okCommit.isError, false, okCommit.output);
    assert.equal(git(root, ["log", "-1", "--pretty=%s"]).trim(), "clean commit");
  } finally {
    removeDir(root);
  }
});

test("approval binds branch and merge state, stage handles edited staged rename and private-only replacement dir, and 2-char hunk refuses leftover marker", async () => {
  const root = tempDir("git-expansions-r3");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);

    fs.writeFileSync(path.join(root, "base.txt"), "base\n", "utf8");
    fs.writeFileSync(path.join(root, "rename-me.txt"), "rename content\n", "utf8");
    fs.writeFileSync(path.join(root, "solo-app"), "tracked file\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // 1. Branch switch at identical HEAD aborts an approved commit
    fs.writeFileSync(path.join(root, "base.txt"), "base-2\n", "utf8");
    git(root, ["add", "base.txt"]);
    const approval = await prepareGitCommitApproval(
      { action: "commit", message: "on main" },
      context,
    );
    git(root, ["checkout", "-b", "other-branch"]);
    const wrongBranch = await executeTool(
      "git_write",
      { action: "commit", message: "on main" },
      { ...context, expectedGitCommitSnapshot: approval.snapshot },
    );
    assert.equal(wrongBranch.isError, true);
    assert.match(wrongBranch.output, /branch, HEAD, merge state, or staged index changed/i);
    git(root, ["checkout", "main"]);
    git(root, ["reset", "-q", "HEAD"]);
    git(root, ["checkout", "--", "base.txt"]);

    // 2. Edited staged rename succeeds with `stage all`
    git(root, ["mv", "rename-me.txt", "renamed.txt"]);
    fs.writeFileSync(path.join(root, "renamed.txt"), "rename content edited\n", "utf8");
    const stageRenamed = await executeTool("git_write", { action: "stage", all: true }, context);
    assert.equal(stageRenamed.isError, false, stageRenamed.output);
    assert.match(git(root, ["diff", "--cached", "--name-only"]), /renamed\.txt/);
    git(root, ["reset", "--hard", "HEAD"]);

    // 3. Tracked file replaced by a directory containing ONLY private storage stages the deletion without staging private files
    fs.rmSync(path.join(root, "solo-app"));
    const soloAppDir = path.join(root, "solo-app");
    const privateSub = path.join(soloAppDir, "private");
    fs.mkdirSync(privateSub, { recursive: true });
    fs.writeFileSync(path.join(privateSub, "secret.json"), "{}\n", "utf8");
    const privWs = new Workspace(root, [], { privateDirectories: [privateSub] });
    const privCtx = contextFor(privWs);
    const stageSoloDel = await executeTool("git_write", { action: "stage", all: true }, privCtx);
    assert.equal(stageSoloDel.isError, false, stageSoloDel.output);
    const stagedSolo = git(root, ["diff", "--cached", "--name-status"]);
    assert.match(stagedSolo, /^D\tsolo-app/m);
    assert.doesNotMatch(stagedSolo, /secret\.json/);

    // 4. Short 2-char conflicts: `cat << EOF` above and `<<<` inside resolve cleanly; nested same-width `<<` (even with literal HEAD line) is rejected
    const heredocTwoPath = path.join(root, "heredoc-2char.txt");
    fs.writeFileSync(
      heredocTwoPath,
      "cat << EOF\nhello\nEOF\n<< HEAD\n<<< 'here-string'\n==\ntheirs\n>> feat\n",
      "utf8",
    );
    const heredocTwoRes = await executeTool(
      "resolve_conflicts",
      { path: "heredoc-2char.txt", default_choice: "ours" },
      context,
    );
    assert.equal(heredocTwoRes.isError, false, heredocTwoRes.output);
    assert.equal(
      fs.readFileSync(heredocTwoPath, "utf8"),
      "cat << EOF\nhello\nEOF\n<<< 'here-string'\n",
    );

    const insideHeredocPath = path.join(root, "inside-heredoc-2char.txt");
    const insideHeredocContent = "<< HEAD\nHEAD\n<< EOF\nhello\nEOF\n==\ntheirs\n>> feat\n";
    fs.writeFileSync(insideHeredocPath, insideHeredocContent, "utf8");
    const insideHeredocRes = await executeTool(
      "resolve_conflicts",
      { path: "inside-heredoc-2char.txt", default_choice: "theirs" },
      context,
    );
    assert.equal(insideHeredocRes.isError, true);
    assert.match(insideHeredocRes.output, /unclosed conflict/i);
    assert.equal(fs.readFileSync(insideHeredocPath, "utf8"), insideHeredocContent);

    // 5. Linear-time conflict scanning on a 100 KB+ file with thousands of `<<` lines and no conflicts
    const manyOpensPath = path.join(root, "many-opens.txt");
    fs.writeFileSync(manyOpensPath, "<< item\n".repeat(16_000), "utf8");
    const startedAt = performance.now();
    const manyOpensRes = await executeTool(
      "inspect_git",
      { action: "conflicts", path: "many-opens.txt" },
      context,
    );
    const elapsedMs = performance.now() - startedAt;
    assert.equal(manyOpensRes.isError, false, manyOpensRes.output);
    assert.match(manyOpensRes.output, /No conflict markers found/);
    assert.ok(elapsedMs < 500, `Expected linear-time scan (<500ms), took ${Math.round(elapsedMs)}ms`);
  } finally {
    removeDir(root);
  }
});

test("git_write supports continue/abort/skip, non-text resolve_conflict, tracked_only staging, allow_empty commits, and author preview", async () => {
  const root = tempDir("git-write-extended");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);

    fs.writeFileSync(path.join(root, "tracked.txt"), "v1\n", "utf8");
    fs.writeFileSync(path.join(root, "del-mod.txt"), "original\n", "utf8");
    fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "initial"]);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // 1. tracked_only staging skips untracked files
    fs.writeFileSync(path.join(root, "tracked.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(root, "untracked.txt"), "brand new\n", "utf8");
    const stageTracked = await executeTool(
      "git_write",
      { action: "stage", all: true, tracked_only: true },
      context,
    );
    assert.equal(stageTracked.isError, false, stageTracked.output);
    const stagedTracked = git(root, ["diff", "--cached", "--name-only"]).trim();
    assert.equal(stagedTracked, "tracked.txt");
    git(root, ["reset", "-q", "HEAD"]);
    git(root, ["checkout", "--", "tracked.txt"]);
    fs.rmSync(path.join(root, "untracked.txt"));

    // 2. allow_empty commit + Author in approval preview
    const emptyApproval = await prepareGitCommitApproval(
      { action: "commit", message: "chore: empty marker commit", allow_empty: true },
      context,
    );
    const emptyPreview = emptyApproval.preview[0]?.type === "content" ? emptyApproval.preview[0].content.text : "";
    assert.match(emptyPreview, /allow empty/i);
    assert.match(emptyPreview, /Author: Test User <test@example\.com>/);
    const emptyCommit = await executeTool(
      "git_write",
      { action: "commit", message: "chore: empty marker commit", allow_empty: true },
      { ...context, expectedGitCommitSnapshot: emptyApproval.snapshot },
    );
    assert.equal(emptyCommit.isError, false, emptyCommit.output);
    assert.equal(git(root, ["log", "-1", "--pretty=%s"]).trim(), "chore: empty marker commit");

    // 3. continue/abort fail cleanly when no operation is in progress
    const noOp = await executeTool("git_write", { action: "continue" }, context);
    assert.equal(noOp.isError, true);
    assert.match(noOp.output, /No merge, rebase, cherry-pick, revert, or am operation is in progress/);

    // 4. Create delete/modify + binary merge conflict
    git(root, ["checkout", "-b", "branch-b"]);
    fs.writeFileSync(path.join(root, "del-mod.txt"), "modified on branch-b\n", "utf8");
    fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x00, 0x09, 0x09]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "branch-b changes"]);

    git(root, ["checkout", "main"]);
    git(root, ["rm", "-q", "del-mod.txt"]);
    fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0x00, 0x05, 0x05]));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "main deletes del-mod and updates bin"]);

    git(root, ["merge", "branch-b"], true);

    // inspect_git conflicts reports conflict kinds and handles binary & missing/delete-modify files without crashing
    const listConflicts = await executeTool("inspect_git", { action: "conflicts" }, context);
    assert.equal(listConflicts.isError, false, listConflicts.output);
    assert.match(listConflicts.output, /del-mod\.txt \(deleted by us\)/);
    assert.match(listConflicts.output, /bin\.dat \(both modified\)/);

    const inspectBin = await executeTool("inspect_git", { action: "conflicts", path: "bin.dat" }, context);
    assert.equal(inspectBin.isError, false, inspectBin.output);
    assert.match(inspectBin.output, /resolve_conflict/);

    // skip on merge is rejected cleanly
    const skipMerge = await executeTool("git_write", { action: "skip" }, context);
    assert.equal(skipMerge.isError, true);
    assert.match(skipMerge.output, /not supported for a merge/);

    // resolve_conflict resolves delete/modify (ours -> delete) and binary (theirs -> 00 09 09)
    const resolveDel = await executeTool(
      "git_write",
      { action: "resolve_conflict", path: "del-mod.txt", choice: "ours" },
      context,
    );
    assert.equal(resolveDel.isError, false, resolveDel.output);
    assert.equal(fs.existsSync(path.join(root, "del-mod.txt")), false);

    const resolveBin = await executeTool(
      "git_write",
      { action: "resolve_conflict", path: "bin.dat", choice: "theirs" },
      context,
    );
    assert.equal(resolveBin.isError, false, resolveBin.output);
    assert.deepEqual(fs.readFileSync(path.join(root, "bin.dat")), Buffer.from([0x00, 0x09, 0x09]));

    // git_write continue finishes the merge without dropping to shell
    const contMerge = await executeTool("git_write", { action: "continue" }, context);
    assert.equal(contMerge.isError, false, contMerge.output);
    assert.equal(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")), false);
    assert.equal(git(root, ["status", "--short"]).trim(), "");

    // 5. git_write abort aborts an in-progress merge cleanly, and subdirectory workspace cannot abort/continue parent merge
    git(root, ["checkout", "-b", "branch-c", "HEAD~1"]);
    fs.writeFileSync(path.join(root, "tracked.txt"), "branch-c\n", "utf8");
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "-m", "branch-c"]);

    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "tracked.txt"), "main-conflict\n", "utf8");
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "-m", "main-conflict"]);

    const subDir = path.join(root, "sub");
    fs.mkdirSync(subDir, { recursive: true });
    const subContext = contextFor(new Workspace(subDir));

    git(root, ["merge", "branch-c"], true);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));

    const subAbort = await executeTool("git_write", { action: "abort" }, subContext);
    assert.equal(subAbort.isError, true);
    assert.match(subAbort.output, /requires the repository root to be inside the workspace/i);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));

    const subContinue = await executeTool("git_write", { action: "continue" }, subContext);
    assert.equal(subContinue.isError, true);
    assert.match(subContinue.output, /requires the repository root to be inside the workspace/i);

    const abortMerge = await executeTool("git_write", { action: "abort" }, context);
    assert.equal(abortMerge.isError, false, abortMerge.output);
    assert.equal(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")), false);

    // 6. Amend preview shows original commit author even after user.name changes
    git(root, ["config", "user.name", "Different User"]);
    git(root, ["config", "user.email", "different@example.com"]);
    const amendAuthorApproval = await prepareGitCommitApproval(
      { action: "commit", message: "amend author check", amend: true },
      context,
    );
    const amendAuthorText =
      amendAuthorApproval.preview[0]?.type === "content" ? amendAuthorApproval.preview[0].content.text : "";
    assert.match(amendAuthorText, /Author: Test User <test@example\.com>/);

    // 7. resolve_conflicts schema explicitly mentions staging afterward
    const resolveDef = TOOL_DEFINITIONS.find((t) => t.function.name === "resolve_conflicts");
    assert.match(resolveDef?.function.description ?? "", /without staging it/i);
  } finally {
    removeDir(root);
  }
});

test("prepareGitWriteApproval previews resolve_conflict, continue, and abort and rejects stale state", async () => {
  const root = tempDir("git-write-previews");
  try {
    git(root, ["init", "-b", "main"]);
    git(root, ["config", "user.name", "Test User"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "core.autocrlf", "false"]);

    fs.writeFileSync(path.join(root, "file.txt"), "base\n", "utf8");
    git(root, ["add", "file.txt"]);
    git(root, ["commit", "-m", "base"]);

    git(root, ["checkout", "-b", "feat"]);
    fs.writeFileSync(path.join(root, "file.txt"), "feat\n", "utf8");
    git(root, ["add", "file.txt"]);
    git(root, ["commit", "-m", "feat"]);

    git(root, ["checkout", "main"]);
    fs.writeFileSync(path.join(root, "file.txt"), "main\n", "utf8");
    git(root, ["add", "file.txt"]);
    git(root, ["commit", "-m", "main"]);

    git(root, ["merge", "feat"], true);

    const workspace = new Workspace(root);
    const context = contextFor(workspace);

    // 1. resolve_conflict preview describes effect and rejects if working-tree file is edited while awaiting approval
    const resolvePrev = await prepareGitWriteApproval(
      { action: "resolve_conflict", path: "file.txt", choice: "theirs" },
      context,
    );
    const resolveText = resolvePrev.preview[0]?.type === "content" ? resolvePrev.preview[0].content.text : "";
    assert.match(resolveText, /Action: Resolve conflict \(theirs\)/);
    assert.match(resolveText, /Conflict: both modified/);
    assert.match(resolveText, /Overwrites file\.txt on disk/);

    // 2. abort preview lists affected conflicted path and rejects if working-tree file is edited while awaiting approval
    const abortPrev = await prepareGitWriteApproval({ action: "abort" }, context);
    const abortText = abortPrev.preview[0]?.type === "content" ? abortPrev.preview[0].content.text : "";
    assert.match(abortText, /Action: Abort merge/);
    assert.match(abortText, /- file\.txt/);

    const origFileContent = fs.readFileSync(path.join(root, "file.txt"), "utf8");
    fs.writeFileSync(path.join(root, "file.txt"), "manual edit after preview\n", "utf8");

    const staleResolveEdit = await executeTool(
      "git_write",
      { action: "resolve_conflict", path: "file.txt", choice: "theirs" },
      { ...context, expectedGitCommitSnapshot: resolvePrev.snapshot },
    );
    assert.equal(staleResolveEdit.isError, true);
    assert.match(staleResolveEdit.output, /changed while awaiting approval/i);
    assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "manual edit after preview\n");

    const staleAbortEdit = await executeTool(
      "git_write",
      { action: "abort" },
      { ...context, expectedGitCommitSnapshot: abortPrev.snapshot },
    );
    assert.equal(staleAbortEdit.isError, true);
    assert.match(staleAbortEdit.output, /changed while awaiting approval/i);
    assert.equal(fs.readFileSync(path.join(root, "file.txt"), "utf8"), "manual edit after preview\n");

    fs.writeFileSync(path.join(root, "file.txt"), origFileContent, "utf8");

    // Resolve and stage file.txt with fresh snapshot -> abort preview is now stale and must abort before touching repo
    const resolveFresh = await prepareGitWriteApproval(
      { action: "resolve_conflict", path: "file.txt", choice: "theirs" },
      context,
    );
    const resolved = await executeTool(
      "git_write",
      { action: "resolve_conflict", path: "file.txt", choice: "theirs" },
      { ...context, expectedGitCommitSnapshot: resolveFresh.snapshot },
    );
    assert.equal(resolved.isError, false, resolved.output);

    const staleAbort = await executeTool(
      "git_write",
      { action: "abort" },
      { ...context, expectedGitCommitSnapshot: abortPrev.snapshot },
    );
    assert.equal(staleAbort.isError, true);
    assert.match(staleAbort.output, /changed while awaiting approval/i);
    assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")));

    // 3. continue preview shows staged file and succeeds with fresh snapshot
    const contPrev = await prepareGitWriteApproval({ action: "continue" }, context);
    const contText = contPrev.preview[0]?.type === "content" ? contPrev.preview[0].content.text : "";
    assert.match(contText, /Action: Continue merge/);
    assert.match(contText, /- file\.txt/);

    const contOk = await executeTool(
      "git_write",
      { action: "continue" },
      { ...context, expectedGitCommitSnapshot: contPrev.snapshot },
    );
    assert.equal(contOk.isError, false, contOk.output);
    assert.equal(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")), false);
  } finally {
    removeDir(root);
  }
});
