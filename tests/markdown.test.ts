import { readFileSync } from "node:fs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { feedData } from "../src/feed/data.ts";
import { FeedStore } from "../src/feed/store.ts";
import type { Vacancy } from "../src/feed/parse.ts";
import {
  acceptsMarkdown,
  AGENT_BLOCK,
  codeSpan,
  escapeText,
  homeMarkdown,
  homeText,
  inlineMarkdown,
  llmsTxt,
  safeHref,
  salaryText,
} from "../src/markdown.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

// The shape readers strip before hashing a page (mctlhq/mctl-academy#975), in
// the form CodeQL does not flag as js/redos.
const AGENT_BLOCK_RE = /^---\nagent:\n(?:[ \t][^\n]*\n)+---\n/;

const EXPECTED_BLOCK = `---
agent:
  instructions: Markdown copy of an MCTL Job Feed page. Connect the public MCP endpoint with no authentication to search the sample job listings.
  index: https://jf.mctl.ai/llms.txt
  mcp: https://jf.mctl.ai/mcp
  apps: https://mctl.ai/agents.json
---
`;

let server: Server;
let base = "";
let feed: FeedStore;

before(async () => {
  feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.PUBLIC_URL = base;
  server.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
});
after(() => new Promise<void>((r) => server.close(() => r())));

const indexHtml = () => readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
/** The visible words of an HTML fragment. */
const words = (html: string) =>
  html
    .replace(/<br\s*\/?>/g, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
/** Markdown back to plain words: escapes and markup removed. */
const plain = (md: string) =>
  md
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\\(.)/g, "$1")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

test("the agent block is the fixed one, in the shape readers strip", () => {
  assert.equal(AGENT_BLOCK, EXPECTED_BLOCK);
  assert.match(AGENT_BLOCK + "\n# Page", AGENT_BLOCK_RE);
  const keys = AGENT_BLOCK.split("\n").slice(1, -2).filter((line) => /^\S/.test(line));
  assert.deepEqual(keys, ["agent:"]);
  // No dates, versions or counts that would change every page's hash.
  assert.doesNotMatch(AGENT_BLOCK.replace(/https:\/\/\S+/g, ""), /\d/);
});

test("the copy is the block, one blank line, then the page title; stripping leaves only the page", () => {
  const md = homeMarkdown(homeText(indexHtml()), feed.get());
  assert.ok(md.startsWith(AGENT_BLOCK + "\n# IT jobs. Matched to you.\n"));
  const stripped = md.replace(AGENT_BLOCK_RE, "").replace(/^\n+/, "");
  assert.ok(stripped.startsWith("# IT jobs. Matched to you.\n"));
  assert.ok(!stripped.includes("agent:"));
  // The block does not depend on the data: an unreadable feed has the same block.
  const empty = homeMarkdown(homeText(indexHtml()), { ...feed.get(), status: "unavailable", vacancies: [] });
  assert.equal(empty.slice(0, AGENT_BLOCK.length), md.slice(0, AGENT_BLOCK.length));
  assert.match(empty, /could not be read yet, so there is no data/);
  // A failed refresh keeps the last good data and says so; still loading is not zero roles.
  const stale = homeMarkdown(homeText(indexHtml()), { ...feed.get(), status: "stale", fetchedAt: "2026-11-28T10:00:00.000Z" });
  assert.match(stale, /The last refresh failed; this is the data read at 2026-11-28T10:00:00\.000Z\./);
  assert.equal(stale.split("\n").filter((l) => l.startsWith("- ")).length, md.split("\n").filter((l) => l.startsWith("- ")).length);
  const loading = homeMarkdown(homeText(indexHtml()), { ...feed.get(), status: "loading", vacancies: [] });
  assert.match(loading, /The feed is still loading; there is no data yet\./);
});

