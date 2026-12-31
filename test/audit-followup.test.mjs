import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { spawnSync } from "node:child_process";
import { PNG } from "pngjs";

import { HarnessCore } from "../dist/agent.js";
import { MAX_TIMER_DELAY_MS, loadConfig } from "../dist/config.js";
import { startConfigUiServer } from "../dist/configUi.js";
import { loadHookDefinitionsFromFiles } from "../dist/extensibility.js";
import { compilePathGlob } from "../dist/gitignore.js";
import { McpManager } from "../dist/mcp.js";
import { SessionAttachmentLimitError, SessionStore } from "../dist/sessionStore.js";
import { executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pocket-followup-"));
const removeDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const context = (root) => ({ workspace: new Workspace(root), config: { shellTimeoutMs: 5000, allowLocalWebRequests: true }, signal: new AbortController().signal });

function continuationInput(output) {
  const match = /To continue, call read_file with (\{[^\n]*\})\./u.exec(output);
  assert.ok(match, "expected a complete continuation call");
  const args = JSON.parse(match[1]);
  assert.deepEqual(Object.keys(args).sort(), ["cursor", "path"]);
  return args;
}

test("glob matching is bounded and handles Windows casing and in-root dot-dot names", async () => {
  const root = tempDir();
  try {
    const hostile = "*a".repeat(18) + "b";
    fs.writeFileSync(path.join(root, "a".repeat(120)), "needle");
    fs.mkdirSync(path.join(root, "..notes"));
    fs.writeFileSync(path.join(root, "..notes", "file.txt"), "needle");
    fs.writeFileSync(path.join(root, ".gitignore"), `${hostile}\n`);
    const code = `import { executeTool } from ${JSON.stringify(new URL("../dist/tools.js", import.meta.url).href)};
      import { Workspace } from ${JSON.stringify(new URL("../dist/workspace.js", import.meta.url).href)};
      const ctx={workspace:new Workspace(${JSON.stringify(root)}),config:{},signal:new AbortController().signal};
      const result=await executeTool('glob',{pattern:${JSON.stringify(hostile)}},ctx);
      console.log(JSON.stringify(result));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 0, child.stderr || String(child.error));
    assert.deepEqual(JSON.parse(child.stdout).rawOutput.files, []);
    for (const [pattern, value, expected] of [
      ["**/*.ts", "src/nested/a.ts", true], ["**/*.ts", "a.ts", true],
      ["src/{a,b}.ts", "src/b.ts", true], ["[!a]*.txt", "beta.txt", true],
      ["a/*.ts", "a/b/c.ts", false], ["*.txt", "😀.txt", true],
    ]) assert.equal(compilePathGlob(pattern).test(value), expected, `${pattern} / ${value}`);
    const rootCase = process.platform === "win32" ? root.toLowerCase() : root;
    const ctx = context(root);
    const nested = path.join(rootCase, "..notes");
    const glob = await executeTool("glob", { path: nested, pattern: "*.txt" }, ctx);
    assert.equal(glob.isError, false, glob.output);
    assert.equal(glob.rawOutput.files.length, 1);
    const search = await executeTool("search_files", { path: nested, pattern: "needle" }, ctx);
    assert.equal(search.isError, false, search.output);
    assert.equal(search.rawOutput.matches, 1);
    const file = await executeTool("glob", { path: path.join(nested, "file.txt"), pattern: "*.txt" }, ctx);
    assert.equal(file.rawOutput.files.length, 1);
  } finally { removeDir(root); }
});

test("read_file stops at a byte limit without claiming an unscanned offset is past EOF", async () => {
  const root = tempDir();
  try {
    fs.writeFileSync(path.join(root, "huge.log"), Buffer.alloc(9 * 1024 * 1024, 97));
    const first = await executeTool("read_file", { path: "huge.log", limit: 1 }, context(root));
    assert.equal(first.isError, false);
    assert.equal(first.rawOutput.stopReason, "output_limit");
    assert.ok(first.rawOutput.bytesScanned <= 8 * 1024 * 1024);
    assert.equal(first.rawOutput.linesTruncated, true);
    assert.match(first.output, /line continues; use the cursor to read more/);
    assert.equal(continuationInput(first.output).cursor, first.rawOutput.nextCursor);
    const missing = await executeTool("read_file", { path: "huge.log", offset: 500 }, context(root));
    assert.match(missing.output, /before reaching line 500/);
    assert.doesNotMatch(missing.output, /past the end/);
    const seek = await executeTool("read_file", { path: "huge.log", offset: 500, cursor: missing.rawOutput.nextCursor }, context(root));
    assert.match(seek.output, /past the end/);
    const crossing = Buffer.concat([Buffer.alloc(8 * 1024 * 1024 - 1, 97), Buffer.from("€\r\nTARGET")]);
    fs.writeFileSync(path.join(root, "crossing.log"), crossing);
    const page = await executeTool("read_file", { path: "crossing.log", limit: 2 }, context(root));
    const toLine = await executeTool("read_file", { path: "crossing.log", offset: 2 }, context(root));
    assert.equal(toLine.rawOutput.bytesScanned, 8 * 1024 * 1024);
    assert.equal(toLine.rawOutput.stopReason, "scan_limit");
    const found = await executeTool("read_file", { path: "crossing.log", cursor: toLine.rawOutput.nextCursor }, context(root));
    assert.match(found.output, /2 \| TARGET/);
    fs.writeFileSync(path.join(root, "crlf.log"), Buffer.concat([Buffer.alloc(8 * 1024 * 1024 - 1, 97), Buffer.from("\r\nSECOND")]));
    const beforeCrlf = await executeTool("read_file", { path: "crlf.log", offset: 2, limit: 1 }, context(root));
    const afterCrlf = await executeTool("read_file", { path: "crlf.log", cursor: beforeCrlf.rawOutput.nextCursor }, context(root));
    assert.match(afterCrlf.output, /2 \| SECOND/);
    fs.appendFileSync(path.join(root, "crossing.log"), "changed");
    const stale = await executeTool("read_file", { path: "crossing.log", cursor: page.rawOutput.nextCursor }, context(root));
    assert.equal(stale.isError, true);
    assert.match(stale.output, /file changed/);
    assert.match(stale.output, /Restart without a cursor/);
  } finally { removeDir(root); }
});

test("read_file does not offer a cursor after completing the requested line at the scan limit", async () => {
  const root = tempDir();
  try {
    for (const line of ["", "Z"]) {
      for (const suffix of ["\nNEXT", "NEXT"]) {
        const prefix = Buffer.alloc(8 * 1024 * 1024 - 2 - line.length, 97);
        fs.writeFileSync(path.join(root, "end-at-limit.log"), Buffer.concat([prefix, Buffer.from(`\n${line}\r${suffix}`)]));
        const result = await executeTool("read_file", { path: "end-at-limit.log", offset: 2, limit: 1 }, context(root));
        assert.equal(result.isError, false, result.output);
        assert.match(result.output, new RegExp(`2 \\| ${line}(?:\\n|$)`));
        assert.equal(result.rawOutput.endLine, 2);
        assert.equal(result.rawOutput.nextCursor, undefined);
        assert.doesNotMatch(result.output, /To continue, call read_file/);
      }
    }
  } finally { removeDir(root); }
});

test("read_file does not assume a line continues past the byte scan limit", async () => {
  const root = tempDir();
  try {
    const ctx = context(root);
    for (const [suffix, remainder] of [["\nTHIRD", ""], ["\r\nTHIRD", ""], ["MORE\nTHIRD", "MORE"]]) {
      const bytes = Buffer.concat([Buffer.alloc(8 * 1024 * 1024 - 3, 97), Buffer.from(`\nab${suffix}`)]);
      fs.writeFileSync(path.join(root, "boundary.log"), bytes);
      const first = await executeTool("read_file", { path: "boundary.log", offset: 2, limit: 2 }, ctx);
      assert.equal(first.isError, false, first.output);
      assert.equal(first.rawOutput.stopReason, "scan_limit");
      assert.match(first.output, /2 \| ab … \(line may continue; use the cursor to read more\)/);
      const next = await executeTool("read_file", continuationInput(first.output), ctx);
      assert.equal(next.isError, false, next.output);
      assert.ok(next.output.split("\n").includes(`2 | ${remainder}`));
      assert.match(next.output, /3 \| THIRD/);
    }
  } finally { removeDir(root); }
});

test("read_file supplies a usable continuation call for escaped and unusually long paths", async () => {
  const root = tempDir();
  try {
    const directory = process.platform === "win32" ? "folder with spaces" : 'folder with "quotes"';
    fs.mkdirSync(path.join(root, directory));
    const relativePath = path.join(directory, "file name.txt");
    const contents = "α😀xy".repeat(30_000);
    fs.writeFileSync(path.join(root, relativePath), `${contents}\nnot requested`);
    const ctx = context(root);
    let result = await executeTool("read_file", { path: relativePath, offset: 1, limit: 1 }, ctx);
    let text = "";
    let pages = 0;
    do {
      assert.equal(result.isError, false, result.output);
      assert.ok(result.output.length <= 48_000);
      const line = result.output.split("\n").find((row) => /^\s*1 \| /u.test(row));
      assert.ok(line);
      text += line.replace(/^\s*1 \| /u, "").replace(/ … \(line continues; use the cursor to read more\)$/u, "");
      const cursor = result.rawOutput.nextCursor;
      if (cursor === undefined) break;
      const args = continuationInput(result.output);
      assert.equal(args.cursor, cursor);
      assert.equal(ctx.workspace.resolve(args.path), ctx.workspace.resolve(relativePath));
      result = await executeTool("read_file", args, ctx);
      assert.ok(++pages < 10, "continuations must make progress");
    } while (true);
    assert.ok(pages > 0);
    assert.equal(text, contents);
    assert.doesNotMatch(result.output, /not requested/);

    const aliasName = "a much longer link to the folder";
    let hasAlias = false;
    try {
      fs.symlinkSync(path.join(root, directory), path.join(root, aliasName), process.platform === "win32" ? "junction" : "dir");
      hasAlias = true;
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(error.code)) throw error;
    }
    if (hasAlias) {
      const aliasPath = path.join(aliasName, "file name.txt");
      const aliasResult = await executeTool("read_file", { path: aliasPath, limit: 1 }, ctx);
      assert.equal(aliasResult.isError, false, aliasResult.output);
      const aliasArgs = continuationInput(aliasResult.output);
      assert.equal(aliasArgs.path, aliasPath);
      assert.equal((await executeTool("read_file", aliasArgs, ctx)).isError, false);
    }

    const longSpelling = (`.${path.sep}`).repeat(25_000) + relativePath;
    const longResult = await executeTool("read_file", { path: longSpelling, limit: 1 }, ctx);
    assert.equal(longResult.isError, false, longResult.output);
    assert.ok(longResult.output.length <= 48_000);
    const compactArgs = continuationInput(longResult.output);
    assert.equal(ctx.workspace.resolve(compactArgs.path), ctx.workspace.resolve(relativePath));
    assert.ok(compactArgs.path.length < longSpelling.length);
    assert.equal((await executeTool("read_file", compactArgs, ctx)).isError, false);
  } finally { removeDir(root); }
});

test("read_file distinguishes invalid cursors from cursors for changed files", async () => {
  const root = tempDir();
  try {
    const original = path.join(root, "original.txt");
    fs.writeFileSync(original, "x".repeat(100_000));
    fs.writeFileSync(path.join(root, "other.txt"), "x".repeat(100_000));
    const ctx = context(root);
    const first = await executeTool("read_file", { path: "original.txt", limit: 1 }, ctx);
    const cursor = first.rawOutput.nextCursor;
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const badPosition = Buffer.from(JSON.stringify({ ...decoded, position: 0 })).toString("base64url");
    for (const invalid of ["not-a-valid-cursor!", badPosition]) {
      const result = await executeTool("read_file", { path: "original.txt", cursor: invalid }, ctx);
      assert.equal(result.isError, true);
      assert.match(result.output, /Invalid read_file cursor/);
      assert.match(result.output, /Copy the complete cursor/);
      assert.match(result.output, /restart without a cursor/i);
      assert.doesNotMatch(result.output, /file changed/);
    }
    const wrongFile = await executeTool("read_file", { path: "other.txt", cursor }, ctx);
    assert.equal(wrongFile.isError, true);
    assert.match(wrongFile.output, /does not match this file/);
    assert.match(wrongFile.output, /retry the cursor with the original path/i);
    const correctedPath = await executeTool("read_file", { path: "original.txt", cursor }, ctx);
    assert.equal(correctedPath.isError, false, correctedPath.output);

    fs.writeFileSync(original, "shorter");
    const changed = await executeTool("read_file", { path: "original.txt", cursor }, ctx);
    assert.equal(changed.isError, true);
    assert.match(changed.output, /file changed/);
    assert.match(changed.output, /restart without a cursor/i);
  } finally { removeDir(root); }
});

test("read_file resumes after exactly the returned text across Unicode and line boundaries", async () => {
  const root = tempDir();
  try {
    const firstLine = "α😀Zé".repeat(28_000);
    const thirdLine = "second🙂".repeat(9_000);
    fs.writeFileSync(path.join(root, "pages.txt"), `${firstLine}\r\n\r\n${thirdLine}\rOUTSIDE`);
    const fragments = new Map();
    let cursor;
    let pages = 0;
    do {
      const args = cursor === undefined ? { path: "pages.txt", offset: 1, limit: 3 } : { path: "pages.txt", cursor };
      const result = await executeTool("read_file", args, context(root));
      assert.equal(result.isError, false, result.output);
      assert.ok(result.output.length <= 48_000);
      for (const row of result.output.split("\n").slice(1)) {
        const match = /^\s*(\d+) \| (.*)$/u.exec(row);
        if (match === null) continue;
        const number = Number(match[1]);
        assert.ok(number <= 3, "continuation must preserve the original line limit");
        const text = match[2].replace(/ … \(line continues; use the cursor to read more\)$/u, "");
        assert.equal(Buffer.from(text, "utf8").toString("utf8"), text, "no split Unicode characters");
        fragments.set(number, (fragments.get(number) ?? "") + text);
      }
      cursor = result.rawOutput.nextCursor;
      if (cursor !== undefined) {
        assert.match(result.output, /output limit reached/);
        assert.equal(continuationInput(result.output).cursor, cursor);
        const token = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        assert.equal(token.target, 1);
        assert.equal(token.limit, 3);
        if (token.lines === 0) assert.equal(token.position, Buffer.byteLength(fragments.get(1) ?? "", "utf8"));
      }
      assert.ok(++pages < 20, "each manual continuation must make progress");
    } while (cursor !== undefined);
    assert.ok(pages > 1);
    assert.equal(fragments.get(1), firstLine);
    assert.equal(fragments.get(2), "");
    assert.equal(fragments.get(3), thirdLine);
    assert.equal(fragments.has(4), false);
  } finally { removeDir(root); }
});

test("read_file continues correctly when a page ends near a line break", async () => {
  const root = tempDir();
  try {
    fs.writeFileSync(path.join(root, "edges.txt"), "x".repeat(100_000));
    const probe = await executeTool("read_file", { path: "edges.txt", limit: 3 }, context(root));
    assert.equal(probe.isError, false, probe.output);
    const probeLine = probe.output.split("\n").find((row) => /^\s*1 \| /u.test(row));
    assert.ok(probeLine);
    const boundary = probeLine.replace(/^\s*1 \| /u, "").replace(/ … \(line continues; use the cursor to read more\)$/u, "").length;
    assert.ok(boundary > 2);
    for (const separator of ["\n", "\r", "\r\n"]) {
      for (let length = boundary - 2; length <= boundary + 2; length++) {
        const expected = ["x".repeat(length), "", "y".repeat(50_000)];
        fs.writeFileSync(path.join(root, "edges.txt"), [...expected, "outside"].join(separator));
        const actual = new Map();
        let cursor;
        let pages = 0;
        do {
          const args = cursor === undefined ? { path: "edges.txt", limit: 3 } : { path: "edges.txt", cursor };
          const result = await executeTool("read_file", args, context(root));
          assert.equal(result.isError, false, result.output);
          assert.ok(result.output.length <= 48_000);
          for (const row of result.output.split("\n").slice(1)) {
            const match = /^\s*(\d+) \| (.*)$/u.exec(row);
            if (match === null) continue;
            const line = Number(match[1]);
            assert.ok(line <= expected.length);
            const text = match[2].replace(/ … \(line continues; use the cursor to read more\)$/u, "");
            actual.set(line, (actual.get(line) ?? "") + text);
          }
          cursor = result.rawOutput.nextCursor;
          assert.ok(++pages <= 4, "continuations must make progress");
        } while (cursor !== undefined);
        assert.deepEqual([...actual.values()], expected, `length ${length}, separator ${JSON.stringify(separator)}`);
      }
    }
  } finally { removeDir(root); }
});

test("read_file preserves malformed UTF-8 and rejects cursors without saved range", async () => {
  const root = tempDir();
  try {
    const part = Buffer.from([0xf0, 0x9f, 0x92, 0xa9, 0xe1, 0x80, 0x41, 0xc2, 0xc2, 0xa2, 0xed, 0xa0, 0x80, 0xe0, 0x80, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xfe, 0xff]);
    const source = Buffer.concat(Array.from({ length: 9_000 }, () => part));
    fs.writeFileSync(path.join(root, "invalid.txt"), source);
    let cursor;
    let rendered = "";
    let pages = 0;
    do {
      const result = await executeTool("read_file", cursor === undefined ? { path: "invalid.txt", offset: 1, limit: 1 } : { path: "invalid.txt", cursor }, context(root));
      assert.equal(result.isError, false, result.output);
      const line = result.output.split("\n").find((row) => /^\s*1 \| /u.test(row));
      assert.ok(line);
      rendered += line.replace(/^\s*1 \| /u, "").replace(/ … \(line continues; use the cursor to read more\)$/u, "");
      cursor = result.rawOutput.nextCursor;
      if (cursor !== undefined && pages === 0) {
        const missingRange = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        delete missingRange.target;
        delete missingRange.limit;
        const badCursor = Buffer.from(JSON.stringify(missingRange)).toString("base64url");
        const rejected = await executeTool("read_file", { path: "invalid.txt", offset: 1, limit: 1, cursor: badCursor }, context(root));
        assert.equal(rejected.isError, true);
        assert.match(rejected.output, /Invalid read_file cursor/);
      }
      assert.ok(++pages < 20);
    } while (cursor !== undefined);
    assert.equal(rendered, source.toString("utf8"));
  } finally { removeDir(root); }
});

test("read_file preserves unknown-encoding metadata across cursor pages", async () => {
  const root = tempDir();
  try {
    const source = Buffer.concat([Buffer.from([0x73, 0x74, 0x61, 0x72, 0x74, 0xff]), Buffer.from("x".repeat(120_000) + "\nsecond\n")]);
    fs.writeFileSync(path.join(root, "mixed-long.txt"), source);
    let cursor;
    let pages = 0;
    do {
      const result = await executeTool("read_file", cursor === undefined ? { path: "mixed-long.txt", offset: 1, limit: 2 } : { path: "mixed-long.txt", cursor }, context(root));
      assert.equal(result.isError, false, result.output);
      assert.equal(result.rawOutput.encoding, "unknown");
      assert.match(result.output, /contains non-UTF-8 bytes \(encoding could not be identified; editing will be refused\)/);
      cursor = result.rawOutput.nextCursor;
      assert.ok(++pages < 10);
    } while (cursor !== undefined);
    assert.ok(pages >= 2);
    const pastEnd = await executeTool("read_file", { path: "mixed-long.txt", offset: 99, limit: 2 }, context(root));
    assert.equal(pastEnd.isError, false, pastEnd.output);
    assert.equal(pastEnd.rawOutput.encoding, "unknown");
    assert.match(pastEnd.output, /contains non-UTF-8 bytes \(encoding could not be identified; editing will be refused\)/);
  } finally { removeDir(root); }
});

test("read_file tells the model about the cursor without automatically continuing", async () => {
  const root = tempDir();
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const choice = requests.length === 1
      ? { delta: { tool_calls: [{ index: 0, id: "read-one", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "long.txt", limit: 1 }) } }] }, finish_reason: "tool_calls" }
      : { delta: { content: "Stopped after the first page." }, finish_reason: "stop" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    fs.writeFileSync(path.join(root, "long.txt"), "x".repeat(100_000));
    const config = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "test", apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0, maxSteps: 4, requestTimeoutMs: 5000, shellTimeoutMs: 5000, dataDir: root, debug: false };
    const core = new HarnessCore(config, new SessionStore(root, { snapshotFsync: false }));
    const session = await core.newSession(root);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "Read the first page" }, host, new AbortController().signal), "end_turn");
    assert.equal(requests.length, 2);
    const modelResult = requests[1].messages.find((message) => message.role === "tool" && message.tool_call_id === "read-one");
    assert.match(modelResult.content, /output limit reached/);
    assert.deepEqual(Object.keys(continuationInput(modelResult.content)).sort(), ["cursor", "path"]);
    assert.equal(session.messages.filter((message) => message.role === "tool").length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("a model can use the complete continuation call returned by read_file", async () => {
  const root = tempDir();
  const requests = [];
  let serverError;
  const server = http.createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      let choice;
      if (requests.length === 1) {
        choice = { delta: { tool_calls: [{ index: 0, id: "page-one", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: path.join("logs with spaces", "long.txt"), offset: 1, limit: 1 }) } }] }, finish_reason: "tool_calls" };
      } else if (requests.length === 2) {
        const first = requests[1].messages.find((message) => message.role === "tool" && message.tool_call_id === "page-one");
        const args = continuationInput(first.content);
        choice = { delta: { tool_calls: [{ index: 0, id: "page-two", type: "function", function: { name: "read_file", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" };
      } else {
        choice = { delta: { content: "Read both pages." }, finish_reason: "stop" };
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      serverError = error;
      response.writeHead(500);
      response.end("test server error");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    fs.mkdirSync(path.join(root, "logs with spaces"));
    const source = "abcdef".repeat(13_000);
    fs.writeFileSync(path.join(root, "logs with spaces", "long.txt"), `${source}\noutside range`);
    const config = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "test", apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0, maxSteps: 4, requestTimeoutMs: 5000, shellTimeoutMs: 5000, dataDir: root, debug: false };
    const core = new HarnessCore(config, new SessionStore(root, { snapshotFsync: false }));
    const session = await core.newSession(root);
    const host = { emit: async () => {}, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "Read the requested line" }, host, new AbortController().signal), "end_turn");
    assert.equal(serverError, undefined);
    assert.equal(requests.length, 3);
    const outputs = requests[2].messages.filter((message) => message.role === "tool").map((message) => message.content);
    assert.equal(outputs.length, 2);
    assert.match(outputs[1], /resumed line 1/);
    assert.doesNotMatch(outputs[1], /outside range/);
    const text = outputs.map((output) => {
      const row = output.split("\n").find((line) => /^\s*1 \| /u.test(line));
      assert.ok(row);
      return row.replace(/^\s*1 \| /u, "").replace(/ … \(line continues; use the cursor to read more\)$/u, "");
    }).join("");
    assert.equal(text, source);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("foreground shell preserves late failure text after output truncation", async () => {
  const root = tempDir();
  try {
    const command = `node -e "process.stdout.write('x'.repeat(230000)+'LATE-FAILURE');process.exitCode=7"`;
    const result = await executeTool("shell", { command }, context(root));
    assert.equal(result.isError, true);
    assert.equal(result.rawOutput.exitCode, 7);
    assert.match(result.rawOutput.stdout, /LATE-FAILURE\r?\n?$/);
    assert.match(result.output, /LATE-FAILURE/);
    assert.match(result.output, /earlier stdout truncated/);
  } finally { removeDir(root); }
});

test("web_fetch converts malformed repeated tags without blocking and removes scripts", async () => {
  const script = `import http from 'node:http';
    import * as os from 'node:os';
    import { Workspace } from ${JSON.stringify(new URL("../dist/workspace.js", import.meta.url).href)};
    import { executeTool } from ${JSON.stringify(new URL("../dist/tools.js", import.meta.url).href)};
    const server=http.createServer((req,res)=>{res.setHeader('content-type','text/html');res.end('<script>evil()</script>'+('<a>'.repeat(200000))+'<'+(' '.repeat(300000))+'1>last');});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const result=await executeTool('web_fetch',{url:'http://127.0.0.1:'+server.address().port+'/'},{workspace:new Workspace(os.tmpdir()),config:{allowLocalWebRequests:true},signal:new AbortController().signal});
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    console.log(JSON.stringify({error:result.isError,output:result.output.slice(-200)}));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 8000 });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  const result = JSON.parse(child.stdout);
  assert.equal(result.error, false);
  assert.match(result.output, /last/);
  assert.doesNotMatch(result.output, /evil/);
});

