import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";

import { describeToolCall, executeTool } from "../dist/tools.js";
import { Workspace } from "../dist/workspace.js";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pocket-harness-${name}-`));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

async function startWebServer() {
  const sockets = new Set();
  const queries = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/page") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<!doctype html><html><head><title>Test Page</title><style>.hidden{color:red}</style></head><body><h1>Hello Page</h1><p>First paragraph with <strong>bold</strong> text.</p><a href=\"/target\">Example Link</a><script>evil()</script><ul><li>One</li><li>Two</li></ul></body></html>",
      );
      return;
    }
    if (url.pathname === "/plain") {
      response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("plain text body\nsecond line");
      return;
    }
    if (url.pathname === "/search") {
      queries.push(url.searchParams.get("q"));
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (url.searchParams.get("q") === "nothing") {
        response.end("<html><body>No results here</body></html>");
        return;
      }
      response.end(
        "<html><body>" +
          '<div class="result"><a class="result__a" href="https://example.com/one">First Result</a><a class="result__snippet" href="https://example.com/one">First <b>snippet</b> text</a></div>' +
          '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Ftwo">Second Result</a><a class="result__snippet">Second snippet</a></div>' +
          "</body></html>",
      );
      return;
    }
    if (url.pathname === "/missing") {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("not found here");
      return;
    }
    response.writeHead(500, { "Content-Type": "text/plain" });
    response.end("server error");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    queries,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeContext(workspace, webSearchUrl, overrides = {}) {
  return {
    workspace,
    config: {
      webSearchUrl,
      allowLocalWebRequests: true,
      shellTimeoutMs: 5000,
      ...overrides,
    },
    signal: new AbortController().signal,
  };
}

test("web_fetch returns markdown, text, and raw HTML and handles URL failures", async () => {
  const root = tempDir("webfetch");
  const server = await startWebServer();
  try {
    const workspace = new Workspace(root);
    const context = makeContext(workspace, `${server.baseUrl}/search?q={query}`);

    const markdown = await executeTool("web_fetch", { url: `${server.baseUrl}/page` }, context);
    assert.equal(markdown.isError, false);
    assert.match(markdown.output, /# Hello Page/);
    assert.match(markdown.output, /First paragraph with \*\*bold\*\* text\./);
    assert.match(markdown.output, /\[Example Link\]\(\/target\)/);
    assert.match(markdown.output, /- One/);
    assert.doesNotMatch(markdown.output, /evil\(\)/);
    assert.doesNotMatch(markdown.output, /\.hidden\{color:red\}/);

    const plain = await executeTool(
      "web_fetch",
      { url: `${server.baseUrl}/page`, format: "text" },
      context,
    );
    assert.equal(plain.isError, false);
    assert.match(plain.output, /Hello Page/);
    assert.doesNotMatch(plain.output, /<h1>/);
    assert.doesNotMatch(plain.output, /evil\(\)/);

    const raw = await executeTool(
      "web_fetch",
      { url: `${server.baseUrl}/page`, format: "html" },
      context,
    );
    assert.equal(raw.isError, false);
    assert.match(raw.output, /<h1>Hello Page<\/h1>/);

    const textFile = await executeTool("web_fetch", { url: `${server.baseUrl}/plain` }, context);
    assert.equal(textFile.isError, false);
    assert.match(textFile.output, /plain text body/);
    assert.match(textFile.output, /second line/);

    const missing = await executeTool("web_fetch", { url: `${server.baseUrl}/missing` }, context);
    assert.equal(missing.isError, true);
    assert.match(missing.output, /HTTP 404/);
    assert.match(missing.output, /not found here/);

    const badScheme = await executeTool("web_fetch", { url: "file:///C:/secret.txt" }, context);
    assert.equal(badScheme.isError, true);
    assert.match(badScheme.output, /http:\/\/ or https:\/\//);

    const longUrl = `${server.baseUrl}/page?secret=${"a".repeat(90)}&tail=end`;
    const descriptor = describeToolCall("web_fetch", { url: longUrl }, workspace);
    assert.equal(descriptor.kind, "fetch");
    assert.equal(descriptor.requiresPermission, true);
    assert.equal(descriptor.title, `Fetch ${longUrl} (approves ${server.baseUrl} for this conversation)`);
  } finally {
    await server.close();
    removeDir(root);
  }
});

test("web_search parses ranked results, honors limit, and encodes the query", async () => {
  const root = tempDir("websearch");
  const server = await startWebServer();
  try {
    const workspace = new Workspace(root);
    const context = makeContext(workspace, `${server.baseUrl}/search?q={query}`);

    const results = await executeTool("web_search", { query: "rust lang" }, context);
    assert.equal(results.isError, false);
    assert.match(results.output, /1\. First Result/);
    assert.match(results.output, /https:\/\/example\.com\/one/);
    assert.match(results.output, /First snippet text/);
    assert.match(results.output, /2\. Second Result/);
    assert.match(results.output, /https:\/\/example\.org\/two/);
    assert.match(results.output, /Second snippet/);
    assert.equal(server.queries.at(-1), "rust lang");

    const limited = await executeTool("web_search", { query: "rust lang", limit: 1 }, context);
    assert.equal(limited.isError, false);
    assert.match(limited.output, /1\. First Result/);
    assert.doesNotMatch(limited.output, /Second Result/);

    const none = await executeTool("web_search", { query: "nothing" }, context);
    assert.equal(none.isError, false);
    assert.match(none.output, /No web results for "nothing"/);

    const descriptor = describeToolCall("web_search", { query: "rust lang" }, workspace);
    assert.equal(descriptor.kind, "search");
    assert.equal(descriptor.requiresPermission, false);
  } finally {
    await server.close();
    removeDir(root);
  }
});

test("web_search parses JSON APIs and generic HTML search result layouts", async () => {
  const root = tempDir("websearch-generic");
  const server = http.createServer((request, response) => {
    const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          results: [
            { title: "JSON Hit", url: "https://example.com/json", content: "From SearXNG JSON" },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/article") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(
        '<article class="result"><h3><a href="https://example.org/article">Article Hit</a></h3><p>Article snippet</p></article>',
      );
      return;
    }
    if (parsed.pathname === "/malformed") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<article>".repeat(30_000));
      return;
    }
    if (parsed.pathname === "/many-h2") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<h2>No link</h2>".repeat(40_000));
      return;
    }
    if (parsed.pathname === "/unicode") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end('<p>İ</p><p>İ</p><h3><a href="https://example.org/uni">Unicode Hit</a></h3><p>Unicode snippet</p>');
      return;
    }
    if (parsed.pathname === "/unclosed-p") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end(`<article class="result"><a href="https://example.org/p">P Hit</a>${"<p>".repeat(25_000)}</article>`);
      return;
    }
    if (parsed.pathname === "/big-json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      const items = Array.from({ length: 20_000 }, (_, i) => ({
        title: `Result ${i}`,
        url: `https://example.com/item/${i}`,
        content: "snippet",
      }));
      response.end(JSON.stringify({ results: items }));
      return;
    }
    if (parsed.pathname === "/many-lt") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          results: [{ title: "LT Hit", url: "https://example.com/lt", content: "<".repeat(80_000) }],
        }),
      );
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      '<main><h3><a href="https://example.net/heading">Heading Hit</a></h3><p>Heading snippet</p></main>',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const workspace = new Workspace(root);
    const jsonRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/json?q={query}`));
    assert.equal(jsonRes.isError, false);
    assert.match(jsonRes.output, /1\. JSON Hit/);
    assert.match(jsonRes.output, /From SearXNG JSON/);

    const articleRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/article?q={query}`));
    assert.equal(articleRes.isError, false);
    assert.match(articleRes.output, /1\. Article Hit/);
    assert.match(articleRes.output, /Article snippet/);

    const headingRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/heading?q={query}`));
    assert.equal(headingRes.isError, false);
    assert.match(headingRes.output, /1\. Heading Hit/);
    assert.match(headingRes.output, /Heading snippet/);

    const startedAt = Date.now();
    const malformedRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/malformed?q={query}`));
    assert.equal(malformedRes.isError, false);
    assert.match(malformedRes.output, /No web results/);
    assert.ok(Date.now() - startedAt < 1000, "malformed HTML search response should parse in linear time");

    const h2StartedAt = Date.now();
    const manyH2Res = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/many-h2?q={query}`));
    assert.equal(manyH2Res.isError, false);
    assert.match(manyH2Res.output, /No web results/);
    assert.ok(Date.now() - h2StartedAt < 1000, "repeated h2 tags without h3 should parse in linear time");

    const unicodeRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/unicode?q={query}`));
    assert.equal(unicodeRes.isError, false);
    assert.match(unicodeRes.output, /1\. Unicode Hit/);
    assert.match(unicodeRes.output, /Unicode snippet/);

    const pStartedAt = Date.now();
    const unclosedPRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/unclosed-p?q={query}`));
    assert.equal(unclosedPRes.isError, false);
    assert.match(unclosedPRes.output, /1\. P Hit/);
    assert.ok(Date.now() - pStartedAt < 1000, "article with many unclosed <p> tags should parse in linear time");

    const jsonStartedAt = Date.now();
    const bigJsonRes = await executeTool("web_search", { query: "test", limit: 2 }, makeContext(workspace, `${baseUrl}/big-json?q={query}`));
    assert.equal(bigJsonRes.isError, false);
    assert.match(bigJsonRes.output, /1\. Result 0/);
    assert.match(bigJsonRes.output, /2\. Result 1/);
    assert.doesNotMatch(bigJsonRes.output, /Result 2/);
    assert.ok(Date.now() - jsonStartedAt < 1000, "large JSON search results should deduplicate in linear time");

    const ltStartedAt = Date.now();
    const manyLtRes = await executeTool("web_search", { query: "test" }, makeContext(workspace, `${baseUrl}/many-lt?q={query}`));
    assert.equal(manyLtRes.isError, false);
    assert.match(manyLtRes.output, /1\. LT Hit/);
    assert.ok(Date.now() - ltStartedAt < 1000, "repeated '<' chars in snippet should strip in linear time");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("web_fetch and web_search block local, private, link-local, multicast, and redirected targets by default", async () => {
  const root = tempDir("web-ssrf");
  const server = await startWebServer();
  const originalLookup = dns.lookup;
  const originalRequest = http.request;
  try {
    const workspace = new Workspace(root);
    const defaultContext = makeContext(workspace, `${server.baseUrl}/search?q={query}`, {
      allowLocalWebRequests: false,
    });
    const omittedContext = {
      workspace,
      config: { webSearchUrl: `${server.baseUrl}/search?q={query}`, shellTimeoutMs: 5000 },
      signal: new AbortController().signal,
    };

    const blockedUrls = [
      `${server.baseUrl}/page`,
      "http://localhost/page",
      "http://localhost./page",
      "http://sub.localhost/page",
      "http://[::1]/page",
      "http://[::ffff:127.0.0.1]/page",
      "http://[::ffff:7f00:1]/page",
      "http://[64:ff9b::127.0.0.1]/page",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://224.0.0.1/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[ff02::1]/",
    ];
    for (const url of blockedUrls) {
      const result = await executeTool("web_fetch", { url }, defaultContext);
      assert.equal(result.isError, true, `expected ${url} to be blocked`);
      assert.match(result.output, /Blocked web request/i, `unexpected error for ${url}: ${result.output}`);
    }
    const omittedFetch = await executeTool("web_fetch", { url: `${server.baseUrl}/page` }, omittedContext);
    assert.equal(omittedFetch.isError, true);
    assert.match(omittedFetch.output, /Blocked web request/i);

    const blockedSearch = await executeTool("web_search", { query: "test" }, defaultContext);
    assert.equal(blockedSearch.isError, true);
    assert.match(blockedSearch.output, /Blocked web request/i);

    const makeMockRequest = (statusCode, headers, body = "") => {
      const req = new EventEmitter();
      req.end = () => {
        const res = Readable.from(body.length > 0 ? [Buffer.from(body)] : []);
        res.statusCode = statusCode;
        res.statusMessage = statusCode === 302 ? "Found" : "OK";
        res.headers = headers;
        process.nextTick(() => req.emit("response", res));
      };
      return req;
    };

    // Redirect hops must be rechecked.
    const redirects = [
      { target: `${server.baseUrl}/page`, pattern: /Blocked web request/i },
      { target: "file:///etc/passwd", pattern: /http:\/\/ or https:\/\//i },
      { target: "http://169.254.169.254/latest/meta-data/", pattern: /Blocked web request/i },
    ];
    for (const { target, pattern } of redirects) {
      http.request = (options, cb) => {
        assert.equal(options.hostname, "93.184.216.34");
        const req = makeMockRequest(302, { location: target });
        if (cb) req.on("response", cb);
        return req;
      };
      const redirected = await executeTool("web_fetch", { url: "http://93.184.216.34/start" }, defaultContext);
      assert.equal(redirected.isError, true, `expected redirect to ${target} to fail`);
      assert.match(redirected.output, pattern);
    }

    // DNS rebinding: lookup runs once, and the request is pinned to that validated IP
    // while keeping the original hostname.
    let lookupCalls = 0;
    let seenHostname = "";
    let pinnedSingle = null;
    let pinnedAll = null;
    dns.lookup = async () => {
      lookupCalls += 1;
      return lookupCalls === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    };
    http.request = (options, cb) => {
      seenHostname = options.hostname;
      options.lookup(options.hostname, {}, (_err, addr, family) => {
        pinnedSingle = { addr, family };
      });
      options.lookup(options.hostname, { all: true }, (_err, list) => {
        pinnedAll = list;
      });
      const req = makeMockRequest(200, { "content-type": "text/plain" }, "pinned ok");
      if (cb) req.on("response", cb);
      return req;
    };
    const pinnedRes = await executeTool("web_fetch", { url: "http://rebind.example/data" }, defaultContext);
    assert.equal(pinnedRes.isError, false);
    assert.match(pinnedRes.output, /pinned ok/);
    assert.equal(lookupCalls, 1);
    assert.equal(seenHostname, "rebind.example");
    assert.deepEqual(pinnedSingle, { addr: "93.184.216.34", family: 4 });
    assert.deepEqual(pinnedAll, [{ address: "93.184.216.34", family: 4 }]);

    // Stalled DNS lookup honors cancellation and timeout_ms.
    dns.lookup = () => new Promise(() => {});
    const cancelController = new AbortController();
    const cancelContext = {
      ...defaultContext,
      signal: cancelController.signal,
    };
    const cancelStart = Date.now();
    setTimeout(() => cancelController.abort(), 50);
    await assert.rejects(
      executeTool("web_fetch", { url: "http://hang.example/" }, cancelContext),
      (error) => error.name === "AbortError",
    );
    assert.ok(Date.now() - cancelStart < 1000, "cancelled DNS lookup should abort promptly");

    const timeoutStart = Date.now();
    const timedOut = await executeTool(
      "web_fetch",
      { url: "http://hang-timeout.example/", timeout_ms: 1000 },
      defaultContext,
    );
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.output, /timed out after 1000 ms/i);
    assert.ok(Date.now() - timeoutStart < 2000, "stalled DNS lookup should honor timeout_ms");
  } finally {
    dns.lookup = originalLookup;
    http.request = originalRequest;
    await server.close();
    removeDir(root);
  }
});

test("web_fetch stops promptly when a stalled gzip response is cancelled or times out", async () => {
  const root = tempDir("web-gzip-stall");
  const sockets = new Set();
  const gzipServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" });
    // Send gzip header only, then stall the body.
    res.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]));
  });
  gzipServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => gzipServer.listen(0, "127.0.0.1", resolve));
  const gzipUrl = `http://127.0.0.1:${gzipServer.address().port}/stalled`;
  try {
    const workspace = new Workspace(root);
    const baseCtx = makeContext(workspace, `${gzipUrl}?q={query}`, { allowLocalWebRequests: true });

    const cancelController = new AbortController();
    const cancelStart = Date.now();
    setTimeout(() => cancelController.abort(), 50);
    await assert.rejects(
      executeTool("web_fetch", { url: gzipUrl }, { ...baseCtx, signal: cancelController.signal }),
      (error) => error.name === "AbortError",
    );
    assert.ok(Date.now() - cancelStart < 1000, "cancelled gzip response should abort promptly");

    const timeoutStart = Date.now();
    const timedOut = await executeTool("web_fetch", { url: gzipUrl, timeout_ms: 1000 }, baseCtx);
    assert.equal(timedOut.isError, true);
    assert.match(timedOut.output, /timed out after 1000 ms/i);
    assert.ok(Date.now() - timeoutStart < 2000, "stalled gzip response should honor timeout_ms");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => gzipServer.close(resolve));
    removeDir(root);
  }
});