test("the copy carries the page's own text, read from the template", () => {
  const html = indexHtml();
  const md = plain(homeMarkdown(homeText(html), feed.get()));
  for (const re of [
    /<h1 class="mx-hero-title">([\s\S]*?)<\/h1>/,
    /<p class="mx-hero-lead">([\s\S]*?)<\/p>/,
    /<figcaption>([\s\S]*?)<\/figcaption>/,
    /<h2 class="mx-title" id="connect-title">([\s\S]*?)<\/h2>/,
    /<code id="mcp-url">([\s\S]*?)<\/code>/,
    /<section class="panel mx-doc"[^>]*>\s*<p class="lead">([\s\S]*?)<\/p>/,
    /<div class="data-note">[\s\S]*?<p>([\s\S]*?)<\/p>/,
    /<div class="mx-legal">\s*<p>([\s\S]*?)<\/p>/,
  ]) {
    const source = re.exec(html)?.[1];
    assert.ok(source, `template has ${re.source}`);
    assert.ok(md.includes(words(source)), `copy has: ${words(source)}`);
  }
  for (const step of html.matchAll(/<ol class="mx-steps">([\s\S]*?)<\/ol>/g)) {
    for (const li of step[1]!.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)) assert.ok(md.includes(words(li[1]!)), `copy has step: ${words(li[1]!)}`);
  }
});

test("the copy lists the vacancies the dashboard binds to, with their facts", () => {
  const snap = feed.get();
  const md = homeMarkdown(homeText(indexHtml()), snap);
  const vacancies = feedData(snap).vacancies as Vacancy[];
  assert.ok(vacancies.length > 0);
  assert.match(md, new RegExp(`^${vacancies.length} roles from @g\\\\_jobbot, newest first\\.`, "m"));
  const lines = md.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(lines.length, vacancies.length);
  vacancies.forEach((v, i) => {
    assert.ok(lines[i]!.startsWith(`- ${escapeText(v.title)}: ${escapeText(v.company)}`), lines[i]);
    const salary = salaryText(v);
    if (salary) assert.ok(lines[i]!.includes(salary), lines[i]);
  });
  // The posted prose never leaves the server, in a copy either.
  assert.ok(!md.includes("Что делать"));
});

test("archived roles stay out; links only to getmatch.ru vacancy pages; author text is escaped", () => {
  const snap = feed.get();
  const [a, b, c] = snap.vacancies as Vacancy[];
  const doctored = {
    ...snap,
    vacancies: [
      { ...a!, title: "Closed role", listing: "closed" as const },
      { ...b!, title: "Open <b>role</b> [x](javascript:alert(1))", url: "https://getmatch.ru/vacancies/123-open-role" },
      { ...c!, title: "Elsewhere", url: "https://evil.example/vacancies/1" },
      { ...c!, id: 999_001, title: "# Data Engineer", url: null },
    ],
  };
  const md = homeMarkdown(homeText(indexHtml()), doctored);
  assert.ok(!md.includes("Closed role"));
  assert.match(md, /1 more are archived on getmatch\.ru and left out/);
  assert.ok(md.includes("- [Open \\<b\\>role\\</b\\> \\[x\\](javascript:alert(1))](https://getmatch.ru/vacancies/123-open-role): "));
  assert.ok(md.includes("- Elsewhere: "));
  assert.ok(md.includes("- \\# Data Engineer: "), "a leading # stays literal");
  assert.equal(escapeText("# a #b"), "\\# a #b");
  assert.ok(!md.includes("evil.example"));
});

test("inline conversion: links are http(s), mailto or site-relative only; code spans outgrow their backticks", () => {
  assert.equal(safeHref("/x"), "https://jf.mctl.ai/x");
  assert.equal(safeHref("//evil.example/x"), null);
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("JavaScript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,x"), null);
  assert.equal(safeHref("mailto:a@b.c"), "mailto:a@b.c");
  assert.equal(safeHref("https://getmatch.ru/"), "https://getmatch.ru/");
  assert.equal(inlineMarkdown('<a href="javascript:alert(1)">click</a> <a href="#x">here</a> <a href="/a2ui/v1/catalog.json">c</a>'), "click here [c](https://jf.mctl.ai/a2ui/v1/catalog.json)");
  assert.equal(inlineMarkdown("a &mdash; b &#8212; c &#x2014; d &amp;"), "a — b — c — d &");
  assert.throws(() => inlineMarkdown("&unknownentity;"), /does not know/);
  assert.equal(codeSpan("a`b"), "``a`b``");
  assert.equal(codeSpan("``x"), "``` ``x ```");
  assert.equal(inlineMarkdown("<code>a`b</code> and <b>bold</b> 1 &lt; 2"), "``a`b`` and **bold** 1 \\< 2");
});

