import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describeToolCall, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-read-meta-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function makeContext(root, overrides = {}) {
  return {
    workspace: new Workspace(root),
    config: { shellTimeoutMs: 5000, webSearchUrl: "" },
    signal: new AbortController().signal,
    ...overrides,
  };
}

test("read_file metadata_only returns byte size and exact line count without file contents", async (t) => {
  const root = tempDir("exact");
  t.after(() => removeDir(root));
  const context = makeContext(root);

  const secretBody = "SECRET_LINE_ONE\nSECRET_LINE_TWO\nSECRET_LINE_THREE\n";
  fs.writeFileSync(path.join(root, "small.ts"), secretBody, "utf8");

  const desc = describeToolCall("read_file", { path: "small.ts", metadata_only: true }, context.workspace);
  assert.equal(desc.title, "Inspect small.ts");
  assert.deepEqual(desc.rawInput, { path: path.join(root, "small.ts"), metadata_only: true });

  const meta = await executeTool("read_file", { path: "small.ts", metadata_only: true }, context);
  assert.equal(meta.isError, false);
  assert.equal(meta.rawOutput.metadataOnly, true);
  assert.equal(meta.rawOutput.bytes, Buffer.byteLength(secretBody, "utf8"));
  assert.equal(meta.rawOutput.lines, 3);
  assert.equal(meta.rawOutput.lineCountStatus, "exact");
  assert.equal(meta.rawOutput.isBinary, false);
  assert.equal(meta.rawOutput.file, undefined);
  assert.equal(meta.images, undefined);
  assert.doesNotMatch(meta.output, /SECRET_LINE/);
  assert.doesNotMatch(JSON.stringify(meta.rawOutput), /SECRET_LINE/);
  assert.match(meta.output, /Fits in a single read_file call/i);

  // Larger file (> 200 lines) advises reading a slice (and outline for supported code files)
  const bigLines = Array.from({ length: 260 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  fs.writeFileSync(path.join(root, "large.ts"), bigLines, "utf8");
  const bigMeta = await executeTool("read_file", { path: "large.ts", metadata_only: true }, context);
  assert.equal(bigMeta.isError, false);
  assert.equal(bigMeta.rawOutput.bytes, Buffer.byteLength(bigLines, "utf8"));
  assert.equal(bigMeta.rawOutput.lines, 260);
  assert.equal(bigMeta.rawOutput.lineCountStatus, "exact");
  assert.equal(bigMeta.rawOutput.outlineSupported, true);
  assert.match(bigMeta.output, /slice|offset\/limit/i);
  assert.match(bigMeta.output, /outline: true/i);
  assert.doesNotMatch(bigMeta.output, /export const v0/);
});

test("read_file metadata_only matches existing text reader line-counting conventions", async (t) => {
  const root = tempDir("conventions");
  t.after(() => removeDir(root));
  const context = makeContext(root);

  const cases = [
    ["empty.txt", Buffer.from("", "utf8"), 0],
    ["single-no-nl.txt", Buffer.from("hello", "utf8"), 1],
    ["single-lf.txt", Buffer.from("hello\n", "utf8"), 1],
    ["only-lf.txt", Buffer.from("\n", "utf8"), 1],
    ["only-crlf.txt", Buffer.from("\r\n", "utf8"), 1],
    ["crlf.txt", Buffer.from("a\r\nb\r\n", "utf8"), 2],
    ["bare-cr.txt", Buffer.from("a\rb\rc", "utf8"), 3],
    ["mixed.txt", Buffer.from("a\r\nb\nc\r", "utf8"), 3],
    ["utf16le.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("one\r\ntwo\r\n", "utf16le")]), 2],
  ];

  for (const [name, buf, expectedLines] of cases) {
    fs.writeFileSync(path.join(root, name), buf);
    const meta = await executeTool("read_file", { path: name, metadata_only: true }, context);
    const full = await executeTool("read_file", { path: name }, context);
    assert.equal(meta.rawOutput.bytes, buf.length, `${name} byte size`);
    assert.equal(full.rawOutput.bytes, buf.length, `${name} regular read_file byte size`);
    assert.match(full.output, new RegExp(`${buf.length} bytes`), `${name} regular read_file shows byte size`);
    assert.equal(meta.rawOutput.lines, expectedLines, `${name} expected line count`);
    assert.equal(meta.rawOutput.lines, full.rawOutput.lines, `${name} must match normal read_file`);
    assert.equal(meta.rawOutput.lineCountStatus, "exact", `${name} status`);
  }
});

test("read_file metadata_only returns byte size for binary, image, and PDF files without contents", async (t) => {
  const root = tempDir("binary");
  t.after(() => removeDir(root));
  const context = makeContext(root, { supportsImages: false });

  // Generic binary with NUL byte
  const binBytes = Buffer.from([0x41, 0x42, 0x00, 0x43, 0x0a, 0xff]);
  fs.writeFileSync(path.join(root, "blob.bin"), binBytes);
  const binMeta = await executeTool("read_file", { path: "blob.bin", metadata_only: true }, context);
  assert.equal(binMeta.isError, false);
  assert.equal(binMeta.rawOutput.bytes, binBytes.length);
  assert.equal(binMeta.rawOutput.isBinary, true);
  assert.equal(binMeta.rawOutput.lines, null);
  assert.equal(binMeta.rawOutput.lineCountStatus, "unavailable");
  assert.match(binMeta.output, /unavailable/i);

  // PNG image (must work even when supportsImages is false and return no base64/images)
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  fs.writeFileSync(path.join(root, "pic.png"), pngBytes);
  const pngMeta = await executeTool("read_file", { path: "pic.png", metadata_only: true }, context);
  assert.equal(pngMeta.isError, false);
  assert.equal(pngMeta.rawOutput.bytes, pngBytes.length);
  assert.equal(pngMeta.rawOutput.isBinary, true);
  assert.equal(pngMeta.rawOutput.mimeType, "image/png");
  assert.equal(pngMeta.rawOutput.lines, null);
  assert.equal(pngMeta.rawOutput.lineCountStatus, "unavailable");
  assert.equal(pngMeta.images, undefined);

  // PDF file
  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");
  fs.writeFileSync(path.join(root, "doc.pdf"), pdfBytes);
  const pdfMeta = await executeTool("read_file", { path: "doc.pdf", metadata_only: true }, context);
  assert.equal(pdfMeta.isError, false);
  assert.equal(pdfMeta.rawOutput.bytes, pdfBytes.length);
  assert.equal(pdfMeta.rawOutput.isBinary, true);
  assert.equal(pdfMeta.rawOutput.mimeType, "application/pdf");
  assert.equal(pdfMeta.rawOutput.lines, null);
  assert.equal(pdfMeta.rawOutput.lineCountStatus, "unavailable");
  assert.equal(pdfMeta.file, undefined);
});

test("read_file metadata_only reports bounded line count when file exceeds scan limit", async (t) => {
  const root = tempDir("bounded");
  t.after(() => removeDir(root));
  const context = makeContext(root);

  // Create a 5.2 MiB text file (exceeds 5 MiB MAX_LINE_COUNT_FILE_BYTES)
  const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\n"; // 64 bytes
  const lineCount = 85_000; // 5,440,000 bytes > 5,242,880
  const bigPath = path.join(root, "huge.log");
  fs.writeFileSync(bigPath, line.repeat(lineCount), "utf8");

  const meta = await executeTool("read_file", { path: "huge.log", metadata_only: true }, context);
  assert.equal(meta.isError, false);
  assert.equal(meta.rawOutput.bytes, line.length * lineCount);
  assert.equal(meta.rawOutput.isBinary, false);
  assert.equal(meta.rawOutput.lines, null);
  assert.equal(meta.rawOutput.lineCountStatus, "bounded");
  assert.equal(meta.rawOutput.bytesScanned, 5 * 1024 * 1024);
  assert.equal(meta.rawOutput.scanLimitBytes, 5 * 1024 * 1024);
  assert.equal(meta.rawOutput.minLines, (5 * 1024 * 1024) / 64);
  assert.match(meta.output, /bounded/i);
  assert.match(meta.output, /slice|offset\/limit/i);
  assert.doesNotMatch(meta.output, /0123456789abcdef/);
});

test("read_file metadata_only rejects incompatible arguments, directories, and outside paths", async (t) => {
  const root = tempDir("errors");
  const outside = tempDir("outside");
  t.after(() => {
    removeDir(root);
    removeDir(outside);
  });
  fs.writeFileSync(path.join(root, "a.txt"), "hi\n", "utf8");
  fs.mkdirSync(path.join(root, "dir"));
  fs.writeFileSync(path.join(outside, "b.txt"), "nope\n", "utf8");
  const context = makeContext(root);

  for (const args of [
    { path: "a.txt", metadata_only: true, offset: 1 },
    { path: "a.txt", metadata_only: true, limit: 10 },
    { path: "a.txt", metadata_only: true, cursor: "abc" },
    { path: "a.txt", metadata_only: true, outline: true },
  ]) {
    const res = await executeTool("read_file", args, context);
    assert.equal(res.isError, true);
    assert.match(res.output, /cannot be combined/i);
  }
  const dirRes = await executeTool("read_file", { path: "dir", metadata_only: true }, context);
  assert.equal(dirRes.isError, true);
  assert.match(dirRes.output, /is a directory/i);
  const outsideRes = await executeTool("read_file", { path: path.join(outside, "b.txt"), metadata_only: true }, context);
  assert.equal(outsideRes.isError, true);
  assert.match(outsideRes.output, /outside the workspace/i);
});

test("read_file metadata_only handles UTF-8 chunk boundaries, control-byte binary files, long-line advice, and outline bytes", async (t) => {
  const root = tempDir("review-fixes");
  t.after(() => removeDir(root));
  const context = makeContext(root);

  // 1. Valid UTF-8 multibyte character split across 64 KiB chunk boundary (byte 65535)
  const boundaryBuf = Buffer.concat([
    Buffer.from("export const a = \"", "utf8"),
    Buffer.alloc(65_535 - 18, 0x61), // 'a'
    Buffer.from("€", "utf8"), // 3-byte UTF-8 starting at byte 65535
    Buffer.from("\";\n", "utf8"),
  ]);
  fs.writeFileSync(path.join(root, "utf8-boundary.ts"), boundaryBuf);
  const boundaryMeta = await executeTool("read_file", { path: "utf8-boundary.ts", metadata_only: true }, context);
  assert.equal(boundaryMeta.isError, false);
  assert.equal(boundaryMeta.rawOutput.bytes, boundaryBuf.length);
  assert.equal(boundaryMeta.rawOutput.lines, 1);
  assert.equal(boundaryMeta.rawOutput.encoding, undefined);
  assert.equal(boundaryMeta.rawOutput.outlineSupported, true);
  assert.doesNotMatch(boundaryMeta.output, /non-UTF-8/i);
  // 1-line file > 48 KB should give output-limit advice, not "Exceeds default 200-line read window"
  assert.doesNotMatch(boundaryMeta.output, /200-line read window/i);
  assert.match(boundaryMeta.output, /output limit/i);

  // 2. Non-UTF-8 file with disallowed control byte and no NUL is classified as binary
  const ctrlBin = Buffer.from([0xff, 0x01, 0x02, 0x41]);
  fs.writeFileSync(path.join(root, "ctrl.bin"), ctrlBin);
  const ctrlMeta = await executeTool("read_file", { path: "ctrl.bin", metadata_only: true }, context);
  assert.equal(ctrlMeta.isError, false);
  assert.equal(ctrlMeta.rawOutput.bytes, ctrlBin.length);
  assert.equal(ctrlMeta.rawOutput.isBinary, true);
  assert.equal(ctrlMeta.rawOutput.lines, null);
  assert.equal(ctrlMeta.rawOutput.lineCountStatus, "unavailable");

  // 3. outline: true includes byte size in rawOutput
  const tsText = "export function hello() { return 1; }\n";
  fs.writeFileSync(path.join(root, "outlined.ts"), tsText, "utf8");
  const outlineRes = await executeTool("read_file", { path: "outlined.ts", outline: true }, context);
  assert.equal(outlineRes.isError, false);
  assert.equal(outlineRes.rawOutput.bytes, Buffer.byteLength(tsText, "utf8"));
});
