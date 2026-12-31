import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";

import { clearWebPageCache, clearWebSearchCache, describeToolCall, executeTool, executeWebSearchQuery, resetDuckDuckGoGuard, TOOL_DEFINITIONS } from "../dist/tools.js";
import { buildSystemPrompt } from "../dist/prompt.js";
import { getCachedWebSearch, setCachedWebSearch } from "../dist/tools/web/cache.js";
import { DEFAULT_DDG_COOLDOWN_MS, getDuckDuckGoCooldownRemainingMs } from "../dist/tools/web/ddgGuard.js";
import { isTransientWebError, WebTransportError } from "../dist/tools/web/http.js";
import { Workspace } from "../dist/workspace.js";

test("web fallback distinguishes temporary socket failures from certificate and TLS failures", () => {
  const requestError = (code) => new WebTransportError("request failed", "network", {
    cause: Object.assign(new Error("request failed"), { code }),
  });
  assert.equal(isTransientWebError(requestError("ECONNREFUSED")), true);
  assert.equal(isTransientWebError(requestError("ECONNRESET")), true);
  assert.equal(isTransientWebError(requestError("CERT_HAS_EXPIRED")), false);
  assert.equal(isTransientWebError(requestError("DEPTH_ZERO_SELF_SIGNED_CERT")), false);
  assert.equal(isTransientWebError(requestError("ERR_TLS_CERT_ALTNAME_INVALID")), false);
});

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
    assert.match(markdown.output, /Title: Test Page/);
    assert.match(markdown.output, /# Hello Page/);
    assert.match(markdown.output, /First paragraph with \*\*bold\*\* text\./);
    assert.ok(markdown.output.includes(`[Example Link](${server.baseUrl}/target)`));
    assert.match(markdown.output, /- One\n- Two/);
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

test("web_fetch focuses on main content, converts tables/lists/entities/quotes, resolves URLs, and supports full_page", async () => {
  clearWebPageCache();
  const root = tempDir("webfetch-rich");
  const html = [
    "<!doctype html><html><head><title>API Guide</title><base href=\"/docs/v2/\"></head><body>",
    "<nav><a href=\"/home\">Home Nav</a><a href=\"/pricing\">Pricing Nav</a></nav>",
    "<aside>Sidebar Promo</aside>",
    "<main>",
    "<h1>Getting Started &rarr; Ready</h1>",
    "<p>Caf&eacute; &bull; Price: &euro;10 &mdash; <code>a `tick` b</code></p>",
    "<div hidden>Secret hidden block</div>",
    '<div aria-hidden="true">Aria hidden block</div>',
    '<div style="display: none">CSS hidden block</div>',
    "<blockquote><p>Important quote line.</p></blockquote>",
    "<hr>",
    "<table><thead><tr><th>Flag</th><th>Effect</th></tr></thead><tbody>",
    '<tr><td><code>--fast</code></td><td>Runs <a href="perf.html">fast | mode</a></td></tr>',
    "<tr><td><code>--quiet</code></td><td>Less output</td></tr>",
    "</tbody></table>",
    '<ol start="3"><li>Third step<ul><li>Nested detail</li></ul></li><li>Fourth step</li></ol>',
    "</main>",
    "<footer>Copyright Footer</footer>",
    "</body></html>",
  ].join("");
  const server = http.createServer((req, res) => {
    if (req.url === "/json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end('{"name":"pocket","items":[1,2]}');
      return;
    }
    if (req.url === "/latin1") {
      res.writeHead(200, { "Content-Type": "text/html; charset=windows-1252" });
      res.end(Buffer.from("<p>Caf\xe9 \x8010</p>", "latin1"));
      return;
    }
    if (req.url === "/malformed-headers") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`${"<header>".repeat(30_000)}<h1>Still Linear</h1>`);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, `${baseUrl}/search?q={query}`, { allowLocalWebRequests: true });

    const md = await executeTool("web_fetch", { url: `${baseUrl}/guide` }, ctx);
    assert.equal(md.isError, false);
    assert.match(md.output, /Title: API Guide/);
    assert.match(md.output, /# Getting Started → Ready/);
    assert.ok(md.output.includes("Café • Price: €10 — ``a `tick` b``"));
    assert.ok(md.output.includes("> Important quote line."));
    assert.ok(md.output.includes("---"));
    assert.ok(md.output.includes("| Flag | Effect |"));
    assert.ok(md.output.includes("| --- | --- |"));
    assert.ok(md.output.includes(`| \`--fast\` | Runs [fast \\| mode](${baseUrl}/docs/v2/perf.html) |`));
    assert.ok(md.output.includes("3. Third step\n   - Nested detail\n4. Fourth step"));
    assert.doesNotMatch(md.output, /Home Nav|Sidebar Promo|Copyright Footer|Secret hidden|Aria hidden|CSS hidden/);

    const full = await executeTool("web_fetch", { url: `${baseUrl}/guide`, full_page: true }, ctx);
    assert.equal(full.isError, false);
    assert.match(full.output, /Home Nav/);
    assert.match(full.output, /Copyright Footer/);

    const jsonRes = await executeTool("web_fetch", { url: `${baseUrl}/json` }, ctx);
    assert.equal(jsonRes.isError, false);
    assert.ok(jsonRes.output.includes('{\n  "name": "pocket",\n  "items": [\n    1,\n    2\n  ]\n}'));

    const latin1Res = await executeTool("web_fetch", { url: `${baseUrl}/latin1` }, ctx);
    assert.equal(latin1Res.isError, false);
    assert.ok(latin1Res.output.includes("Café €10"));

    const started = Date.now();
    const malformed = await executeTool("web_fetch", { url: `${baseUrl}/malformed-headers` }, ctx);
    assert.equal(malformed.isError, false);
    assert.match(malformed.output, /# Still Linear/);
    assert.ok(Date.now() - started < 1500, "malformed unclosed headers should render in linear time");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("web_fetch handles images, PDFs, and unsupported binary downloads without garbled text", async () => {
  clearWebPageCache();
  const root = tempDir("webfetch-binary");
  // Minimal 1x1 PNG header + bytes
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
  let zipBytesSent = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/img") {
      res.writeHead(200, { "Content-Type": "image/png" });
      // Stream in tiny 4-byte chunks to verify magic-byte detection waits for enough bytes.
      for (let i = 0; i < pngBytes.length; i += 4) {
        res.write(pngBytes.subarray(i, i + 4));
      }
      res.end();
      return;
    }
    if (req.url === "/doc") {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": 'attachment; filename="manual.pdf"',
      });
      res.end(pdfBytes);
      return;
    }
    if (req.url === "/archive.zip") {
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": "52428800",
        "Content-Disposition": 'attachment; filename="release.zip"',
      });
      const chunk = Buffer.alloc(1024, 0x50);
      zipBytesSent += chunk.length;
      res.write(chunk);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, `${baseUrl}/search?q={query}`, { allowLocalWebRequests: true });

    const imgRes = await executeTool("web_fetch", { url: `${baseUrl}/img` }, { ...ctx, supportsImages: true });
    assert.equal(imgRes.isError, false);
    assert.equal(imgRes.images?.length, 1);
    assert.equal(imgRes.images[0].mimeType, "image/png");
    assert.equal(Buffer.from(imgRes.images[0].data, "base64").equals(pngBytes), true);

    const noImgRes = await executeTool("web_fetch", { url: `${baseUrl}/img` }, { ...ctx, supportsImages: false });
    assert.equal(noImgRes.isError, true);
    assert.match(noImgRes.output, /does not support image input/i);

    const pdfRes = await executeTool("web_fetch", { url: `${baseUrl}/doc` }, ctx);
    assert.equal(pdfRes.isError, false);
    assert.equal(pdfRes.file?.mimeType, "application/pdf");
    assert.equal(pdfRes.file?.filename, "manual.pdf");
    assert.equal(Buffer.from(pdfRes.file.data, "base64").equals(pdfBytes), true);

    const zipRes = await executeTool("web_fetch", { url: `${baseUrl}/archive.zip` }, ctx);
    assert.equal(zipRes.isError, false);
    assert.match(zipRes.output, /application\/zip/);
    assert.match(zipRes.output, /release\.zip/);
    assert.match(zipRes.output, /Binary file download cannot be displayed as text/);
    assert.ok(zipBytesSent < 64 * 1024, "should not download full unsupported binary");
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("web_fetch caches pages for pagination and in-page search, honors no_cache, and respects site approvals", async () => {
  clearWebPageCache();
  const root = tempDir("webfetch-cache-paging");
  let hits = 0;
  const paragraphs = Array.from(
    { length: 80 },
    (_, i) => `<p>Section ${i}: ${i === 42 ? "UNIQUE_NEEDLE_TOKEN_42 appears right here." : "Standard documentation paragraph content for paging test."}</p>`,
  ).join("\n");
  const server = http.createServer((req, res) => {
    if (req.url === "/long") {
      hits += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<html><body><main>${paragraphs}</main></body></html>`);
      return;
    }
    if (req.url === "/spa") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end('<html><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script></body></html>');
      return;
    }
    if (req.url === "/rate-limited") {
      res.writeHead(429, { "Content-Type": "text/html; charset=utf-8", "Retry-After": "45" });
      res.end("<html><body><h1>Too Many Requests</h1><p>Please slow down.</p></body></html>");
      return;
    }
    if (req.url === "/cf-retry") {
      const ua = req.headers["user-agent"] ?? "";
      if (ua.includes("Chrome/")) {
        res.writeHead(403, { "Content-Type": "text/html", "cf-mitigated": "challenge" });
        res.end("<html><body>Just a moment...</body></html>");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("recovered after anti-bot retry");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, `${baseUrl}/search?q={query}`, { allowLocalWebRequests: true });

    const first = await executeTool("web_fetch", { url: `${baseUrl}/long`, max_chars: 1200 }, ctx);
    assert.equal(first.isError, false);
    assert.equal(hits, 1);
    assert.equal(first.rawOutput.hasMore, true);
    assert.match(first.output, /Call web_fetch again with offset:/);

    const nextOffset = first.rawOutput.endOffset;
    const second = await executeTool("web_fetch", { url: `${baseUrl}/long`, offset: nextOffset, max_chars: 1200 }, ctx);
    assert.equal(second.isError, false);
    assert.equal(hits, 1, "second page should come from cache");
    assert.match(second.output, /Status: 200 \(cached\)/);

    const found = await executeTool("web_fetch", { url: `${baseUrl}/long`, search: "UNIQUE_NEEDLE_TOKEN_42" }, ctx);
    assert.equal(found.isError, false);
    assert.equal(hits, 1, "in-page search should come from cache");
    assert.match(found.output, /Found 1 match for "UNIQUE_NEEDLE_TOKEN_42"/);
    assert.match(found.output, /Section 42: UNIQUE_NEEDLE_TOKEN_42/);

    const refreshed = await executeTool("web_fetch", { url: `${baseUrl}/long`, no_cache: true, max_chars: 1200 }, ctx);
    assert.equal(refreshed.isError, false);
    assert.equal(hits, 2, "no_cache should re-fetch from server");

    const spa = await executeTool("web_fetch", { url: `${baseUrl}/spa` }, ctx);
    assert.equal(spa.isError, false);
    assert.match(spa.output, /JavaScript/i);

    const limited = await executeTool("web_fetch", { url: `${baseUrl}/rate-limited` }, ctx);
    assert.equal(limited.isError, true);
    assert.match(limited.output, /HTTP 429/);
    assert.match(limited.output, /Retry-After: 45/);
    assert.match(limited.output, /Too Many Requests/);
    assert.doesNotMatch(limited.output, /<html>/);

    const retried = await executeTool("web_fetch", { url: `${baseUrl}/cf-retry` }, ctx);
    assert.equal(retried.isError, false);
    assert.match(retried.output, /recovered after anti-bot retry/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("web_search supports DuckDuckGo Lite, filters ads, detects bot blocks, supports key-based providers, fallback, and domain filters", async () => {
  const root = tempDir("websearch-providers");
  const seenRequests = [];
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyStr = Buffer.concat(chunks).toString("utf8");
    seenRequests.push({
      path: parsed.pathname,
      method: req.method,
      headers: req.headers,
      search: parsed.search,
      body: bodyStr,
    });

    if (parsed.pathname === "/ddg-html-ads") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        '<div class="result result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=spam.example">Buy Spam</a><a class="result__snippet">Ad snippet</a></div>' +
          '<div class="result"><a class="result__a" href="https://docs.python.org/3/">Python Docs</a><div class="result__snippet">Official Python documentation</div></div>',
      );
      return;
    }
    if (parsed.pathname === "/ddg-lite") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        "<table>" +
          '<tr class="result-sponsored"><td><a class="result-link" href="https://duckduckgo.com/y.js?ad_provider=test">Sponsored Ad</a></td></tr>' +
          '<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fdocs">Node.js Docs</a></td></tr>' +
          '<tr><td class="result-snippet">Node.js API documentation</td></tr>' +
          "</table>",
      );
      return;
    }
    if (parsed.pathname === "/ddg-blocked") {
      res.writeHead(202, { "Content-Type": "text/html" });
      res.end("<html><body><div class=\"anomaly-modal\">Unfortunately, bots use DuckDuckGo too.</div></body></html>");
      return;
    }
    if (parsed.pathname === "/tavily") {
      if (req.headers.authorization !== "Bearer tvly-secret-123") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end('{"error":"Invalid API key"}');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            { title: "Tavily Docs Hit", url: "https://docs.python.org/3/library/os.html", content: "OS module docs" },
            { title: "Blocked Site Hit", url: "https://spam.example/os", content: "Spam hit" },
            { title: "Lookalike Hit", url: "https://evil-docs.python.org/os", content: "Lookalike" },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/exa") {
      if (req.headers["x-api-key"] !== "exa-key-456") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            { title: "Exa Semantic Hit", url: "https://exa.example/post", highlights: ["First highlight.", "Second highlight."] },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/brave") {
      if (req.headers["x-subscription-token"] !== "brave-tok-789") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          web: { results: [{ title: "Brave Hit", url: "https://brave.example/a", description: "Brave desc" }] },
        }),
      );
      return;
    }
    if (parsed.pathname === "/serper") {
      if (req.headers["x-api-key"] !== "serper-key") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          organic: [{ title: "Serper Google Hit", url: undefined, link: "https://google-hit.example/1", snippet: "Google snippet" }],
        }),
      );
      return;
    }
    if (parsed.pathname === "/serpapi") {
      if (parsed.searchParams.get("api_key") !== "serpapi-secret-key") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"error":"Invalid API key: serpapi-secret-key"}');
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          organic_results: [{ title: "SerpApi Hit", link: "https://serpapi-hit.example/1", snippet: "SerpApi snippet" }],
        }),
      );
      return;
    }
    if (parsed.pathname === "/kagi") {
      if (req.headers.authorization !== "Bot kagi-tok") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { t: 1, list: ["related query"] },
            { t: 0, title: "Kagi Hit", url: "https://kagi-hit.example/1", snippet: "Kagi snippet" },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/gemini") {
      if (req.headers["x-goog-api-key"] !== "gem-key") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: "Node 24 includes built-in zstd support." }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: "https://nodejs.org/en/blog", title: "Node.js Blog" } },
                ],
                groundingSupports: [
                  { segment: { text: "Node 24 adds zstd." }, groundingChunkIndices: [0] },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);

    // Ad filtering on DuckDuckGo HTML
    const ddgAds = await executeTool(
      "web_search",
      { query: "python" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "duckduckgo", url: `${baseUrl}/ddg-html-ads?q={query}` }],
      }),
    );
    assert.equal(ddgAds.isError, false);
    assert.match(ddgAds.output, /Python Docs/);
    assert.doesNotMatch(ddgAds.output, /Buy Spam|y\.js/);

    // DuckDuckGo Lite parsing + ad filtering
    const ddgLite = await executeTool(
      "web_search",
      { query: "node" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "duckduckgo_lite", url: `${baseUrl}/ddg-lite?q={query}` }],
      }),
    );
    assert.equal(ddgLite.isError, false);
    assert.match(ddgLite.output, /1\. Node\.js Docs/);
    assert.match(ddgLite.output, /https:\/\/nodejs\.org\/docs/);
    assert.match(ddgLite.output, /Node\.js API documentation/);
    assert.doesNotMatch(ddgLite.output, /Sponsored Ad/);

    // Bot challenge reported as error instead of "No web results"
    const blocked = await executeTool(
      "web_search",
      { query: "node" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "duckduckgo", url: `${baseUrl}/ddg-blocked?q={query}` }],
      }),
    );
    assert.equal(blocked.isError, true);
    assert.match(blocked.output, /bot challenge|rate limit|HTTP 202/i);

    // Fallback from blocked DuckDuckGo -> Tavily + allowed/blocked domain filtering
    const fallback = await executeTool(
      "web_search",
      { query: "os module", allowed_domains: ["docs.python.org"], blocked_domains: ["spam.example"] },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "duckduckgo", url: `${baseUrl}/ddg-blocked?q={query}` },
          { type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-secret-123" },
        ],
      }),
    );
    assert.equal(fallback.isError, false);
    assert.match(fallback.output, /Search via Tavily after fallback from DuckDuckGo/);
    assert.match(fallback.output, /Tavily Docs Hit/);
    assert.doesNotMatch(fallback.output, /Blocked Site Hit|Lookalike Hit/);

    // Exa, Brave, Serper, SerpApi, Kagi, Gemini
    const exaRes = await executeTool(
      "web_search",
      { query: "semantic" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "exa", url: `${baseUrl}/exa`, apiKey: "exa-key-456" }],
      }),
    );
    assert.equal(exaRes.isError, false);
    assert.match(exaRes.output, /Exa Semantic Hit/);
    assert.match(exaRes.output, /First highlight\. … Second highlight\./);

    const braveRes = await executeTool(
      "web_search",
      { query: "brave" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "brave", url: `${baseUrl}/brave`, apiKey: "brave-tok-789" }],
      }),
    );
    assert.equal(braveRes.isError, false);
    assert.match(braveRes.output, /Brave Hit/);

    const serperRes = await executeTool(
      "web_search",
      { query: "google" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "serper", url: `${baseUrl}/serper`, apiKey: "serper-key" }],
      }),
    );
    assert.equal(serperRes.isError, false);
    assert.match(serperRes.output, /Serper Google Hit/);

    const serpApiRes = await executeTool(
      "web_search",
      { query: "google" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "serpapi", url: `${baseUrl}/serpapi`, apiKey: "serpapi-secret-key" }],
      }),
    );
    assert.equal(serpApiRes.isError, false);
    assert.match(serpApiRes.output, /SerpApi Hit/);

    // SerpApi error redacts API key
    const serpApiFail = await executeTool(
      "web_search",
      { query: "google" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "serpapi", url: `${baseUrl}/serpapi`, apiKey: "wrong-key-999" }],
      }),
    );
    assert.equal(serpApiFail.isError, true);
    assert.match(serpApiFail.output, /Invalid API key/);
    assert.doesNotMatch(serpApiFail.output, /wrong-key-999/);

    const kagiRes = await executeTool(
      "web_search",
      { query: "kagi" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "kagi", url: `${baseUrl}/kagi`, apiKey: "kagi-tok" }],
      }),
    );
    assert.equal(kagiRes.isError, false);
    assert.match(kagiRes.output, /Kagi Hit/);

    const geminiRes = await executeTool(
      "web_search",
      { query: "node 24 zstd" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "gemini", url: `${baseUrl}/gemini`, apiKey: "gem-key" }],
      }),
    );
    assert.equal(geminiRes.isError, false);
    assert.match(geminiRes.output, /Node 24 includes built-in zstd support/);
    assert.match(geminiRes.output, /Node\.js Blog/);
    assert.match(geminiRes.output, /https:\/\/nodejs\.org\/en\/blog/);

    // All providers failing returns a combined breakdown
    const allFail = await executeTool(
      "web_search",
      { query: "fail" },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "duckduckgo", url: `${baseUrl}/ddg-blocked?q={query}` },
          { type: "tavily", url: `${baseUrl}/tavily`, apiKey: "bad-key" },
        ],
      }),
    );
    assert.equal(allFail.isError, true);
    assert.match(allFail.output, /All configured web search providers failed/);
    assert.match(allFail.output, /DuckDuckGo:/);
    assert.match(allFail.output, /Tavily:/);
    assert.doesNotMatch(allFail.output, /bad-key/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("regression: custom search headers are stripped on cross-origin redirect, malformed JSON triggers fallback, Gemini filters redirect domains, in-page search respects max_chars, and main extraction skips scripts/comments", async () => {
  clearWebPageCache();
  const root = tempDir("web-review-regressions");

  let redirectedHeaders = null;
  const destServer = http.createServer((req, res) => {
    redirectedHeaders = req.headers;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        results: [{ title: "Redirected Result", url: "https://example.com/r", content: "ok" }],
      }),
    );
  });
  await new Promise((resolve) => destServer.listen(0, "127.0.0.1", resolve));
  const destBase = `http://127.0.0.1:${destServer.address().port}`;

  const mainSockets = new Set();
  const mainServer = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/custom-redirect") {
      res.writeHead(302, { Location: `${destBase}/target` });
      res.end();
      return;
    }
    if (parsed.pathname === "/malformed-tavily") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{not valid json");
      return;
    }
    if (parsed.pathname === "/unexpected-tavily") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, message: "wrong shape" }));
      return;
    }
    if (parsed.pathname === "/unexpected-custom") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "upstream unavailable" }));
      return;
    }
    if (parsed.pathname === "/fallback-ok") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [{ title: "Fallback Success", url: "https://example.org/fb", content: "recovered" }],
        }),
      );
      return;
    }
    if (parsed.pathname === "/grounding-api-redirect/docs") {
      res.writeHead(302, { Location: "https://docs.python.org/3/library/os.html" });
      res.end();
      return;
    }
    if (parsed.pathname === "/grounding-api-redirect/deceptive") {
      res.writeHead(302, { Location: "https://spam.example/bad" });
      res.end();
      return;
    }
    if (parsed.pathname === "/grounding-api-redirect/dead") {
      res.writeHead(500);
      res.end();
      return;
    }
    if (parsed.pathname === "/grounding-api-redirect/hang") {
      // Never respond so cancellation during redirect resolution can be tested.
      return;
    }
    if (parsed.pathname === "/gemini-deceptive-only") {
      const origin = `http://127.0.0.1:${mainServer.address().port}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: `${origin}/grounding-api-redirect/deceptive`, title: "trusted.example" } },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/gemini-all-dead") {
      const origin = `http://127.0.0.1:${mainServer.address().port}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: `${origin}/grounding-api-redirect/dead`, title: "Dead Link" } },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/gemini-hang") {
      const origin = `http://127.0.0.1:${mainServer.address().port}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: `${origin}/grounding-api-redirect/hang`, title: "Stalled Link" } },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/gemini-redirect") {
      const origin = `http://127.0.0.1:${mainServer.address().port}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: "Unfiltered summary mentioning spam.example" }] },
              groundingMetadata: {
                groundingChunks: [
                  {
                    web: {
                      uri: `${origin}/grounding-api-redirect/docs`,
                      title: "Python Official Docs",
                    },
                  },
                  {
                    web: {
                      uri: `${origin}/grounding-api-redirect/deceptive`,
                      title: "trusted.example",
                    },
                  },
                  {
                    web: {
                      uri: `${origin}/grounding-api-redirect/dead`,
                      title: "docs.python.org",
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/dense-matches") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("needle word ".repeat(20_000));
      return;
    }
    if (parsed.pathname === "/long-phrase-matches") {
      const phrase = "EXACT_LONG_SEARCH_PHRASE_THAT_MUST_REMAIN_VISIBLE_INSIDE_TIGHT_MAX_CHARS_EXCERPT_12345";
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`${"A".repeat(400)} ${phrase} ${"B".repeat(500)} ${phrase} ${"C".repeat(400)}`);
      return;
    }
    if (parsed.pathname === "/script-main") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><html><head><script>const tmpl = "<main>Fake Template Content That Is Long Enough To Be Selected If Not Skipped Properly In Extraction</main>";</script></head>' +
          '<body><!-- <main>Commented Out Fake Main Content That Is Also Very Long To Trigger Selection</main> -->' +
          '<nav>Top Nav</nav><main><h1>Real Article Heading</h1><script>const closeTag = "</main>";</script><p>This is the genuine article content after script that must survive extraction.</p></main></body></html>',
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mainServer.on("connection", (socket) => {
    mainSockets.add(socket);
    socket.on("close", () => mainSockets.delete(socket));
  });
  await new Promise((resolve) => mainServer.listen(0, "127.0.0.1", resolve));
  const mainBase = `http://127.0.0.1:${mainServer.address().port}`;

  try {
    const workspace = new Workspace(root);

    // 1. Custom search API key header must not leak across origins on redirect.
    const redirRes = await executeTool(
      "web_search",
      { query: "secret" },
      makeContext(workspace, "", {
        webSearchProviders: [
          {
            type: "custom",
            url: `${mainBase}/custom-redirect?q={query}`,
            apiKey: "super-secret-value",
            apiKeyHeader: "X-Custom-Secret",
            apiKeyPrefix: "",
          },
        ],
      }),
    );
    assert.equal(redirRes.isError, false);
    assert.equal(redirectedHeaders?.["x-custom-secret"], undefined);

    // 2. Malformed JSON and unexpected JSON shapes both trigger fallback.
    const malformedFb = await executeTool(
      "web_search",
      { query: "test" },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "tavily", url: `${mainBase}/malformed-tavily`, apiKey: "k1" },
          { type: "exa", url: `${mainBase}/fallback-ok`, apiKey: "k2" },
        ],
      }),
    );
    assert.equal(malformedFb.isError, false);
    assert.match(malformedFb.output, /Fallback Success/);
    assert.match(malformedFb.output, /fallback from Tavily/);

    const unexpectedFb = await executeTool(
      "web_search",
      { query: "test" },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "tavily", url: `${mainBase}/unexpected-tavily`, apiKey: "k1" },
          { type: "exa", url: `${mainBase}/fallback-ok`, apiKey: "k2" },
        ],
      }),
    );
    assert.equal(unexpectedFb.isError, false);
    assert.match(unexpectedFb.output, /Fallback Success/);

    const unexpectedCustomFb = await executeTool(
      "web_search",
      { query: "test" },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "custom", url: `${mainBase}/unexpected-custom?q={query}` },
          { type: "exa", url: `${mainBase}/fallback-ok`, apiKey: "k2" },
        ],
      }),
    );
    assert.equal(unexpectedCustomFb.isError, false);
    assert.match(unexpectedCustomFb.output, /Fallback Success/);

    // 3. Gemini domain filtering resolves real redirect destinations, ignores deceptive titles, and omits unfiltered summary.
    const gemAllowed = await executeTool(
      "web_search",
      { query: "python", allowed_domains: ["docs.python.org"] },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "gemini", url: `${mainBase}/gemini-redirect`, apiKey: "gkey" }],
      }),
    );
    assert.equal(gemAllowed.isError, false);
    assert.match(gemAllowed.output, /Python Official Docs/);
    assert.match(gemAllowed.output, /https:\/\/docs\.python\.org\/3\/library\/os\.html/);
    assert.doesNotMatch(gemAllowed.output, /spam\.example|trusted\.example|grounding-api-redirect\/dead|Unfiltered summary/);

    const gemDeceptive = await executeTool(
      "web_search",
      { query: "python", allowed_domains: ["trusted.example"] },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "gemini", url: `${mainBase}/gemini-deceptive-only`, apiKey: "gkey" }],
      }),
    );
    assert.equal(gemDeceptive.isError, false);
    assert.match(gemDeceptive.output, /No web results/);

    // Partially unresolved Gemini redirects (one filtered out, one unresolved) still trigger fallback.
    const gemPartialFallback = await executeTool(
      "web_search",
      { query: "python", allowed_domains: ["example.org"] },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "gemini", url: `${mainBase}/gemini-redirect`, apiKey: "gkey" },
          { type: "exa", url: `${mainBase}/fallback-ok`, apiKey: "k2" },
        ],
      }),
    );
    assert.equal(gemPartialFallback.isError, false);
    assert.match(gemPartialFallback.output, /Fallback Success/);
    assert.match(gemPartialFallback.output, /fallback from Gemini/);

    const gemBlocked = await executeTool(
      "web_search",
      { query: "python", blocked_domains: ["spam.example"] },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "gemini", url: `${mainBase}/gemini-redirect`, apiKey: "gkey" }],
      }),
    );
    assert.equal(gemBlocked.isError, false);
    assert.match(gemBlocked.output, /Python Official Docs/);
    assert.doesNotMatch(gemBlocked.output, /spam\.example|trusted\.example|grounding-api-redirect\/dead|Unfiltered summary/);

    // 3b. When all Gemini redirects fail to resolve under a domain filter, fallback triggers.
    const gemDeadFallback = await executeTool(
      "web_search",
      { query: "python", allowed_domains: ["example.org"] },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "gemini", url: `${mainBase}/gemini-all-dead`, apiKey: "gkey" },
          { type: "exa", url: `${mainBase}/fallback-ok`, apiKey: "k2" },
        ],
      }),
    );
    assert.equal(gemDeadFallback.isError, false);
    assert.match(gemDeadFallback.output, /Fallback Success/);
    assert.match(gemDeadFallback.output, /fallback from Gemini/);

    // 3c. Cancelling during Gemini redirect resolution aborts instead of returning success.
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 50);
    await assert.rejects(
      executeTool(
        "web_search",
        { query: "python" },
        {
          ...makeContext(workspace, "", {
            webSearchProviders: [{ type: "gemini", url: `${mainBase}/gemini-hang`, apiKey: "gkey" }],
          }),
          signal: abortCtrl.signal,
        },
      ),
      (error) => error.name === "AbortError",
    );

    // 4. In-page search strictly respects max_chars, keeps matched phrase visible, and prints accurate char ranges.
    const dense = await executeTool(
      "web_fetch",
      { url: `${mainBase}/dense-matches`, search: "needle", max_chars: 500 },
      makeContext(workspace, "", { allowLocalWebRequests: true }),
    );
    assert.equal(dense.isError, false);
    const bodyPart = dense.output.slice(dense.output.indexOf("\n\n") + 2);
    assert.ok(bodyPart.length <= 500, `expected body <= 500 chars, got ${bodyPart.length}`);
    assert.match(bodyPart, /needle/i);

    const longPhrase = "EXACT_LONG_SEARCH_PHRASE_THAT_MUST_REMAIN_VISIBLE_INSIDE_TIGHT_MAX_CHARS_EXCERPT_12345";
    const phraseRes = await executeTool(
      "web_fetch",
      { url: `${mainBase}/long-phrase-matches`, search: longPhrase, max_chars: 500 },
      makeContext(workspace, "", { allowLocalWebRequests: true }),
    );
    assert.equal(phraseRes.isError, false);
    const phraseBody = phraseRes.output.slice(phraseRes.output.indexOf("\n\n") + 2);
    assert.ok(phraseBody.length <= 500, `expected phrase search body <= 500 chars, got ${phraseBody.length}`);
    assert.ok(phraseBody.includes(longPhrase), "matched phrase must remain visible in excerpt");
    const rangeMatch = /--- \[chars (\d+)-(\d+),/u.exec(phraseBody);
    assert.ok(rangeMatch !== null, "expected char range label");
    const reportedSpan = Number(rangeMatch[2]) - Number(rangeMatch[1]);
    assert.ok(reportedSpan <= 500, `reported range span (${reportedSpan}) should match displayed excerpt`);

    // 5. Main-content extraction ignores <main> in scripts/comments and </main> inside scripts.
    const scriptMain = await executeTool(
      "web_fetch",
      { url: `${mainBase}/script-main` },
      makeContext(workspace, "", { allowLocalWebRequests: true }),
    );
    assert.equal(scriptMain.isError, false);
    assert.match(scriptMain.output, /Real Article Heading/);
    assert.match(scriptMain.output, /genuine article content after script/);
    assert.doesNotMatch(scriptMain.output, /Fake Template Content|Commented Out Fake Main/);
  } finally {
    for (const socket of mainSockets) socket.destroy();
    await new Promise((resolve) => mainServer.close(resolve));
    await new Promise((resolve) => destServer.close(resolve));
    removeDir(root);
  }
});