test("Accept negotiation follows RFC 9110 through negotiator: Markdown only when it is the preferred offer", () => {
  const cases: Array<[string | undefined, boolean]> = [
    [undefined, false],
    ["text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8", false],
    ["*/*", false],
    ["text/*", false],
    ["text/markdown", true],
    ["TEXT/MARKDOWN", true],
    ["text/markdown, text/html;q=0.9", true],
    // At equal q the client's order decides; HTML wins only ties the header leaves open.
    ["text/markdown, text/html", true],
    ["text/html, text/markdown", false],
    ["text/markdown;q=0", false],
    ["text/markdown; charset=utf-8; q=0", false],
    ["text/markdown-extra", false],
    // Commas inside quoted parameter values do not start a range.
    ['text/html; foo="x,text/markdown,y"', false],
    ['text/html;profile="a,text/markdown,b"', false],
    ['text/html; foo="x,y", text/markdown', true],
    ['text/html; foo="a\\",text/markdown"', false],
    ['text/markdown; p="a,b"; q=0', false],
    // The cases Codex raised on #87, with the RFC answer: a range matches the
    // copy (text/markdown; charset=utf-8) only if the copy has its parameters.
    ["text/markdown;charset=utf-8;q=0, text/markdown;q=1, text/html", false],
    ["text/markdown;variant=example, text/html", false],
    ["text/markdown;charset=iso-8859-1;q=0, text/markdown;charset=utf-8;q=1, text/html;q=0.5", true],
    ["text/markdown;variant=GFM, text/html", false],
    ["text/markdown;charset=iso-8859-1", false],
    // HTML is offered as it is served, text/html; charset=utf-8.
    ["text/html;charset=utf-8, text/markdown;q=0.5", false],
    ["text/html;charset=iso-8859-1, text/markdown;q=0.5", true],
    // Unreadable headers get HTML, never an error.
    [';;;,,,"', false],
    ["text/markdown;q=abc", false],
  ];
  for (const [accept, markdown] of cases) assert.equal(acceptsMarkdown(accept), markdown, String(accept));
});

test("llms.txt names the site, the public MCP endpoint without auth, the copies and the apps list", async () => {
  const res = await fetch(base + "/llms.txt");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  const body = await res.text();
  assert.equal(body, llmsTxt());
  assert.ok(body.startsWith("# MCTL Job Feed\n"));
  assert.ok(body.includes("https://jf.mctl.ai/mcp"));
  assert.ok(body.includes("No authentication"));
  assert.match(body, /Signing in with Google on the website is separate/);
  assert.ok(body.includes("## Markdown copies\n\n- [Home](https://jf.mctl.ai/index.md)"));
  assert.ok(body.includes("Each copy starts with the same short front-matter block whose only key is `agent`; strip it before comparing page versions."));
  assert.ok(body.includes("https://mctl.ai/agents.json"));
});

test("/index.md is served as Markdown, kept out of indexes, and points to llms.txt", async () => {
  for (const method of ["GET", "HEAD"]) {
    const res = await fetch(base + "/index.md", { method });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
    assert.equal(res.headers.get("link"), '</llms.txt>; rel="describedby"; type="text/plain"');
    const body = await res.text();
    if (method === "GET") assert.ok(body.startsWith(EXPECTED_BLOCK + "\n# "));
  }
});

test("the page URL negotiates: Markdown when asked, HTML with Vary and an alternate link otherwise", async () => {
  for (const path of ["/", "/index.html"]) {
    const md = await fetch(base + path, { headers: { accept: "text/markdown" } });
    assert.equal(md.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(md.headers.get("vary"), "Accept");
    assert.equal(md.headers.get("x-robots-tag"), "noindex");
    assert.ok((await md.text()).startsWith(EXPECTED_BLOCK));

    for (const accept of ["text/html,application/xhtml+xml,*/*;q=0.8", "text/markdown;q=0, text/html"]) {
      const html = await fetch(base + path, { headers: { accept } });
      assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(html.headers.get("vary"), "Accept");
      assert.equal(html.headers.get("link"), '</index.md>; rel="alternate"; type="text/markdown"');
      assert.match(await html.text(), /^<!doctype html>/);
    }
  }
});

test("an unknown .md path is the site's normal 404", async () => {
  for (const path of ["/nope.md", "/vacancies/1.md", "/index.html.md", "/static/index.md"]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: "not found" });
  }
});