test("web_fetch closes sockets promptly on decompression failure and redirects", async () => {
  const root = tempDir("web-close-cleanup");
  const sockets = new Set();
  let badGzipClosed = false;
  let redirectClosed = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/bad-gzip") {
      req.socket.once("close", () => { badGzipClosed = true; });
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip" });
      res.write(Buffer.from("not-valid-gzip-data"));
      // Keep the response open.
      return;
    }
    if (req.url === "/redirect") {
      req.socket.once("close", () => { redirectClosed = true; });
      res.writeHead(302, { Location: "http://127.0.0.1:9/blocked", Connection: "close" });
      res.write("draining-body");
      // Keep the response open after sending redirect headers.
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const waitClosed = async (predicate) => {
    const deadline = Date.now() + 1000;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return predicate();
  };
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, `${baseUrl}/search?q={query}`, { allowLocalWebRequests: true });
    const badGzip = await executeTool("web_fetch", { url: `${baseUrl}/bad-gzip`, timeout_ms: 5000 }, ctx);
    assert.equal(badGzip.isError, true);
    assert.match(badGzip.output, /incorrect header check|could not read web response/i);
    assert.equal(await waitClosed(() => badGzipClosed), true, "malformed gzip socket should close promptly");

    const redirected = await executeTool("web_fetch", { url: `${baseUrl}/redirect`, timeout_ms: 5000 }, ctx);
    assert.equal(redirected.isError, true);
    assert.equal(await waitClosed(() => redirectClosed), true, "redirect socket should close promptly");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("web_fetch preserves indentation inside pre/code blocks for markdown and plain text", async () => {
  const root = tempDir("webfetch-pre");
  const html = [
    "<!doctype html><html><body>",
    "<p>Python   example:</p>",
    '<pre><code class="language-python"><span class="kw">def</span> greet(name):\n    if name:\n        print(f"Hi &lt;{name}&gt;")\n</code></pre>',
    "<p>YAML config:</p>",
    "<pre>services:\n  web:\n    ports:\n      - 8080:80\n</pre>",
    "<pre><code>```nested```\n  indented\n</code></pre>",
    "</body></html>",
  ].join("");
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, `${baseUrl}/search?q={query}`, { allowLocalWebRequests: true });

    const md = await executeTool("web_fetch", { url: `${baseUrl}/code`, format: "markdown" }, ctx);
    assert.equal(md.isError, false);
    assert.match(md.output, /Python example:/);
    assert.ok(
      md.output.includes('```python\ndef greet(name):\n    if name:\n        print(f"Hi <{name}>")\n```'),
      `expected fenced Python block with indentation preserved, got:\n${md.output}`,
    );
    assert.ok(
      md.output.includes("```\nservices:\n  web:\n    ports:\n      - 8080:80\n```"),
      `expected fenced YAML block with indentation preserved, got:\n${md.output}`,
    );
    assert.ok(
      md.output.includes("````\n```nested```\n  indented\n````"),
      `expected longer fence around nested backticks, got:\n${md.output}`,
    );

    const text = await executeTool("web_fetch", { url: `${baseUrl}/code`, format: "text" }, ctx);
    assert.equal(text.isError, false);
    assert.ok(
      text.output.includes('def greet(name):\n    if name:\n        print(f"Hi <{name}>")'),
      `expected plain text Python indentation preserved, got:\n${text.output}`,
    );
    assert.ok(
      text.output.includes("services:\n  web:\n    ports:\n      - 8080:80"),
      `expected plain text YAML indentation preserved, got:\n${text.output}`,
    );

    // Many <pre> blocks render in linear time, and entity-decoded tokens, linked <pre>, empty <pre>, or intentional blank lines work cleanly.
    const manyHtml =
      `<!doctype html><html><body><p>before-empty</p><pre></pre><p>after-empty</p><pre>&#80;HPREBLOCK_0_END</pre><pre>\n\n  keep blank above\n\n</pre><a href="/x"><pre>def f():\n    return 1\n</pre></a>${"<pre><code>  x</code></pre>".repeat(5000)}</body></html>`;
    const manyServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(manyHtml);
    });
    await new Promise((resolve) => manyServer.listen(0, "127.0.0.1", resolve));
    const manyUrl = `http://127.0.0.1:${manyServer.address().port}/many`;
    try {
      const started = Date.now();
      const manyRes = await executeTool("web_fetch", { url: manyUrl, format: "markdown" }, ctx);
      assert.equal(manyRes.isError, false);
      assert.ok(Date.now() - started < 5000, "rendering 5000 pre blocks should be linear time");
      assert.ok(manyRes.output.includes("before-empty\n\nafter-empty"), "empty <pre></pre> should not emit an empty code fence");
      assert.ok(manyRes.output.includes("```\nPHPREBLOCK_0_END\n```"));
      assert.ok(manyRes.output.includes("```\n\n  keep blank above\n\n```"));
      assert.ok(manyRes.output.includes("```\ndef f():\n    return 1\n```"));
      assert.ok(!manyRes.output.includes("[/x](/x)"), "empty <a> wrapper before <pre> should not emit a stray link");
    } finally {
      await new Promise((resolve) => manyServer.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("webFetchSiteKey normalizes origins and web_fetch blocks unapproved cross-site redirects", async () => {
  const { webFetchSiteKey } = await import("../dist/tools.js");
  assert.equal(webFetchSiteKey("HTTPS://Example.COM.:443/path?q=1"), "https://example.com");
  assert.equal(webFetchSiteKey("http://Example.com:8080/a"), "http://example.com:8080");
  assert.notEqual(webFetchSiteKey("https://example.com/a"), webFetchSiteKey("http://example.com/a"));
  assert.notEqual(webFetchSiteKey("https://example.com/a"), webFetchSiteKey("https://example.com.evil.com/a"));

  const root = tempDir("webfetch-redir-site");
  let siteBHits = 0;
  const siteB = http.createServer((_req, res) => {
    siteBHits += 1;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("site B secret sink");
  });
  await new Promise((resolve) => siteB.listen(0, "127.0.0.1", resolve));
  const siteBUrl = `http://127.0.0.1:${siteB.address().port}`;
  const siteA = http.createServer((req, res) => {
    if (req.url === "/same") {
      res.writeHead(302, { Location: "/ok" });
      res.end();
      return;
    }
    if (req.url === "/cross") {
      res.writeHead(302, { Location: `${siteBUrl}/leak?token=secret` });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("site A ok");
  });
  await new Promise((resolve) => siteA.listen(0, "127.0.0.1", resolve));
  const siteAUrl = `http://127.0.0.1:${siteA.address().port}`;
  try {
    const workspace = new Workspace(root);
    const approved = new Set([webFetchSiteKey(siteAUrl)]);
    const ctx = {
      ...makeContext(workspace, `${siteAUrl}/search?q={query}`, { allowLocalWebRequests: true }),
      isWebSiteApproved: (siteKey) => approved.has(siteKey),
    };
    const same = await executeTool("web_fetch", { url: `${siteAUrl}/same` }, ctx);
    assert.equal(same.isError, false);
    assert.match(same.output, /site A ok/);

    const cross = await executeTool("web_fetch", { url: `${siteAUrl}/cross` }, ctx);
    assert.equal(cross.isError, true);
    assert.match(cross.output, /Blocked redirect to unapproved website/);
    assert.ok(cross.output.includes(`${siteBUrl}/leak?token=secret`));
    assert.equal(siteBHits, 0);
  } finally {
    await new Promise((resolve) => siteA.close(resolve));
    await new Promise((resolve) => siteB.close(resolve));
    removeDir(root);
  }
});