test("prompt images share attachment quota and checkpoints remain recoverable", async () => {
  const root = tempDir();
  try {
    const [imageA, imageB] = [1, 2].map((seed) => {
      const png = new PNG({ width: 32, height: 32 });
      let state = seed;
      for (let offset = 0; offset < png.data.length; offset += 4) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        png.data[offset] = state >>> 24;
        png.data[offset + 1] = state >>> 16;
        png.data[offset + 2] = state >>> 8;
        png.data[offset + 3] = 255;
      }
      return { type: "image", mimeType: "image/png", data: PNG.sync.write(png).toString("base64") };
    });
    const now = new Date().toISOString();
    const session = { id: "images", cwd: root, createdAt: now, updatedAt: now, messages: [{ role: "user", content: [imageA] }], archivedMessages: [], transcript: [{ id: "one", role: "user", text: "", parts: [imageA] }] };
    const store = new SessionStore(root, { snapshotFsync: false, maxAttachmentBytes: 4000, maxSessionAttachmentBytes: 4000 });
    await store.assertAttachmentCapacityAsync(session.id, { ...session, messages: [], transcript: [] }, [imageA, imageA]);
    await store.saveAsync(session);
    assert.equal(fs.readdirSync(path.join(root, "sessions", "images.attachments")).length, 1);
    assert.ok(!fs.readFileSync(path.join(root, "sessions", "images.json"), "utf8").includes(imageA.data));
    await store.saveCursorAsync(session.id, "cursor", session);
    assert.equal((await store.loadCursorAsync(session.id, "cursor")).transcript[0].parts[0].data, imageA.data);
    const config = { baseUrl: "http://127.0.0.1:1/v1", apiKey: "test", model: "test", autoCompact: false, requestTimeoutMs: 1000, shellTimeoutMs: 1000, dataDir: root, debug: false };
    const core = new HarnessCore(config, store);
    const live = await core.newSession(root);
    live.id = session.id;
    live.messages = session.messages;
    live.transcript = session.transcript;
    await assert.rejects(core.prompt(live, { text: "next", images: [imageB] }, { emit: async () => {}, requestPermission: async () => "allow" }, new AbortController().signal), SessionAttachmentLimitError);
    session.messages = [];
    session.transcript = [];
    await store.saveAsync(session);
    await assert.rejects(async () => await store.assertAttachmentCapacityAsync(session.id, session, [imageB]), SessionAttachmentLimitError);
    await store.deleteCursorAsync(session.id, "cursor");
    await assert.doesNotReject(async () => await store.assertAttachmentCapacityAsync(session.id, session, [imageB]));
  } finally { removeDir(root); }
});