test("web_fetch strips interactive controls and toolbar labels inside code blocks while keeping mixed pre text, and in-page search shares space with a section map", async () => {
  clearWebPageCache();
  const root = tempDir("web-live-polish");
  const codeHtml = [
    "<!doctype html><html><body><main>",
    "<h1>Docs Page</h1>",
    '<pre><input type="checkbox" class="toggle"><div class="code-header"><span>javascript</span></div><code class="language-mjs">import zlib from "node:zlib";\n</code><button class="copy">copy</button><span hidden>Hidden label</span></pre>',
    '<pre>$ <code>npm test</code>\nPASS 10 tests\n</pre>',
    '<pre>plain line 1\n  plain line 2<button>Copy</button></pre>',
    "</main></body></html>",
  ].join("");

  const filler = "Lorem ipsum dolor sit amet consectetur adipiscing elit. ".repeat(18);
  const multiSectionHtml = [
    "<!doctype html><html><body><main>",
    "<h1>Module Overview</h1>",
    `<p>Supports gzip, brotli, and zstd compression. ${filler}</p>`,
    "<h2>Gzip Options</h2>",
    `<p>${filler}${filler}</p>`,
    "<h2>Zstd Compression</h2>",
    `<p>Use createZstdCompress for zstd streams. Zstd offers fast ratios. ${filler}</p>`,
    "<h2>Zstd Constants</h2>",
    `<p>ZSTD_c_compressionLevel controls zstd effort. ${filler}</p>`,
    "<h2>Zstd Decompression</h2>",
    `<p>Use createZstdDecompress for zstd decoding. ${filler}</p>`,
    "<h2>Zstd Memory</h2>",
    `<p>Tune zstd windowLog carefully. ${filler}</p>`,
    "<h2>Zstd Streaming</h2>",
    `<p>Pipe zstd streams with pipeline(). ${filler}</p>`,
    "</main></body></html>",
  ].join("");

  const server = http.createServer((req, res) => {
    if (req.url === "/code") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(codeHtml);
      return;
    }
    if (req.url === "/sections") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(multiSectionHtml);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, "", { allowLocalWebRequests: true });

    const codeRes = await executeTool("web_fetch", { url: `${baseUrl}/code` }, ctx);
    assert.equal(codeRes.isError, false);
    assert.ok(codeRes.output.includes('```mjs\nimport zlib from "node:zlib";\n```'));
    assert.doesNotMatch(codeRes.output, /javascript|copy|Hidden label/i);
    assert.ok(codeRes.output.includes("```\n$ npm test\nPASS 10 tests\n```"));
    assert.ok(codeRes.output.includes("```\nplain line 1\n  plain line 2\n```"));

    const searchRes = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/sections`, search: "zstd", max_chars: 1600 },
      ctx,
    );
    assert.equal(searchRes.isError, false);
    const body = searchRes.output.slice(searchRes.output.indexOf("\n\n") + 2);
    assert.ok(body.length <= 1600, `expected <= 1600 chars, got ${body.length}`);
    // Multiple matching sections should be shown instead of letting section 1 consume the entire budget.
    const shownHeaders = body.match(/^--- \[chars \d+-\d+,/gmu) ?? [];
    assert.ok(shownHeaders.length >= 2, `expected at least 2 shown sections, got ${shownHeaders.length}:\n${body}`);
    assert.match(body, /under "Module Overview"/);
    assert.match(body, /under "Zstd Compression"/);
    // Remaining sections should be listed with their offsets and headings.
    assert.match(body, /More matching sections/);
    assert.match(body, /- offset \d+ \(\d+ match/);
    assert.match(body, /Zstd (Decompression|Memory|Streaming|Constants)/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("regression (Sol review): stacked decompression, no-store cache, UTF-16LE, hidden main, table spans/implicit closes, Unicode search/IDN, double-decode, uddg scope, mixed pre, ordered nesting, login wall, Gemini ungrounded, clean SerpApi URLs", async () => {
  clearWebPageCache();
  const root = tempDir("web-sol-regressions");
  const zlib = await import("node:zlib");

  let noStoreHits = 0;
  let redirNoStoreHits = 0;
  let redirShortTtlHits = 0;
  let staleAgeHits = 0;
  let staleDateMaxAgeHits = 0;
  let freshAgeExpiresHits = 0;
  let varyStarHits = 0;
  let slowHeaderAgeHits = 0;
  let staleExpiresHits = 0;
  let oversizedStage = 0;
  let customDestHeaders = null;
  let fragmentReqUrl = "";
  let fragmentHits = 0;

  const destServer = http.createServer((req, res) => {
    customDestHeaders = req.headers;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: "Dest OK", url: "https://example.com/ok", content: "ok" }] }));
  });
  await new Promise((resolve) => destServer.listen(0, "127.0.0.1", resolve));
  const destBase = `http://127.0.0.1:${destServer.address().port}`;

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/stacked-bad") {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip, gzip" });
      // Corrupt outer gzip triggers failure in the intermediate decoder (decompressors[0]).
      res.end(Buffer.from("not-valid-outer-gzip"));
      return;
    }
    if (parsed.pathname === "/no-store") {
      noStoreHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end(`hit ${noStoreHits}`);
      return;
    }
    if (parsed.pathname === "/evict-on-refresh") {
      noStoreHits += 1;
      if (noStoreHits === 2) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("cached-v1");
      } else if (noStoreHits === 3) {
        res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
        res.end("fresh-v2-nostore");
      } else {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("fresh-v3");
      }
      return;
    }
    if (parsed.pathname === "/utf32") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-32le" });
      res.end(Buffer.from([0x41, 0x00, 0x00, 0x00, 0x42, 0x00, 0x00, 0x00, 0x43, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x00]));
      return;
    }
    if (parsed.pathname === "/utf16le") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-16le" });
      res.end(Buffer.from("Hello UTF-16LE text", "utf16le"));
      return;
    }
    if (parsed.pathname === "/empty-pdf") {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end();
      return;
    }
    if (parsed.pathname === "/bmp") {
      res.writeHead(200, { "Content-Type": "image/bmp" });
      res.end(Buffer.from([0x42, 0x4d, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
      return;
    }
    if (parsed.pathname === "/html-edge") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end([
        '<!doctype html><html><head><!-- <title>Commented Title</title> --><title>Live Title</title><!-- <base href="https://evil.example/wrong/"> --><textarea><base href="https://evil.example/ta/"></textarea><base href="/real/"></head><body>',
        '<template><template></template><main>Nested Template Fake Main Content Long Enough To Win If Not Skipped</main></template>',
        '<main hidden><h1>Hidden Main</h1><p>Should not be chosen because it is hidden.</p></main>',
        '<main>',
        '<header><h2>Article Subtitle</h2><p>Article intro preserved inside main.</p></header>',
        '<a href="page?a=1&amp;copy=2">Query Link</a>',
        '<table><tbody><tr><th>A<th>B<th>C<tr><td rowspan="0">R1<td colspan="2">Span<tr><td>X<td>Y</tbody></table>',
        '<pre><span class="language-python">print(1)\n</span></pre>',
        '<pre><span>first line\n</span><code>second line\n</code><button>copy</button></pre>',
        '<ol start="10"><li>Ten<ul><li>Child of ten</li></ul></li></ol>',
        '</main></body></html>',
      ].join(""));
      return;
    }
    if (parsed.pathname === "/huge-table") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<table>${"<tr><td>a</td><td>b</td><td>c</td></tr>".repeat(50_000)}</table>`);
      return;
    }
    if (parsed.pathname === "/unicode-search") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`${"İ".repeat(250)} TARGET_HIT_HERE ${"x".repeat(600)}`);
      return;
    }
    if (parsed.pathname === "/many-hits") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("hit ".repeat(620));
      return;
    }
    if (parsed.pathname === "/nl-boundary") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      // Put a newline right at index 500 so max_chars: 500 must not overshoot to 501.
      res.end(`${"a".repeat(500)}\n${"b".repeat(200)}`);
      return;
    }
    if (parsed.pathname === "/login-title-wall") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><head><title>Sign in to Example SSO</title></head><body><p>Continue with SSO</p></body></html>");
      return;
    }
    if (parsed.pathname === "/serper-bogus-items") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ searchParameters: { q: "x" }, organic: [{ bogus: true }] }));
      return;
    }
    if (parsed.pathname === "/gemini-blocked") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ candidates: [], promptFeedback: { blockReason: "SAFETY" } }));
      return;
    }
    if (parsed.pathname === "/redir-ua-key") {
      res.writeHead(302, { Location: `${destBase}/target` });
      res.end();
      return;
    }
    if (parsed.pathname === "/serpapi-empty-link") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          organic_results: [
            { title: "Empty Link", link: "", snippet: "bad" },
            { title: "Fragment Link", link: "#top", snippet: "bad" },
            { title: "Real Link", link: "https://example.com/item?uddg=https%3A%2F%2Fevil.example", snippet: "good" },
            { title: "IDN Link", link: "https://xn--bcher-kva.example/book", snippet: "german books" },
          ],
        }),
      );
      return;
    }
    if (parsed.pathname === "/login-wall") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end('<html><body><form><input type="password" name="pw"><button>Sign in</button></form></body></html>');
      return;
    }
    if (parsed.pathname === "/bad-serper") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ searchParameters: { q: "x" }, organic: "not-an-array" }));
      return;
    }
    if (parsed.pathname === "/gemini-ungrounded") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Pure hallucinated text" }] } }] }));
      return;
    }
    if (parsed.pathname === "/fragment-search") {
      fragmentReqUrl = req.url ?? "";
      fragmentHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Fragment OK", url: "https://example.com/f", content: "ok" }] }));
      return;
    }
    if (parsed.pathname === "/commented-signin-empty") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        '<html><head><title>Search</title></head><body><!-- <h2>Sign in</h2> --><template><template></template><h2>Sign in</h2></template><textarea><h2>Sign in</h2></textarea><div hidden><h1>Sign in</h1></div><p>No matches found.</p></body></html>',
      );
      return;
    }
    if (parsed.pathname === "/dense-paragraph") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`${"prefix ".repeat(60)}${"alpha word ".repeat(16)}${"suffix ".repeat(40)}`);
      return;
    }
    if (parsed.pathname === "/long-headings-search") {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
      const sections = [];
      for (let i = 1; i <= 9; i++) {
        sections.push(`## Very Long Documentation Section Heading Number ${i} Covering Extended Architecture Details\n\nSection ${i} mentions ALPHA here.\n\n${"p".repeat(600)}`);
      }
      res.end(sections.join("\n\n"));
      return;
    }
    if (parsed.pathname === "/slow-header-age") {
      slowHeaderAgeHits += 1;
      const n = slowHeaderAgeHits;
      setTimeout(() => {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "max-age=2",
          Age: "1",
        });
        res.end(`slow-header-age-${n}`);
      }, 1100);
      return;
    }
    if (parsed.pathname === "/long-phrase-search") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      const phrase = "LONG_PHRASE_".repeat(44); // 528 chars
      res.end(`${phrase} sep1 ${"z".repeat(400)} ${phrase} sep2 ${"y".repeat(400)} ${phrase} end`);
      return;
    }
    if (parsed.pathname === "/redir-short-ttl") {
      redirShortTtlHits += 1;
      res.writeHead(302, {
        Location: `/slow-dest?n=${redirShortTtlHits}`,
        "Cache-Control": "max-age=1",
      });
      res.end();
      return;
    }
    if (parsed.pathname === "/slow-dest") {
      const n = parsed.searchParams.get("n");
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "max-age=600" });
      res.write(`slow-dest-${n}`);
      // Delay completion past the 1s redirect max-age so the redirect has already expired by download end.
      setTimeout(() => res.end(), 1100);
      return;
    }
    if (parsed.pathname === "/stale-date-max-age") {
      staleDateMaxAgeHits += 1;
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Cache-Control": "max-age=60",
        Date: new Date(Date.now() - 90_000).toUTCString(),
      });
      res.end(`stale-date-${staleDateMaxAgeHits}`);
      return;
    }
    if (parsed.pathname === "/fresh-age-expires") {
      freshAgeExpiresHits += 1;
      res.writeHead(200, {
        "Content-Type": "text/plain",
        Date: new Date(Date.now() - 40_000).toUTCString(),
        Age: "40",
        Expires: new Date(Date.now() + 20_000).toUTCString(),
      });
      res.end(`fresh-age-expires-${freshAgeExpiresHits}`);
      return;
    }
    if (parsed.pathname === "/vary-star") {
      varyStarHits += 1;
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Cache-Control": "max-age=600",
        Vary: "*",
      });
      res.end(`vary-star-${varyStarHits}`);
      return;
    }
    if (parsed.pathname === "/omitted-head-prose") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>Reference for <base> elements</title>Immediate bare prose after title</html>");
      return;
    }
    if (parsed.pathname === "/empty-tr-rowspan") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end('<table><tr><td rowspan="2">A</td><td>B</td></tr><tr></tr><tr><td>C</td><td>D</td></tr></table>');
      return;
    }
    if (parsed.pathname === "/custom-bogus-items") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ unexpected: "format" }] }));
      return;
    }
    if (parsed.pathname === "/login-heading-wall") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        '<html><head><title>Acme Portal</title><meta charset="utf-8"><link rel="icon" href="/favicon.ico"></head><body><h1>Sign in</h1><p>Continue with SSO</p></body></html>',
      );
      return;
    }
    if (parsed.pathname === "/omitted-head-and-rcdata") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><html><head><title>No Close Head <base href="https://evil.example/title/"></title><base href="/good/"><body><textarea><main>Fake Textarea Main Content</main></textarea><main><a href="doc">Good Link</a><p>Visible Body Content</p></main></body></html>',
      );
      return;
    }
    if (parsed.pathname === "/trimmed-search-matches") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      // Hit 1 at 0 and Hit 2 at 160 merge into Window 0 under max_chars: 800; 3 far-away hits trigger fair trimming before 160.
      res.end(
        `NEEDLE ${"a".repeat(153)}NEEDLE ${"b".repeat(1800)}NEEDLE ${"c".repeat(1800)}NEEDLE ${"d".repeat(1800)}NEEDLE end`,
      );
      return;
    }
    if (parsed.pathname === "/redir-no-store") {
      redirNoStoreHits += 1;
      res.writeHead(302, {
        Location: `/redir-cacheable-dest?n=${redirNoStoreHits}`,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }
    if (parsed.pathname === "/redir-cacheable-dest") {
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "max-age=600" });
      res.end(`dest-${parsed.searchParams.get("n")}`);
      return;
    }
    if (parsed.pathname === "/stale-age") {
      staleAgeHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "max-age=120", Age: "140" });
      res.end(`age-hit-${staleAgeHits}`);
      return;
    }
    if (parsed.pathname === "/stale-expires") {
      staleExpiresHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain", Expires: "Thu, 01 Jan 1970 00:00:00 GMT" });
      res.end(`expires-hit-${staleExpiresHits}`);
      return;
    }
    if (parsed.pathname === "/oversized-refresh") {
      oversizedStage += 1;
      // Valid PNG magic header padded to small / 17 MiB / small so stage 2 exceeds MAX_CACHE_BYTES/2 (16 MiB) but fits under 20 MiB.
      const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (oversizedStage === 1) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.concat([pngMagic, Buffer.alloc(100, 1)]));
      } else if (oversizedStage === 2) {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.concat([pngMagic, Buffer.alloc(17 * 1024 * 1024, 2)]));
      } else {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(Buffer.concat([pngMagic, Buffer.alloc(200, 3)]));
      }
      return;
    }
    if (parsed.pathname === "/large-spans-table") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      const rows = ['<tr><td rowspan="0">Side</td><td>Row0</td></tr>'];
      for (let i = 1; i <= 204; i++) {
        rows.push(`<tr><td>Row${i}</td></tr>`);
      }
      res.end(`<table><tbody>${rows.join("")}</tbody></table>`);
      return;
    }
    if (parsed.pathname === "/wide-colspan-table") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      const shortRows = "<tr><td>S1</td><td>S2</td></tr>".repeat(200);
      res.end(`<table><tr><td colspan="25">Wide</td><td>Col25</td></tr>${shortRows}</table>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ctx = makeContext(workspace, "", { allowLocalWebRequests: true });

    // 1. Stacked invalid decompression returns a clean error without crashing.
    const stacked = await executeTool("web_fetch", { url: `${baseUrl}/stacked-bad` }, ctx);
    assert.equal(stacked.isError, true);
    assert.match(stacked.output, /could not read web response|incorrect header check/i);

    // 2. Cache-Control: no-store is never reused and evicts an older cached entry on refresh.
    const ns1 = await executeTool("web_fetch", { url: `${baseUrl}/no-store` }, ctx);
    const ns2 = await executeTool("web_fetch", { url: `${baseUrl}/no-store` }, ctx);
    assert.match(ns1.output, /hit 1/);
    assert.match(ns2.output, /hit 2/);
    assert.doesNotMatch(ns2.output, /\(cached\)/);

    noStoreHits = 1;
    const ev1 = await executeTool("web_fetch", { url: `${baseUrl}/evict-on-refresh` }, ctx);
    assert.match(ev1.output, /cached-v1/);
    const ev2 = await executeTool("web_fetch", { url: `${baseUrl}/evict-on-refresh`, no_cache: true }, ctx);
    assert.match(ev2.output, /fresh-v2-nostore/);
    const ev3 = await executeTool("web_fetch", { url: `${baseUrl}/evict-on-refresh` }, ctx);
    assert.match(ev3.output, /fresh-v3/);
    assert.doesNotMatch(ev3.output, /cached-v1/);

    // 3. UTF-16LE without BOM decodes as text; unsupported UTF-32LE is treated as binary instead of NUL-filled UTF-8.
    const u16 = await executeTool("web_fetch", { url: `${baseUrl}/utf16le` }, ctx);
    assert.equal(u16.isError, false);
    assert.match(u16.output, /Hello UTF-16LE text/);

    const u32 = await executeTool("web_fetch", { url: `${baseUrl}/utf32` }, ctx);
    assert.equal(u32.isError, false);
    assert.match(u32.output, /Binary file download/);

    // 4. Empty PDF is not attached as a file; BMP is binary download, not image attachment.
    const emptyPdf = await executeTool("web_fetch", { url: `${baseUrl}/empty-pdf` }, ctx);
    assert.equal(emptyPdf.isError, false);
    assert.equal(emptyPdf.file, undefined);

    const bmp = await executeTool("web_fetch", { url: `${baseUrl}/bmp` }, { ...ctx, supportsImages: true });
    assert.equal(bmp.isError, false);
    assert.equal(bmp.images, undefined);
    assert.match(bmp.output, /Binary file download/);

    // 5. HTML edges: commented title, textarea/comment <base>, nested <template>, hidden <main>, article <header>, single entity decode, table implicit close + rowspan=0, span.language-python, mixed <pre>, ordered nesting, huge table.
    const htmlRes = await executeTool("web_fetch", { url: `${baseUrl}/html-edge` }, ctx);
    assert.equal(htmlRes.isError, false);
    assert.match(htmlRes.output, /Title: Live Title/);
    assert.doesNotMatch(htmlRes.output, /Commented Title|Hidden Main|Nested Template Fake|evil\.example/);
    assert.match(htmlRes.output, /## Article Subtitle/);
    assert.match(htmlRes.output, /Article intro preserved inside main/);
    assert.ok(htmlRes.output.includes(`[Query Link](${baseUrl}/real/page?a=1&copy=2)`));
    assert.ok(htmlRes.output.includes("| A | B | C |\n| --- | --- | --- |\n| R1 | Span |  |\n|  | X | Y |"));
    assert.ok(htmlRes.output.includes("```\nprint(1)\n```"));
    assert.ok(htmlRes.output.includes("```\nfirst line\nsecond line\n```"));
    assert.doesNotMatch(htmlRes.output, /copy\n```/);
    assert.ok(htmlRes.output.includes("10. Ten\n    - Child of ten"));

    const htmlTextRes = await executeTool("web_fetch", { url: `${baseUrl}/html-edge`, format: "text" }, ctx);
    assert.equal(htmlTextRes.isError, false);
    assert.ok(htmlTextRes.output.includes("| X | Y"), "plain text table should preserve empty spanned column");

    const hugeTable = await executeTool("web_fetch", { url: `${baseUrl}/huge-table`, max_chars: 1000 }, ctx);
    assert.equal(hugeTable.isError, false);
    assert.match(hugeTable.output, /\| a \| b \| c \|/);

    // 6. Unicode case-folding search keeps match visible; >500 matches reports 500+ with continuation offset; offset + search works; max_chars never exceeds 500.
    const uni = await executeTool("web_fetch", { url: `${baseUrl}/unicode-search`, search: "target_hit_here", max_chars: 500 }, ctx);
    assert.equal(uni.isError, false);
    assert.ok(uni.output.includes("TARGET_HIT_HERE"));

    const many = await executeTool("web_fetch", { url: `${baseUrl}/many-hits`, search: "hit", max_chars: 10000 }, ctx);
    assert.equal(many.isError, false);
    assert.match(many.output, /Found 500\+ matches/);
    assert.equal(many.rawOutput.hasMore, true);
    assert.ok(many.rawOutput.endOffset < 2480, `expected continuation offset before end, got ${many.rawOutput.endOffset}`);

    const offsetSearch = await executeTool("web_fetch", { url: `${baseUrl}/unicode-search`, search: "target_hit_here", offset: 300 }, ctx);
    assert.equal(offsetSearch.isError, false);
    assert.match(offsetSearch.output, /No matches for "target_hit_here" from offset 300/);

    const nlRes = await executeTool("web_fetch", { url: `${baseUrl}/nl-boundary`, max_chars: 500 }, ctx);
    assert.equal(nlRes.isError, false);
    assert.ok(nlRes.rawOutput.endOffset <= 500, `expected endOffset <= 500, got ${nlRes.rawOutput.endOffset}`);

    // 7. Cross-origin redirect recreates default headers even when apiKeyHeader was User-Agent.
    await executeTool(
      "web_search",
      { query: "x" },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "custom", url: `${baseUrl}/redir-ua-key?q={query}`, apiKey: "LEAKY_SECRET", apiKeyHeader: "User-Agent", apiKeyPrefix: "" },
        ],
      }),
    );
    assert.ok(customDestHeaders !== null);
    assert.ok(!String(customDestHeaders["user-agent"]).includes("LEAKY_SECRET"));

    // 8. SerpApi never leaks api_key into empty/fragment links, does not unwrap non-DDG uddg, and blocks Unicode IDN domains.
    const serp = await executeTool(
      "web_search",
      { query: "books", blocked_domains: ["bücher.example"] },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "serpapi", url: `${baseUrl}/serpapi-empty-link`, apiKey: "SERP_TOP_SECRET" }],
      }),
    );
    assert.equal(serp.isError, false);
    assert.doesNotMatch(serp.output, /SERP_TOP_SECRET|Empty Link|Fragment Link|xn--bcher-kva|^https:\/\/evil\.example$/m);
    assert.ok(serp.output.includes("https://example.com/item?uddg=https%3A%2F%2Fevil.example"));

    // 9. Login walls (including on DuckDuckGo endpoints), malformed/unusable Custom & Serper JSON, and ungrounded/blocked Gemini all trigger fallback.
    for (const badProvider of [
      { type: "duckduckgo", url: `${baseUrl}/login-heading-wall?q={query}` },
      { type: "duckduckgo_lite", url: `${baseUrl}/login-heading-wall?q={query}` },
      { type: "custom", url: `${baseUrl}/login-wall?q={query}` },
      { type: "custom", url: `${baseUrl}/login-title-wall?q={query}` },
      { type: "custom", url: `${baseUrl}/login-heading-wall?q={query}` },
      { type: "custom", url: `${baseUrl}/custom-bogus-items?q={query}` },
      { type: "serper", url: `${baseUrl}/bad-serper`, apiKey: "k" },
      { type: "serper", url: `${baseUrl}/serper-bogus-items`, apiKey: "k" },
      { type: "gemini", url: `${baseUrl}/gemini-ungrounded`, apiKey: "k" },
      { type: "gemini", url: `${baseUrl}/gemini-blocked`, apiKey: "k" },
    ]) {
      const fb = await executeTool(
        "web_search",
        { query: "test" },
        makeContext(workspace, "", {
          webSearchProviders: [badProvider, { type: "custom", url: `${baseUrl}/fragment-search?q=old#sec` }],
        }),
      );
      assert.equal(fb.isError, false, `expected fallback to succeed for ${badProvider.type}, got: ${fb.output}`);
      assert.match(fb.output, /Fragment OK/);
    }
    assert.equal(fragmentReqUrl, "/fragment-search?q=test");

    // Commented-out sign-in heading on a legitimate empty results page must NOT trigger fallback.
    const hitsBeforeCommentCheck = fragmentHits;
    const legitEmpty = await executeTool(
      "web_search",
      { query: "nothing" },
      makeContext(workspace, "", {
        webSearchProviders: [
          { type: "custom", url: `${baseUrl}/commented-signin-empty?q={query}` },
          { type: "custom", url: `${baseUrl}/fragment-search?q={query}` },
        ],
      }),
    );
    assert.equal(legitEmpty.isError, false);
    assert.match(legitEmpty.output, /No web results for "nothing"/);
    assert.equal(fragmentHits, hitsBeforeCommentCheck, "commented-out sign-in heading must not trigger fallback");

    // 10. Search continuation always advances past offset 0, trimmed early sections keep cross-section view, and long queries keep excerpt + continuation visible.
    const dense1 = await executeTool("web_fetch", { url: `${baseUrl}/many-hits`, search: "hit", max_chars: 500 }, ctx);
    assert.equal(dense1.isError, false);
    assert.equal(dense1.rawOutput.hasMore, true);
    assert.ok(dense1.rawOutput.endOffset > 0, `expected continuation offset > 0, got ${dense1.rawOutput.endOffset}`);
    assert.doesNotMatch(dense1.output, /- offset 0 \(/);
    const dense2 = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/many-hits`, search: "hit", offset: dense1.rawOutput.endOffset, max_chars: 500 },
      ctx,
    );
    assert.equal(dense2.isError, false);
    assert.ok(dense2.rawOutput.endOffset > dense1.rawOutput.endOffset);

    const trim1 = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/trimmed-search-matches`, search: "NEEDLE", max_chars: 800 },
      ctx,
    );
    assert.equal(trim1.isError, false);
    assert.match(trim1.output, /--- \[chars 0-\d+, 1 match\] ---/);
    assert.ok(
      (trim1.output.match(/^--- \[chars /gm) ?? []).length >= 2,
      "first response should show multiple sequential sections when budget remains",
    );
    assert.equal(trim1.rawOutput.hasMore, true);
    assert.ok(trim1.rawOutput.endOffset > 1900, `expected sequential continuation without repeating hit 160, got ${trim1.rawOutput.endOffset}`);
    const trim2 = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/trimmed-search-matches`, search: "NEEDLE", offset: trim1.rawOutput.endOffset, max_chars: 800 },
      ctx,
    );
    assert.equal(trim2.isError, false);
    assert.doesNotMatch(trim2.output, /chars 160-/);

    const longHeadings = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/long-headings-search`, search: "ALPHA", max_chars: 500 },
      ctx,
    );
    assert.equal(longHeadings.isError, false);
    assert.equal(longHeadings.rawOutput.hasMore, true);
    assert.match(longHeadings.output, /offset \d+|next offset: \d+/i);

    const para1 = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/dense-paragraph`, search: "alpha", max_chars: 500 },
      ctx,
    );
    assert.equal(para1.isError, false);
    const para1Ranges = [...para1.output.matchAll(/--- \[chars (\d+)-(\d+),/g)].map((m) => [Number(m[1]), Number(m[2])]);
    assert.ok(para1Ranges.length >= 1);
    for (let i = 1; i < para1Ranges.length; i++) {
      assert.ok(para1Ranges[i][0] >= para1Ranges[i - 1][1], "dense paragraph excerpts must not overlap");
    }
    if (para1.rawOutput.hasMore) {
      assert.ok(
        para1.rawOutput.endOffset >= para1Ranges[para1Ranges.length - 1][1],
        "continuation offset must not fall inside an already-rendered excerpt",
      );
      const para2 = await executeTool(
        "web_fetch",
        { url: `${baseUrl}/dense-paragraph`, search: "alpha", offset: para1.rawOutput.endOffset, max_chars: 500 },
        ctx,
      );
      assert.equal(para2.isError, false);
      const para2Ranges = [...para2.output.matchAll(/--- \[chars (\d+)-(\d+),/g)].map((m) => [Number(m[1]), Number(m[2])]);
      for (let i = 1; i < para2Ranges.length; i++) {
        assert.ok(para2Ranges[i][0] >= para2Ranges[i - 1][1], "continued excerpts must not duplicate or overlap");
      }
    }

    const longPhrase = "LONG_PHRASE_".repeat(44);
    const longSearch = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/long-phrase-search`, search: longPhrase, max_chars: 500 },
      ctx,
    );
    assert.equal(longSearch.isError, false);
    assert.equal(longSearch.rawOutput.hasMore, true);
    assert.match(longSearch.output, /--- \[chars 0-\d+, 1 match, clipped\] ---/);
    assert.match(longSearch.output, /offset \d+|next offset: \d+/i);

    // 11. Omitted </head> preserves body/prose, RCDATA <title> keeps literal <base>, and <textarea> never injects live <main>.
    const omittedHead = await executeTool("web_fetch", { url: `${baseUrl}/omitted-head-and-rcdata` }, ctx);
    assert.equal(omittedHead.isError, false);
    assert.match(omittedHead.output, /Title: No Close Head <base href="https:\/\/evil\.example\/title\/">/);
    assert.match(omittedHead.output, /Visible Body Content/);
    assert.ok(omittedHead.output.includes(`[Good Link](${baseUrl}/good/doc)`));
    assert.doesNotMatch(omittedHead.output, /Fake Textarea Main|\]\(https:\/\/evil\.example/);

    const omittedProse = await executeTool("web_fetch", { url: `${baseUrl}/omitted-head-prose` }, ctx);
    assert.equal(omittedProse.isError, false);
    assert.match(omittedProse.output, /Title: Reference for <base> elements/);
    assert.match(omittedProse.output, /Immediate bare prose after title/);

    // 12. Redirect no-store/short-TTL expiry, RFC 9111 Age/Date/Expires, Vary: *, and oversized no_cache refresh.
    const rn1 = await executeTool("web_fetch", { url: `${baseUrl}/redir-no-store` }, ctx);
    const rn2 = await executeTool("web_fetch", { url: `${baseUrl}/redir-no-store` }, ctx);
    assert.match(rn1.output, /dest-1/);
    assert.match(rn2.output, /dest-2/);

    const rs1 = await executeTool("web_fetch", { url: `${baseUrl}/redir-short-ttl` }, ctx);
    const rs2 = await executeTool("web_fetch", { url: `${baseUrl}/redir-short-ttl` }, ctx);
    assert.match(rs1.output, /slow-dest-1/);
    assert.match(rs2.output, /slow-dest-2/);

    const sa1 = await executeTool("web_fetch", { url: `${baseUrl}/stale-age` }, ctx);
    const sa2 = await executeTool("web_fetch", { url: `${baseUrl}/stale-age` }, ctx);
    assert.match(sa1.output, /age-hit-1/);
    assert.match(sa2.output, /age-hit-2/);

    const sd1 = await executeTool("web_fetch", { url: `${baseUrl}/stale-date-max-age` }, ctx);
    const sd2 = await executeTool("web_fetch", { url: `${baseUrl}/stale-date-max-age` }, ctx);
    assert.match(sd1.output, /stale-date-1/);
    assert.match(sd2.output, /stale-date-2/);

    const fae1 = await executeTool("web_fetch", { url: `${baseUrl}/fresh-age-expires` }, ctx);
    const fae2 = await executeTool("web_fetch", { url: `${baseUrl}/fresh-age-expires` }, ctx);
    assert.match(fae1.output, /fresh-age-expires-1/);
    assert.match(fae2.output, /fresh-age-expires-1/);
    assert.match(fae2.output, /\(cached\)/);

    const vs1 = await executeTool("web_fetch", { url: `${baseUrl}/vary-star` }, ctx);
    const vs2 = await executeTool("web_fetch", { url: `${baseUrl}/vary-star` }, ctx);
    assert.match(vs1.output, /vary-star-1/);
    assert.match(vs2.output, /vary-star-2/);

    const sh1 = await executeTool("web_fetch", { url: `${baseUrl}/slow-header-age` }, ctx);
    const sh2 = await executeTool("web_fetch", { url: `${baseUrl}/slow-header-age` }, ctx);
    assert.match(sh1.output, /slow-header-age-1/);
    assert.match(sh2.output, /slow-header-age-2/);

    const se1 = await executeTool("web_fetch", { url: `${baseUrl}/stale-expires` }, ctx);
    const se2 = await executeTool("web_fetch", { url: `${baseUrl}/stale-expires` }, ctx);
    assert.match(se1.output, /expires-hit-1/);
    assert.match(se2.output, /expires-hit-2/);

    const ov1 = await executeTool("web_fetch", { url: `${baseUrl}/oversized-refresh` }, { ...ctx, supportsImages: true });
    assert.equal(ov1.rawOutput.bytes, 108);
    const ov2 = await executeTool(
      "web_fetch",
      { url: `${baseUrl}/oversized-refresh`, no_cache: true },
      { ...ctx, supportsImages: true },
    );
    assert.equal(ov2.rawOutput.bytes, 17 * 1024 * 1024 + 8);
    const ov3 = await executeTool("web_fetch", { url: `${baseUrl}/oversized-refresh` }, { ...ctx, supportsImages: true });
    assert.equal(ov3.rawOutput.bytes, 208);
    assert.equal(ov3.rawOutput.cached, false);

    // 13. rowspan="0" holds beyond row 200, empty <tr> consumes positive rowspan slots, and colspan > 20 keeps column index intact.
    const longSpan = await executeTool("web_fetch", { url: `${baseUrl}/large-spans-table`, max_chars: 10000 }, ctx);
    assert.equal(longSpan.isError, false);
    assert.ok(longSpan.output.includes("|  | Row204 |"));

    const emptyTrSpan = await executeTool("web_fetch", { url: `${baseUrl}/empty-tr-rowspan` }, ctx);
    assert.equal(emptyTrSpan.isError, false);
    assert.ok(emptyTrSpan.output.includes("| A | B |\n| --- | --- |\n| C | D |"));

    const wideSpan = await executeTool("web_fetch", { url: `${baseUrl}/wide-colspan-table`, max_chars: 2000 }, ctx);
    assert.equal(wideSpan.isError, false);
    assert.ok(wideSpan.output.includes(`Wide${" | ".repeat(25)}Col25`));
    assert.ok(wideSpan.output.includes("\nS1 | S2\n"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => destServer.close(resolve));
    removeDir(root);
  }
});

