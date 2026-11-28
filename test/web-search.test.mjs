/**
 * U1: tool web_search — parser DuckDuckGo (html + lite) + integration qua local
 * server (SCODER_SEARCH_URL). SSRF pinning dùng lại của webfetch nên private IP
 * phải được phép qua SCODER_WEB_ALLOW_PRIVATE=1 trong test — đồng thời chính nó
 * chứng minh đường fetch đi qua resolvePinnedAddress.
 *
 * Chạy: npm run build && node --test test/web-search.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { parseSearchResults, unwrapDdgUrl, toolWebSearch } from "../dist/tools/web-search.js";

const HTML_FIXTURE = `
<html><body>
<div class="result results_links results_links_deep web-result ">
  <div class="links_main links_deep result__body">
    <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fblog.angular.io%2Fv22-is-out&rut=deadbeef">Angular &amp; v22 release</a></h2>
    <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fblog.angular.io%2Fv22-is-out">Angular v22 brings <b>signals</b> &amp; zoneless by default.</a>
  </div>
</div>
<div class="result results_links web-result result--ad">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fads.example.com%2F">Buy Angular course</a>
  <a class="result__snippet">ad</a>
</div>
<div class="result results_links web-result">
  <div><a rel="nofollow" class="result__a" href="https://en.wikipedia.org/wiki/AngularJS">AngularJS - Wikipedia</a>
  <div class="result__snippet">AngularJS is a ...</div></div>
</div>
</body></html>`;

const LITE_FIXTURE = `
<table><tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fangular.dev%2F">angular.dev</a></td></tr>
<tr><td class="result-snippet">The official Angular site &amp; docs.</td></tr>
<tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fx">example</a></td></tr>
<tr><td class="result-snippet">snippet two</td></tr></table>`;

describe("web_search parser", () => {
  it("parse html endpoint: title/url unwrap/snippet, bỏ ads", () => {
    const rs = parseSearchResults(HTML_FIXTURE);
    assert.equal(rs.length, 2);
    assert.equal(rs[0].url, "https://blog.angular.io/v22-is-out");
    assert.equal(rs[0].title, "Angular & v22 release");
    assert.match(rs[0].snippet, /signals.*zoneless/);
    assert.equal(rs[1].url, "https://en.wikipedia.org/wiki/AngularJS");
  });

  it("parse lite markup: uddg links + td snippet", () => {
    const rs = parseSearchResults(LITE_FIXTURE);
    assert.equal(rs.length, 2);
    assert.equal(rs[0].url, "https://angular.dev/");
    assert.equal(rs[0].snippet, "The official Angular site & docs.");
  });

  it("unwrapDdgUrl: không uddg thì giữ http(s), junk thì rỗng", () => {
    assert.equal(unwrapDdgUrl("https://direct.example/a"), "https://direct.example/a");
    assert.equal(unwrapDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fx.io%2F"), "https://x.io/");
    assert.equal(unwrapDdgUrl("/about"), "");
  });

  it("page chống bot / không result → [] (tool vẫn trả ok để model đổi query)", () => {
    assert.deepEqual(parseSearchResults("<html><body>anomaly detected</body></html>"), []);
  });
});

describe("web_search tool (local endpoint)", () => {
  const ctx = { workdir: ".", signal: new AbortController().signal };

  it("query rỗng → ERROR", async () => {
    const r = await toolWebSearch(ctx, { query: "  " });
    assert.equal(r.ok, false);
    assert.match(r.output, /query is required/);
  });

  it("fetch qua pinnedRequest, trả danh sách đánh số + cảnh báo UNTRUSTED", async () => {
    const server = http.createServer((req, res) => {
      assert.match(req.url ?? "", /q=angular(\+|%20)latest/);
      res.setHeader("content-type", "text/html");
      res.end(HTML_FIXTURE);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    process.env.SCODER_SEARCH_URL = `http://127.0.0.1:${port}/html/`;
    process.env.SCODER_WEB_ALLOW_PRIVATE = "1";
    try {
      const r = await toolWebSearch(ctx, { query: "angular latest" });
      assert.equal(r.ok, true);
      assert.match(r.output, /UNTRUSTED/);
      assert.match(r.output, /1\. Angular & v22 release/);
      assert.match(r.output, /https:\/\/blog\.angular\.io\/v22-is-out/);
    } finally {
      delete process.env.SCODER_SEARCH_URL;
      delete process.env.SCODER_WEB_ALLOW_PRIVATE;
      server.close();
    }
  });

  it("HTTP lỗi → ok:false, hint rõ", async () => {
    const server = http.createServer((_req, res) => { res.statusCode = 503; res.end("no"); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    process.env.SCODER_SEARCH_URL = `http://127.0.0.1:${port}/html/`;
    process.env.SCODER_WEB_ALLOW_PRIVATE = "1";
    try {
      const r = await toolWebSearch(ctx, { query: "x" });
      assert.equal(r.ok, false);
      assert.match(r.output, /HTTP 503/);
      assert.match(r.output, /web_fetch/);
    } finally {
      delete process.env.SCODER_SEARCH_URL;
      delete process.env.SCODER_WEB_ALLOW_PRIVATE;
      server.close();
    }
  });

  it("private IP vẫn bị chặn khi không bật SCODER_WEB_ALLOW_PRIVATE", async () => {
    const prev = process.env.SCODER_WEB_ALLOW_PRIVATE;
    delete process.env.SCODER_WEB_ALLOW_PRIVATE;
    process.env.SCODER_SEARCH_URL = "http://127.0.0.1:9/";
    try {
      const r = await toolWebSearch(ctx, { query: "x" });
      assert.equal(r.ok, false);
      assert.match(r.output, /private|Blocked/);
    } finally {
      delete process.env.SCODER_SEARCH_URL;
      if (prev !== undefined) process.env.SCODER_WEB_ALLOW_PRIVATE = prev;
    }
  });
});