test("cursor chunks share unchanged history, reject unchunked checkpoints, and preserve data on corruption", async () => {
  const root = tempDir();
  try {
    const now = new Date().toISOString();
    const image = { type: "image", mimeType: "image/png", data: Buffer.alloc(3000, 3).toString("base64") };
    const messages = Array.from({ length: 300 }, (_, index) => ({ role: "user", content: `message ${index} ${"a".repeat(500)}` }));
    messages.push({ role: "user", content: [image] });
    const checkpoint = { messages, archivedMessages: [], transcript: [], title: "saved" };
    const session = { id: "cursors", cwd: root, createdAt: now, updatedAt: now, ...checkpoint };
    const store = new SessionStore(root, { snapshotFsync: false });
    await store.saveAsync(session);
    await store.saveCursorAsync(session.id, "first", checkpoint);
    const chunks = path.join(root, "sessions", "cursors.cursor-chunks");
    const before = fs.readdirSync(chunks).length;
    const next = { ...checkpoint, messages: [...messages, { role: "assistant", content: "new" }] };
    await store.saveCursorAsync(session.id, "second", next);
    assert.equal(fs.readdirSync(chunks).length, before + 1);
    assert.deepEqual(await store.loadCursorAsync(session.id, "first"), checkpoint);
    assert.deepEqual(await store.loadCursorAsync(session.id, "second"), next);
    const cursorDir = path.join(root, "sessions", "cursors.cursors");
    const unchunked = { messages: [{ role: "user", content: "legacy" }], archivedMessages: [], transcript: [] };
    fs.writeFileSync(path.join(cursorDir, "unchunked.json"), JSON.stringify(unchunked));
    await assert.rejects(async () => await store.loadCursorAsync(session.id, "unchunked"), /Invalid cursor checkpoint manifest/);
    fs.unlinkSync(path.join(cursorDir, "unchunked.json"));
    session.messages = [];
    await store.saveAsync(session);
    const manifest = JSON.parse(fs.readFileSync(path.join(cursorDir, "first.json"), "utf8"));
    const chunk = path.join(chunks, `${manifest.arrays.messages.at(-1)}.json`);
    fs.writeFileSync(chunk, "[]");
    const blobs = path.join(root, "sessions", "cursors.attachments");
    const beforeBlobs = fs.readdirSync(blobs);
    await assert.rejects(async () => await store.loadCursorAsync(session.id, "first"), /corrupt/);
    await assert.rejects(async () => await store.deleteCursorAsync(session.id, "second"), /corrupt/);
    assert.deepEqual(fs.readdirSync(blobs), beforeBlobs);
  } finally { removeDir(root); }
});