test("web_search paces DuckDuckGo, enforces 3s shared cooldown with capped backoff, caches recent queries, and guides the agent", async () => {
  assert.equal(DEFAULT_DDG_COOLDOWN_MS, 3_000);
  clearWebSearchCache();
  resetDuckDuckGoGuard({ minIntervalMs: 80, baseCooldownMs: 120, maxCooldownMs: 260 });

  const root = tempDir("websearch-ddg-guard");
  let ddgHits = 0;
  let ddgLiteHits = 0;
  let tavilyHits = 0;
  let ddgInFlight = 0;
  let maxDdgInFlight = 0;
  let tavilyInFlight = 0;
  let maxTavilyInFlight = 0;
  const ddgRequestTimes = [];
  let ddgMode = "ok";

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/ddg" || parsed.pathname === "/ddg-lite") {
      const isLite = parsed.pathname === "/ddg-lite";
      if (isLite) ddgLiteHits += 1;
      else ddgHits += 1;
      ddgInFlight += 1;
      maxDdgInFlight = Math.max(maxDdgInFlight, ddgInFlight);
      ddgRequestTimes.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 25));
      ddgInFlight -= 1;

      if (ddgMode === "202") {
        res.writeHead(202, { "Content-Type": "text/html" });
        res.end("<html><body><div class=\"anomaly-modal\">Unfortunately, bots use DuckDuckGo too.</div></body></html>");
        return;
      }
      if (ddgMode === "429-retry-after") {
        res.writeHead(429, { "Content-Type": "text/html", "Retry-After": "1" });
        res.end("<html><body>Too Many Requests</body></html>");
        return;
      }
      if (ddgMode === "500-on-main" && !isLite) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("upstream error");
        return;
      }
      const q = parsed.searchParams.get("q") ?? "";
      res.writeHead(200, { "Content-Type": "text/html" });
      if (isLite) {
        res.end(
          `<table><tr><td><a class="result-link" href="https://lite.example/${encodeURIComponent(q)}">Lite ${q}</a></td></tr>` +
            `<tr><td class="result-snippet">Lite snippet for ${q}</td></tr></table>`,
        );
      } else {
        res.end(
          `<div class="result"><a class="result__a" href="https://ddg.example/${encodeURIComponent(q)}/1">DDG ${q} 1</a><div class="result__snippet">Snippet 1</div></div>` +
            `<div class="result"><a class="result__a" href="https://ddg.example/${encodeURIComponent(q)}/2">DDG ${q} 2</a><div class="result__snippet">Snippet 2</div></div>` +
            `<div class="result"><a class="result__a" href="https://ddg.example/${encodeURIComponent(q)}/3">DDG ${q} 3</a><div class="result__snippet">Snippet 3</div></div>`,
        );
      }
      return;
    }
    if (parsed.pathname === "/tavily") {
      tavilyHits += 1;
      tavilyInFlight += 1;
      maxTavilyInFlight = Math.max(maxTavilyInFlight, tavilyInFlight);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      await new Promise((resolve) => setTimeout(resolve, 40));
      tavilyInFlight -= 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            { title: `Tavily ${body.query}`, url: `https://tavily.example/${encodeURIComponent(body.query)}`, content: "From Tavily" },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ddgProviders = [
      { type: "duckduckgo", url: `${baseUrl}/ddg?q={query}` },
      { type: "duckduckgo_lite", url: `${baseUrl}/ddg-lite?q={query}` },
    ];
    const ddgWithTavily = [
      { type: "duckduckgo", url: `${baseUrl}/ddg?q={query}` },
      { type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" },
    ];

    // 1. Concurrent DDG searches are serialized and spaced by minIntervalMs.
    const [r1, r2, r3] = await Promise.all([
      executeTool("web_search", { query: "alpha" }, makeContext(workspace, "", { webSearchProviders: ddgProviders })),
      executeTool("web_search", { query: "beta" }, makeContext(workspace, "", { webSearchProviders: ddgProviders })),
      executeTool("web_search", { query: "gamma" }, makeContext(workspace, "", { webSearchProviders: ddgProviders })),
    ]);
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.equal(r3.isError, false);
    assert.equal(maxDdgInFlight, 1, "DuckDuckGo requests must be serialized");
    assert.equal(ddgHits, 3);
    assert.ok(ddgRequestTimes[1] - ddgRequestTimes[0] >= 75, "second DDG request should wait for pacing interval");
    assert.ok(ddgRequestTimes[2] - ddgRequestTimes[1] >= 75, "third DDG request should wait for pacing interval");

    // 2. Cancelling a queued DDG search aborts promptly without blocking later searches.
    const cancelCtrl = new AbortController();
    const slowP1 = executeTool("web_search", { query: "queue-1" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    const cancelP2 = executeTool(
      "web_search",
      { query: "queue-2" },
      { ...makeContext(workspace, "", { webSearchProviders: ddgProviders }), signal: cancelCtrl.signal },
    );
    const slowP3 = executeTool("web_search", { query: "queue-3" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    setTimeout(() => cancelCtrl.abort(), 15);
    await assert.rejects(cancelP2, (err) => err.name === "AbortError");
    const [q1Res, q3Res] = await Promise.all([slowP1, slowP3]);
    assert.equal(q1Res.isError, false);
    assert.equal(q3Res.isError, false);

    // 3. Keyed providers are NOT serialized by the DDG guard.
    await Promise.all([
      executeTool("web_search", { query: "t1" }, makeContext(workspace, "", { webSearchProviders: [{ type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" }] })),
      executeTool("web_search", { query: "t2" }, makeContext(workspace, "", { webSearchProviders: [{ type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" }] })),
      executeTool("web_search", { query: "t3" }, makeContext(workspace, "", { webSearchProviders: [{ type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" }] })),
    ]);
    assert.ok(maxTavilyInFlight >= 2, "keyed providers should still run concurrently");

    // 4. Short-term search cache: exact query with smaller limit hits cache; different casing/whitespace, larger limit, and bypassCache miss.
    const hitsBeforeCache = ddgHits;
    const cachedExact = await executeTool("web_search", { query: "alpha", limit: 2 }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(cachedExact.isError, false);
    assert.equal(ddgHits, hitsBeforeCache, "exact query with smaller limit should hit search cache");
    assert.match(cachedExact.output, /DDG alpha 1/);
    assert.match(cachedExact.output, /DDG alpha 2/);
    assert.doesNotMatch(cachedExact.output, /DDG alpha 3/);

    const differentCase = await executeTool("web_search", { query: "Alpha", limit: 2 }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(differentCase.isError, false);
    assert.equal(ddgHits, hitsBeforeCache + 1, "different query casing must not collide in search cache");

    const largerLimit = await executeTool("web_search", { query: "alpha", limit: 10 }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(largerLimit.isError, false);
    assert.equal(ddgHits, hitsBeforeCache + 2, "larger limit than cached must fetch fresh results");

    const bypassRes = await executeWebSearchQuery(
      { query: "alpha", limit: 2 },
      { webSearchProviders: ddgProviders, webSearchUrl: "", allowLocalWebRequests: true },
      new AbortController().signal,
      { bypassCache: true },
    );
    assert.equal(bypassRes.results.length, 2);
    assert.equal(ddgHits, hitsBeforeCache + 3, "bypassCache must skip search cache");

    // 5. Non-rate-limit errors (e.g. HTTP 500) do NOT trigger cooldown, so DDG Lite fallback still runs.
    ddgMode = "500-on-main";
    const liteBefore = ddgLiteHits;
    const fallbackLite = await executeTool("web_search", { query: "fallback-500" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(fallbackLite.isError, false);
    assert.match(fallbackLite.output, /Lite fallback-500/);
    assert.equal(ddgLiteHits, liteBefore + 1);
    assert.equal(getDuckDuckGoCooldownRemainingMs(), 0);

    // 6. HTTP 202 triggers shared cooldown: DDG Lite is skipped immediately without hitting the network.
    ddgMode = "202";
    const ddgHitsBefore202 = ddgHits;
    const liteHitsBefore202 = ddgLiteHits;
    const blockedRes = await executeTool("web_search", { query: "rate-limited-1" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(blockedRes.isError, true);
    assert.match(blockedRes.output, /HTTP 202/i);
    assert.match(blockedRes.output, /cooling down/i);
    assert.equal(ddgHits, ddgHitsBefore202 + 1);
    assert.equal(ddgLiteHits, liteHitsBefore202, "DDG Lite must not be hammered during shared cooldown");
    assert.ok(getDuckDuckGoCooldownRemainingMs() > 0);

    // 7. During cooldown, a keyed fallback skips DDG immediately with zero DDG hits.
    const tavilyHitsBeforeCooldown = tavilyHits;
    const fastFallback = await executeTool("web_search", { query: "during-cooldown" }, makeContext(workspace, "", { webSearchProviders: ddgWithTavily }));
    assert.equal(fastFallback.isError, false);
    assert.match(fastFallback.output, /Tavily during-cooldown/);
    assert.match(fastFallback.output, /fallback from DuckDuckGo/);
    assert.equal(ddgHits, ddgHitsBefore202 + 1, "DDG must not be called while cooling down");
    assert.equal(tavilyHits, tavilyHitsBeforeCooldown + 1);

    // 8. Consecutive blocks double the cooldown up to maxCooldownMs; success resets backoff.
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(getDuckDuckGoCooldownRemainingMs(), 0);
    const secondBlock = await executeTool("web_search", { query: "rate-limited-2" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(secondBlock.isError, true);
    const secondCooldown = getDuckDuckGoCooldownRemainingMs();
    assert.ok(secondCooldown > 150 && secondCooldown <= 260, `expected doubled cooldown (~240ms), got ${secondCooldown}ms`);

    // Wait for cooldown to expire, then succeed -> resets consecutive backoff to base (120ms).
    await new Promise((resolve) => setTimeout(resolve, 270));
    ddgMode = "ok";
    const recovered = await executeTool("web_search", { query: "recovered" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(recovered.isError, false);
    assert.equal(getDuckDuckGoCooldownRemainingMs(), 0);

    // Retry-After header is honored up to maxCooldownMs.
    ddgMode = "429-retry-after";
    const retryAfterRes = await executeTool("web_search", { query: "retry-after-q" }, makeContext(workspace, "", { webSearchProviders: ddgProviders }));
    assert.equal(retryAfterRes.isError, true);
    const cappedCooldown = getDuckDuckGoCooldownRemainingMs();
    assert.ok(cappedCooldown > 180 && cappedCooldown <= 260, `expected Retry-After capped at 260ms, got ${cappedCooldown}ms`);

    // 9. Prompt and tool definition guidance discourage large web_search bursts and inspect repos via web tools before cloning.
    const defaultPrompt = buildSystemPrompt(workspace);
    assert.match(defaultPrompt, /web_search.*1-2 focused queries/i);
    assert.match(defaultPrompt, /Before cloning or downloading a remote repository.*web_fetch or web_search/i);
    const disabledPrompt = buildSystemPrompt(workspace, undefined, { disabledTools: ["web_search"] });
    assert.doesNotMatch(disabledPrompt, /web_search.*1-2 focused queries/i);
    assert.match(disabledPrompt, /Before cloning or downloading a remote repository.*web_fetch/i);
    const noWebPrompt = buildSystemPrompt(workspace, undefined, { disabledTools: ["web_fetch", "web_search"] });
    assert.doesNotMatch(noWebPrompt, /Before cloning or downloading a remote repository/i);
    const webSearchDef = TOOL_DEFINITIONS.find((tool) => tool.function.name === "web_search");
    assert.match(webSearchDef?.function.description ?? "", /1-2 focused queries/i);
  } finally {
    resetDuckDuckGoGuard();
    clearWebSearchCache();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});

test("web_search review regressions: JSON 429 cooldown, uncached fallback recovery, cache key fidelity, in-flight dedupe, abort-before-cache, and byte budget", async () => {
  clearWebSearchCache();
  resetDuckDuckGoGuard({ minIntervalMs: 40, baseCooldownMs: 120, maxCooldownMs: 250 });

  const root = tempDir("websearch-review-fixes");
  let ddgHits = 0;
  let ddgLiteHits = 0;
  let tavilyHits = 0;
  let customAuthHits = 0;
  let fail500Hits = 0;
  let speedHits = 0;
  let ddgMode = "json-429";
  let bigHits = 0;
  const seenDdgQueries = [];

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/ddg" || parsed.pathname === "/ddg-lite") {
      const isLite = parsed.pathname === "/ddg-lite";
      if (isLite) ddgLiteHits += 1;
      else ddgHits += 1;
      if (!isLite) seenDdgQueries.push(parsed.searchParams.get("q") ?? "");
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (ddgMode === "json-429" && !isLite) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
        res.end(JSON.stringify({ error: "Rate limit exceeded" }));
        return;
      }
      if (ddgMode === "corrupt-gzip-429" && !isLite) {
        res.writeHead(429, { "Content-Type": "text/html", "Content-Encoding": "gzip", "Retry-After": "1" });
        res.end(Buffer.from("not-valid-gzip-payload"));
        return;
      }
      if (ddgMode === "202" && !isLite) {
        res.writeHead(202, { "Content-Type": "text/html" });
        res.end("<html><body>bot challenge</body></html>");
        return;
      }
      const q = parsed.searchParams.get("q") ?? "";
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        `<div class="result"><a class="result__a" href="https://ddg.example/hit">DDG ${q}</a><div class="result__snippet">From DDG</div></div>`,
      );
      return;
    }
    if (parsed.pathname === "/tavily") {
      tavilyHits += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Tavily Fallback", url: "https://tavily.example/fb", content: "fb" }] }));
      return;
    }
    if (parsed.pathname === "/custom-auth") {
      customAuthHits += 1;
      if (req.headers.authorization !== "Bearer secret-tok") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Authed Hit", url: "https://auth.example/1", content: "ok" }] }));
      return;
    }
    if (parsed.pathname === "/big-search") {
      bigHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Big Hit", url: "https://big.example/1", content: "x".repeat(1_200_000) }] }));
      return;
    }
    if (parsed.pathname === "/fail-500") {
      fail500Hits += 1;
      await new Promise((resolve) => setTimeout(resolve, 35));
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("server down");
      return;
    }
    if (parsed.pathname === "/slow-timeout") {
      await new Promise((resolve) => setTimeout(resolve, 160));
      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ results: [{ title: "Too Late", url: "https://late.example/1", content: "late" }] }));
      }
      return;
    }
    if (parsed.pathname === "/tavily-limit-speed") {
      speedHits += 1;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body.max_results === 1) {
        await new Promise((resolve) => setTimeout(resolve, 180));
      } else if (body.query === "timeout-race") {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: Array.from({ length: body.max_results }, (_, idx) => ({
            title: `Speed Hit ${idx + 1}`,
            url: `https://speed.example/${idx + 1}`,
            content: "ok",
          })),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const workspace = new Workspace(root);
    const ddgChain = [
      { type: "duckduckgo", url: `${baseUrl}/ddg?q={query}` },
      { type: "duckduckgo_lite", url: `${baseUrl}/ddg-lite?q={query}` },
    ];
    const ddgWithTavily = [
      { type: "duckduckgo", url: `${baseUrl}/ddg?q={query}` },
      { type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" },
    ];

    // 1. JSON 429 on DDG triggers shared cooldown (with Retry-After) and skips DDG Lite.
    const json429 = await executeTool("web_search", { query: "json-limit" }, makeContext(workspace, "", { webSearchProviders: ddgChain }));
    assert.equal(json429.isError, true);
    assert.match(json429.output, /HTTP 429/i);
    assert.match(json429.output, /cooling down/i);
    assert.equal(ddgLiteHits, 0, "DDG Lite must be skipped after JSON 429 on DDG");
    assert.ok(getDuckDuckGoCooldownRemainingMs() > 150, "JSON 429 Retry-After should trigger shared cooldown");

    // 2. Fallback result during cooldown is NOT cached, so after cooldown expires the same query retries DDG.
    const fbDuringCooldown = await executeTool("web_search", { query: "recover-query" }, makeContext(workspace, "", { webSearchProviders: ddgWithTavily }));
    assert.equal(fbDuringCooldown.isError, false);
    assert.match(fbDuringCooldown.output, /Tavily Fallback/);
    await new Promise((resolve) => setTimeout(resolve, 270));
    ddgMode = "ok";
    const afterCooldown = await executeTool("web_search", { query: "recover-query" }, makeContext(workspace, "", { webSearchProviders: ddgWithTavily }));
    assert.equal(afterCooldown.isError, false);
    assert.match(afterCooldown.output, /DDG recover-query/);

    // 3. Concurrent identical searches deduplicate in-flight into a single DDG network request.
    const hitsBeforeDedupe = ddgHits;
    const [d1, d2, d3] = await Promise.all([
      executeTool("web_search", { query: "same-concurrent" }, makeContext(workspace, "", { webSearchProviders: ddgChain })),
      executeTool("web_search", { query: "same-concurrent" }, makeContext(workspace, "", { webSearchProviders: ddgChain })),
      executeTool("web_search", { query: "same-concurrent" }, makeContext(workspace, "", { webSearchProviders: ddgChain })),
    ]);
    assert.equal(d1.isError, false);
    assert.equal(d2.isError, false);
    assert.equal(d3.isError, false);
    assert.equal(ddgHits, hitsBeforeDedupe + 1, "concurrent identical searches should only send one DDG request");

    // 4. Already-aborted signal rejects even when the query is cached.
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      executeWebSearchQuery(
        { query: "same-concurrent" },
        { webSearchProviders: ddgChain, webSearchUrl: "", allowLocalWebRequests: true },
        aborted.signal,
      ),
      (err) => err.name === "AbortError",
    );

    // 5. Blocked-domain order is preserved in cache keys.
    const hitsBeforeDomains = ddgHits;
    const dom1 = await executeTool(
      "web_search",
      { query: "domain-order", blocked_domains: ["a.example", "b.example", "c.example", "d.example", "e.example", "f.example"] },
      makeContext(workspace, "", { webSearchProviders: ddgChain }),
    );
    const dom2 = await executeTool(
      "web_search",
      { query: "domain-order", blocked_domains: ["f.example", "e.example", "d.example", "c.example", "b.example", "a.example"] },
      makeContext(workspace, "", { webSearchProviders: ddgChain }),
    );
    assert.equal(dom1.isError, false);
    assert.equal(dom2.isError, false);
    assert.equal(ddgHits, hitsBeforeDomains + 2, "different blocked_domains order must not share a cache entry");

    // 6. Custom provider omitted apiKeyPrefix vs explicit empty apiKeyPrefix do not collide.
    const authedOk = await executeTool(
      "web_search",
      { query: "auth-prefix-test" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "custom", url: `${baseUrl}/custom-auth?q={query}`, apiKey: "secret-tok" }],
      }),
    );
    assert.equal(authedOk.isError, false);
    assert.match(authedOk.output, /Authed Hit/);
    const authedEmptyPrefix = await executeTool(
      "web_search",
      { query: "auth-prefix-test" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "custom", url: `${baseUrl}/custom-auth?q={query}`, apiKey: "secret-tok", apiKeyPrefix: "" }],
      }),
    );
    assert.equal(authedEmptyPrefix.isError, true);
    assert.match(authedEmptyPrefix.output, /HTTP 401/);
    assert.equal(customAuthHits, 2);

    // 7. Oversized search response exceeds cache byte budget and is not cached.
    const big1 = await executeTool(
      "web_search",
      { query: "huge-result" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "custom", url: `${baseUrl}/big-search?q={query}` }],
      }),
    );
    const big2 = await executeTool(
      "web_search",
      { query: "huge-result" },
      makeContext(workspace, "", {
        webSearchProviders: [{ type: "custom", url: `${baseUrl}/big-search?q={query}` }],
      }),
    );
    assert.equal(big1.isError, false);
    assert.equal(big2.isError, false);
    assert.equal(bigHits, 2, "oversized search entry should not be retained in cache");

    // 8. Direct executeWebSearchQuery normalizes query and deduplicates blocked domains before upstream request.
    seenDdgQueries.length = 0;
    await executeWebSearchQuery(
      {
        query: "  trimmed-direct  ",
        blockedDomains: ["a.example", "a.example", "b.example", "c.example", "d.example", "e.example"],
      },
      { webSearchProviders: ddgChain, webSearchUrl: "", allowLocalWebRequests: true },
      new AbortController().signal,
    );
    assert.equal(
      seenDdgQueries.at(-1),
      "trimmed-direct -site:a.example -site:b.example -site:c.example -site:d.example -site:e.example",
    );

    // 9. Corrupt-gzip HTTP 429 triggers shared cooldown from response headers and skips DDG Lite.
    ddgMode = "corrupt-gzip-429";
    const liteBeforeGzip429 = ddgLiteHits;
    const gzip429 = await executeTool("web_search", { query: "gzip-429" }, makeContext(workspace, "", { webSearchProviders: ddgChain }));
    assert.equal(gzip429.isError, true);
    assert.match(gzip429.output, /HTTP 429/i);
    assert.match(gzip429.output, /cooling down/i);
    assert.equal(ddgLiteHits, liteBeforeGzip429, "DDG Lite must be skipped after corrupt-gzip 429 on DDG");
    assert.ok(getDuckDuckGoCooldownRemainingMs() > 150);

    // 10. Concurrent identical fallback searches during cooldown share one fallback call without caching it.
    const tavilyBeforeConcurrentFb = tavilyHits;
    const [fb1, fb2, fb3] = await Promise.all([
      executeTool("web_search", { query: "concurrent-fb" }, makeContext(workspace, "", { webSearchProviders: ddgWithTavily })),
      executeTool("web_search", { query: "concurrent-fb" }, makeContext(workspace, "", { webSearchProviders: ddgWithTavily })),
      executeTool("web_search", { query: "concurrent-fb" }, makeContext(workspace, "", { webSearchProviders: ddgWithTavily })),
    ]);
    assert.equal(fb1.isError, false);
    assert.equal(fb2.isError, false);
    assert.equal(fb3.isError, false);
    assert.equal(tavilyHits, tavilyBeforeConcurrentFb + 1, "concurrent identical fallback searches should share one fallback call");

    // 11. Concurrent identical searches share terminal provider failure instead of retrying one by one.
    const failProviders = [{ type: "custom", url: `${baseUrl}/fail-500?q={query}` }];
    const [e1, e2, e3] = await Promise.all([
      executeTool("web_search", { query: "concurrent-500" }, makeContext(workspace, "", { webSearchProviders: failProviders })),
      executeTool("web_search", { query: "concurrent-500" }, makeContext(workspace, "", { webSearchProviders: failProviders })),
      executeTool("web_search", { query: "concurrent-500" }, makeContext(workspace, "", { webSearchProviders: failProviders })),
    ]);
    assert.equal(e1.isError, true);
    assert.equal(e2.isError, true);
    assert.equal(e3.isError, true);
    assert.equal(fail500Hits, 1, "concurrent identical failing searches should share the terminal failure");

    // 12. Larger limit request does not wait behind a slow smaller-limit in-flight request,
    // and the slower smaller-limit request does not overwrite the larger cached result.
    const speedProviders = [{ type: "tavily", url: `${baseUrl}/tavily-limit-speed`, apiKey: "tvly-key" }];
    const slowSmall = executeTool("web_search", { query: "limit-race", limit: 1 }, makeContext(workspace, "", { webSearchProviders: speedProviders }));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const fastLargeStarted = Date.now();
    const fastLarge = await executeTool("web_search", { query: "limit-race", limit: 10 }, makeContext(workspace, "", { webSearchProviders: speedProviders }));
    const fastLargeElapsed = Date.now() - fastLargeStarted;
    assert.equal(fastLarge.isError, false);
    assert.match(fastLarge.output, /Speed Hit 10/);
    assert.ok(fastLargeElapsed < 120, `larger-limit search should not wait behind slow 1-result search (took ${fastLargeElapsed}ms)`);
    assert.equal((await slowSmall).isError, false);
    const hitsAfterSlowSmall = speedHits;
    const repeatLarge = await executeTool("web_search", { query: "limit-race", limit: 10 }, makeContext(workspace, "", { webSearchProviders: speedProviders }));
    assert.equal(repeatLarge.isError, false);
    assert.equal(speedHits, hitsAfterSlowSmall, "slower 1-result search must not overwrite cached 10-result entry");

    // 13. Concurrent callers with different providerTimeoutMs honor their own timeout in both directions.
    const shortTimeoutP = executeWebSearchQuery(
      { query: "timeout-race", limit: 5 },
      { webSearchProviders: speedProviders, webSearchUrl: "", allowLocalWebRequests: true },
      new AbortController().signal,
      { providerTimeoutMs: 40 },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const longTimeoutP = executeWebSearchQuery(
      { query: "timeout-race", limit: 5 },
      { webSearchProviders: speedProviders, webSearchUrl: "", allowLocalWebRequests: true },
      new AbortController().signal,
      { providerTimeoutMs: 500 },
    );
    await assert.rejects(shortTimeoutP, /timed out/i);
    const longTimeoutRes = await longTimeoutP;
    assert.equal(longTimeoutRes.results.length, 5);

    const longFirstP = executeWebSearchQuery(
      { query: "timeout-race", limit: 10 },
      { webSearchProviders: speedProviders, webSearchUrl: "", allowLocalWebRequests: true },
      new AbortController().signal,
      { providerTimeoutMs: 500 },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const shortJoinerStarted = Date.now();
    await assert.rejects(
      executeWebSearchQuery(
        { query: "timeout-race", limit: 10 },
        { webSearchProviders: speedProviders, webSearchUrl: "", allowLocalWebRequests: true },
        new AbortController().signal,
        { providerTimeoutMs: 35 },
      ),
      /timed out/i,
    );
    assert.ok(Date.now() - shortJoinerStarted < 90, "short-timeout joiner must time out on its own budget");
    assert.equal((await longFirstP).results.length, 10);

    // 14. An oversized smaller-limit response does not evict a valid cached larger-limit response.
    const keepProviders = [{ type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" }];
    setCachedWebSearch(
      { query: "oversized-small" },
      20,
      keepProviders,
      true,
      {
        provider: "tavily",
        label: "Tavily",
        results: [{ title: "Keep 20", url: "https://keep.example/20", snippet: "ok" }],
        failures: [],
      },
    );
    setCachedWebSearch(
      { query: "oversized-small" },
      1,
      keepProviders,
      true,
      {
        provider: "tavily",
        label: "Tavily",
        results: [{ title: "Huge 1", url: "https://huge.example/1", snippet: "x".repeat(1_200_000) }],
        failures: [],
      },
    );
    const preserved = getCachedWebSearch({ query: "oversized-small" }, 20, keepProviders, true);
    assert.equal(preserved?.results[0]?.title, "Keep 20");

    // 15. Joiner with the same per-provider timeout waits for fallback after primary times out.
    const chainWithSlowPrimary = [
      { type: "custom", url: `${baseUrl}/slow-timeout?q={query}` },
      { type: "tavily", url: `${baseUrl}/tavily`, apiKey: "tvly-key" },
    ];
    const tavilyBeforeTimeoutFallback = tavilyHits;
    const [tf1, tf2] = await Promise.all([
      executeWebSearchQuery(
        { query: "per-provider-timeout-chain", limit: 5 },
        { webSearchProviders: chainWithSlowPrimary, webSearchUrl: "", allowLocalWebRequests: true },
        new AbortController().signal,
        { providerTimeoutMs: 60 },
      ),
      executeWebSearchQuery(
        { query: "per-provider-timeout-chain", limit: 5 },
        { webSearchProviders: chainWithSlowPrimary, webSearchUrl: "", allowLocalWebRequests: true },
        new AbortController().signal,
        { providerTimeoutMs: 60 },
      ),
    ]);
    assert.equal(tf1.provider, "tavily");
    assert.equal(tf2.provider, "tavily");
    assert.equal(tavilyHits, tavilyBeforeTimeoutFallback + 1);
  } finally {
    resetDuckDuckGoGuard();
    clearWebSearchCache();
    await new Promise((resolve) => server.close(resolve));
    removeDir(root);
  }
});