test("parallel MCP tool images share the session quota and event blobs", async () => {
  const root = tempDir();
  let requests = 0;
  const server = http.createServer(async (request, response) => {
    for await (const _ of request) { /* Consume the model request. */ }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const payload = requests++ === 0
      ? { choices: [{ delta: { tool_calls: ["one", "two"].map((name, index) => ({ index, id: `call-${name}`, type: "function", function: { name, arguments: "{}" } })) }, finish_reason: "tool_calls" }] }
      : { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] };
    response.end(`data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const store = new SessionStore(root, { snapshotFsync: false, maxAttachmentBytes: 4000, maxSessionAttachmentBytes: 4000 });
    const config = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "test", apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0, maxSteps: 4, requestTimeoutMs: 5000, shellTimeoutMs: 5000, dataDir: root, debug: false };
    const core = new HarnessCore(config, store);
    const session = await core.newSession(root);
    const images = [1, 2].map((byte) => ({ mimeType: "image/png", data: Buffer.alloc(3000, byte).toString("base64") }));
    session.mcpTools = images.map((image, index) => {
      const name = index === 0 ? "one" : "two";
      return { modelName: name, mcpName: name, serverName: "mock", title: name, kind: "read", readOnly: true,
        definition: { type: "function", function: { name, description: "Return an image", parameters: { type: "object" } } },
        call: async () => ({ text: "image returned", isError: false, images: [image], acpContent: [{ type: "content", content: { type: "image", ...image } }] }) };
    });
    const events = [];
    const host = { emit: async (event) => { events.push(event); session.transcript.push({ id: `evt-${events.length}`, role: "event", text: "", event }); }, requestPermission: async () => "allow" };
    assert.equal(await core.prompt(session, { text: "request images" }, host, new AbortController().signal), "end_turn");
    const modelImages = session.messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image") : []);
    const eventImages = events.flatMap((event) => event.type === "tool_call_update" ? (event.content ?? []).filter((block) => block.type === "content" && block.content.type === "image") : []);
    assert.equal(modelImages.length, 1);
    assert.equal(eventImages.length, 1);
    assert.ok(session.messages.some((message) => message.role === "tool" && /attachment limit/.test(message.content)));
    const blobs = path.join(root, "sessions", `${session.id}.attachments`);
    assert.equal(fs.readdirSync(blobs).length, 1);
    const saved = await new SessionStore(root, { snapshotFsync: false }).loadAsync(session.id);
    assert.ok(saved.transcript.some((entry) => entry.event?.content?.some((block) => block.content?.data === modelImages[0].data)));
    assert.ok(!fs.readFileSync(path.join(root, "sessions", `${session.id}.json`), "utf8").includes(modelImages[0].data));
    assert.ok(!fs.readFileSync(path.join(root, "sessions", `${session.id}.jsonl`), "utf8").includes(modelImages[0].data));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("parallel subagent image updates obey the parent quota with either client capability", async () => {
  const root = tempDir();
  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    const child = body.messages.find((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("child "));
    const completedTool = body.messages.some((message) => message.role === "tool");
    let delta;
    let finish_reason;
    if (completedTool) {
      delta = { content: "done" };
      finish_reason = "stop";
    } else if (child) {
      const which = child.content.endsWith("one") ? 1 : 2;
      delta = { tool_calls: [{ index: 0, id: `picture-${which}`, type: "function", function: { name: "picture", arguments: JSON.stringify({ which }) } }] };
      finish_reason = "tool_calls";
    } else {
      delta = { tool_calls: ["one", "two"].map((name, index) => ({ index, id: `child-${name}`, type: "function", function: { name: "subagent", arguments: JSON.stringify({ description: name, prompt: `child ${name}` }) } })) };
      finish_reason = "tool_calls";
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const exposed of [false, true]) {
      const store = new SessionStore(root, { snapshotFsync: false, maxAttachmentBytes: 4000, maxSessionAttachmentBytes: 4000 });
      const config = { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test", model: "test", apiStyle: "chat", autoCompact: false, precomputeCompaction: false, requestRetries: 0, maxSteps: 4, requestTimeoutMs: 5000, shellTimeoutMs: 5000, dataDir: root, debug: false };
      const core = new HarnessCore(config, store);
      const session = await core.newSession(root);
      session.waitForTurnWork = true;
      session.mcpTools = [{ modelName: "picture", mcpName: "picture", serverName: "mock", title: "picture", kind: "read", readOnly: true,
        definition: { type: "function", function: { name: "picture", description: "Return an image", parameters: { type: "object" } } },
        call: async ({ which }) => {
          const image = { mimeType: "image/png", data: Buffer.alloc(3000, which).toString("base64") };
          return { text: "image returned", isError: false, images: [image], acpContent: [{ type: "content", content: { type: "image", ...image } }] };
        } }];
      const events = [];
      const host = { emit: async (event) => { events.push(event); session.transcript.push({ id: `evt-${events.length}`, role: "event", text: "", event }); }, requestPermission: async () => "allow" };
      if (exposed) host.startSubagent = async ({ sessionId }) => ({
        host: { emit: async (event) => host.emit({ type: "subagent_event", sessionId, event }), requestPermission: host.requestPermission },
        finish: async () => {},
      });
      assert.equal(await core.prompt(session, { text: "parent request" }, host, new AbortController().signal), "end_turn");
      const updates = events.map((event) => event.type === "subagent_event" ? event.event : event).filter((event) => event.type === "tool_call_update" && event.toolCallId.startsWith("picture-"));
      if (!exposed) {
        assert.equal(updates.length, 0, "unexposed subagent tool updates must not leak into the parent stream");
        assert.equal(events.some((event) => event.type === "tool_call" && event.toolCallId.startsWith("picture-")), false);
        assert.equal(fs.existsSync(path.join(root, "sessions", `${session.id}.attachments`)), false);
        continue;
      }
      const images = updates.flatMap((event) => (event.content ?? []).filter((block) => block.type === "content" && block.content.type === "image"));
      assert.equal(images.length, 1, `exposed=${exposed}`);
      assert.ok(updates.some((event) => event.content?.some((block) => /attachment limit/.test(block.content?.text ?? ""))), `exposed=${exposed}`);
      assert.equal(fs.readdirSync(path.join(root, "sessions", `${session.id}.attachments`)).length, 1);
      const saved = await new SessionStore(root, { snapshotFsync: false }).loadAsync(session.id);
      const savedEvents = saved.transcript.map((entry) => entry.event?.type === "subagent_event" ? entry.event.event : entry.event);
      assert.ok(savedEvents.some((event) => event?.content?.some((block) => block.content?.data === images[0].content.data)));
      assert.ok(!fs.readFileSync(path.join(root, "sessions", `${session.id}.jsonl`), "utf8").includes(images[0].content.data));
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("MCP limits total persisted output and cancels legacy SSE requests", async () => {
  const manager = new McpManager();
  let hangingResponse;
  let began;
  let disconnected;
  const started = new Promise((resolve) => { began = resolve; });
  const closed = new Promise((resolve) => { disconnected = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("event: endpoint\ndata: /messages\n\n");
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    if (message.method === "tools/call" && message.params.arguments.hang) {
      hangingResponse = response;
      response.on("close", () => { if (!response.writableEnded) disconnected(); });
      began();
      return;
    }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } }
      : message.method === "tools/list" ? { tools: [{ name: "result", inputSchema: { type: "object" } }] }
      : { structuredContent: { huge: (message.params.arguments.escaped ? '"\\\n' : "x").repeat(300_000) }, content: Array.from({ length: 200 }, () => ({ type: "text", text: "y".repeat(2000) })) };
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const bindings = await manager.connectSession("s", [{ transport: "sse", name: "mock", url: `http://127.0.0.1:${server.address().port}/sse`, headers: [] }], process.cwd());
    const controller = new AbortController();
    const pending = bindings[0].call({ hang: true }, controller.signal);
    await started;
    controller.abort();
    await assert.rejects(pending, /abort|cancel/i);
    let timer;
    try { await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("SSE request did not close")), 3000); })]); }
    finally { clearTimeout(timer); }
    const outcome = await bindings[0].call({}, new AbortController().signal);
    assert.ok(JSON.stringify(outcome.rawOutput).length <= 48_000);
    assert.ok(outcome.acpContent.length <= 101);
    assert.ok(outcome.acpContent.filter((block) => block.content?.type === "text").reduce((sum, block) => sum + block.content.text.length, 0) < 49_000);
    assert.match(outcome.acpContent.at(-1).content.text, /omitted/);
    const escaped = await bindings[0].call({ escaped: true }, new AbortController().signal);
    assert.ok(JSON.stringify(escaped.rawOutput).length <= 48_000);
  } finally {
    manager.closeAll();
    hangingResponse?.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("HTTP MCP rejects oversized JSON responses while keeping later calls usable", { timeout: 20_000 }, async () => {
  const manager = new McpManager();
  const chunk = "x".repeat(1024 * 1024);
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET") { response.writeHead(405).end(); return; }
    let body = "";
    for await (const part of request) body += part;
    const message = JSON.parse(body);
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    response.setHeader("Content-Type", "application/json");
    if (message.method === "tools/call" && message.params.arguments.huge) {
      let remaining = 129;
      const send = () => {
        while (!response.destroyed && remaining-- > 0) {
          if (!response.write(chunk)) { response.once("drain", send); return; }
        }
        if (!response.destroyed) response.end();
      };
      send();
      return;
    }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } }
      : message.method === "tools/list" ? { tools: [{ name: "result", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "still connected" }] };
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const bindings = await manager.connectSession("s", [{ transport: "http", name: "mock", url: `http://127.0.0.1:${server.address().port}/mcp`, headers: [] }], process.cwd());
    const signal = new AbortController().signal;
    await assert.rejects(bindings[0].call({ huge: true }, signal), /maximum message size/);
    assert.match((await bindings[0].call({}, signal)).text, /still connected/);
  } finally {
    manager.closeAll();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("timer configuration rejects overflow and clamps hook delays", async () => {
  const root = tempDir();
  const projectDir = path.join(root, "project");
  const userDir = path.join(root, "user");
  fs.mkdirSync(projectDir);
  fs.mkdirSync(userDir);
  const server = await startConfigUiServer({ projectDir, userDir, env: {} });
  try {
    const response = await fetch(`${server.url}api/config`, { method: "POST", headers: { "Content-Type": "application/json", "X-Pocket-Harness-Token": server.token }, body: JSON.stringify({ scope: "personal", values: { requestTimeoutMs: 2_147_483_648, shellTimeoutMs: 2_147_483_648 } }) });
    assert.equal(response.status, 400);
    const previous = process.env.POCKET_HARNESS_REQUEST_TIMEOUT_MS;
    try {
      process.env.POCKET_HARNESS_REQUEST_TIMEOUT_MS = "2147483648";
      assert.ok(loadConfig().issues.some((issue) => issue.includes("REQUEST_TIMEOUT_MS")));
    } finally {
      if (previous === undefined) delete process.env.POCKET_HARNESS_REQUEST_TIMEOUT_MS;
      else process.env.POCKET_HARNESS_REQUEST_TIMEOUT_MS = previous;
    }
    const hookFile = path.join(root, "hooks.json");
    fs.writeFileSync(hookFile, JSON.stringify([{ event: "beforeTool", command: "echo ok", timeoutMs: 2_147_483_648 }]));
    assert.equal(loadHookDefinitionsFromFiles([hookFile])[0].timeoutMs, MAX_TIMER_DELAY_MS);
  } finally { await server.close(); removeDir(root); }
});

test("internal AbortError in a tool or afterTool hook does not cancel sibling tools or the turn", async () => {
  const workspace = tempDir();
  const dataDir = tempDir();
  fs.writeFileSync(path.join(workspace, "note.txt"), "hello world");
  const sockets = new Set();
  const bodies = [];
  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk.toString();
    const body = JSON.parse(text);
    bodies.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (bodies.length === 1) {
      response.write(`data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_abort", type: "function", function: { name: "aborting_read", arguments: "{}" } },
              { index: 1, id: "call_ok", type: "function", function: { name: "slow_ok_read", arguments: "{}" } },
            ],
          },
        }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else if (bodies.length === 2) {
      response.write(`data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_hooked", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "note.txt" }) } },
            ],
          },
        }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    } else {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "All done." } }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const core = new HarnessCore({
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: "test-key",
      model: "fake-model",
      reasoningEffort: "off",
      autoCompact: false,
      precomputeCompaction: false,
      requestRetries: 0,
      requestTimeoutMs: 5000,
      shellTimeoutMs: 5000,
      dataDir,
      debug: false,
    }, new SessionStore(dataDir, { snapshotFsync: false }));
    const session = await core.newSession(workspace);
    session.extensionsLoaded = true;
    session.sessionStartRan = true;
    let siblingCompleted = false;
    session.mcpTools = [
      {
        modelName: "aborting_read",
        serverName: "plugin",
        mcpName: "aborting_read",
        title: "Aborting read",
        kind: "read",
        readOnly: true,
        requiresPermission: false,
        definition: { type: "function", function: { name: "aborting_read", description: "Throws AbortError", parameters: { type: "object", properties: {} } } },
        call: async () => {
          const error = new Error("internal timeout abort");
          error.name = "AbortError";
          throw error;
        },
      },
      {
        modelName: "slow_ok_read",
        serverName: "plugin",
        mcpName: "slow_ok_read",
        title: "Slow ok read",
        kind: "read",
        readOnly: true,
        requiresPermission: false,
        definition: { type: "function", function: { name: "slow_ok_read", description: "Completes after delay", parameters: { type: "object", properties: {} } } },
        call: async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          siblingCompleted = true;
          return { text: "sibling ok", isError: false };
        },
      },
    ];
    session.hooks = [
      {
        event: "afterTool",
        matcher: "read_file",
        run: async () => {
          const error = new Error("hook internal abort");
          error.name = "AbortError";
          throw error;
        },
      },
    ];
    const events = [];
    const host = { emit: async (event) => { events.push(event); }, requestPermission: async () => "allow", debug() {} };
    const stop = await core.prompt(session, { text: "run tools" }, host, new AbortController().signal);
    assert.equal(stop, "end_turn");
    assert.equal(siblingCompleted, true);
    const toolMessages = session.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.find((message) => message.tool_call_id === "call_abort").content, "Error: internal timeout abort");
    assert.equal(toolMessages.find((message) => message.tool_call_id === "call_ok").content, "sibling ok");
    const hookedContent = toolMessages.find((message) => message.tool_call_id === "call_hooked").content;
    assert.match(hookedContent, /hello world/);
    assert.match(hookedContent, /Hook failed: hook internal abort/);
    assert.equal(events.find((event) => event.type === "tool_call_update" && event.toolCallId === "call_hooked" && event.status !== "in_progress").status, "completed");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    removeDir(workspace);
    removeDir(dataDir);
  }
});
