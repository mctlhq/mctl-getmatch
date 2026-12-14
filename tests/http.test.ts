import { runInNewContext } from "node:vm";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";
import { COVERAGE } from "../src/mcp/coverage.ts";

let server: Server;
let base = "";
let feed: FeedStore;

before(async () => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-00";
  process.env.DEV_LOGIN = "1";
  // The dev-login user is the admin, so /share reaches the view-id guard.
  process.env.ADMIN_GOOGLE_SUB = "dev";
  feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
  process.env.PUBLIC_URL = base;
  server.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
});
after(() => new Promise<void>((r) => server.close(() => r())));

test("pages carry their own CSP; the app document is sandboxed", async () => {
  const page = await fetch(base + "/");
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  const app = await fetch(base + "/mcp-app.html");
  const csp = app.headers.get("content-security-policy") ?? "";
  assert.match(csp, /sandbox allow-scripts/);
  assert.match(csp, /default-src 'none'/);
  const html = await app.text();
  assert.ok(!html.includes("/*INLINE:"), "all assets are inlined");
});

test("the public page can load its design assets from this origin", async () => {
  const page = await fetch(base + "/");
  assert.match(page.headers.get("content-security-policy") ?? "", /font-src 'self'/);
  assert.ok((await page.text()).includes('href="/static/ecosystem.css"'));
  const css = await fetch(base + "/static/ecosystem.css");
  assert.equal(css.status, 200);
  assert.ok(css.headers.get("content-type")?.startsWith("text/css"));
  assert.ok((await css.text()).includes("syne-latin-wght-normal.woff2"));
  const font = await fetch(base + "/static/syne-latin-wght-normal.woff2");
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  assert.equal(Buffer.from(await font.arrayBuffer()).toString("ascii", 0, 4), "wOF2");
  const license = await fetch(base + "/static/syne-OFL.txt");
  assert.equal(license.status, 200);
  assert.match(await license.text(), /SIL Open Font License/);
});

test("the page theme follows the system only, live, and ignores a stored choice", async () => {
  const html = await (await fetch(base + "/")).text();
  assert.doesNotMatch(html, /data-mx-theme|auto-theme/);
  assert.doesNotMatch(html, /docs\.mctl\.ai|mctl\.ai\/platform/);
  const dataset: Record<string, string> = {};
  let changed = () => {};
  const media = { matches: true, addEventListener: (_: string, fn: () => void) => { changed = fn; } };
  const script = await (await fetch(base + "/static/theme.js")).text();
  runInNewContext(script, {
    document: { documentElement: { dataset } },
    matchMedia: (q: string) => { assert.equal(q, "(prefers-color-scheme: dark)"); return media; },
    localStorage: { getItem: () => "light" },
  });
  assert.equal(dataset.theme, "dark");
  media.matches = false;
  changed();
  assert.equal(dataset.theme, "light");
  const app = await (await fetch(base + "/static/app.js")).text();
  assert.doesNotMatch(app, /gm-theme"|data-mx-theme|auto-theme/);
});

test("the public page is English only and keeps the disclaimer short", async () => {
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /<html lang="en"/);
  assert.doesNotMatch(html, /\p{Script=Cyrillic}/u);
  assert.doesNotMatch(html, /data-mx-lang|class="l (en|ru)"|data-text-ru/);
  for (const name of ["app.js", "walkthrough.js", "runlog.js"]) {
    const res = await fetch(`${base}/static/${name}`);
    assert.equal(res.status, 200, name);
    const script = await res.text();
    assert.doesNotMatch(script, /\p{Script=Cyrillic}|gm-lang|data-mx-lang|ru-RU/u, name);
  }
  // The static page must not claim a live feed before any read succeeds.
  assert.doesNotMatch(html, /Live ·|Live walkthrough/);
  // Static copy cannot know the feed state, so it claims none.
  assert.doesNotMatch(html, /\b(are|is|read) live\b|\blive (vacanc|feed|dashboard)|a live,/i);
  assert.doesNotMatch(/<figure class="demo"[\s\S]*?<\/figure>/.exec(html)?.[0] ?? "", /live feed|feed now/);
  const note = /<div class="job-note">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  assert.match(note, /<p>Concept demo by MCTL\. Not affiliated with or endorsed by getmatch, a trademark of its owner\.<\/p>\s*<details>\s*<summary>About the data<\/summary>/);
});

test("probes: /healthz reports the feed, /readyz answers without it", async () => {
  const h = await fetch(base + "/healthz");
  assert.equal(h.status, 200);
  assert.ok(["loading", "ok", "stale", "unavailable"].includes(((await h.json()) as { feed: { status: string } }).feed.status));
  const r = await fetch(base + "/readyz");
  assert.equal(r.status, 200);
});

test("a malformed cookie does not break /api/me or /api/stream", async () => {
  const headers = { cookie: "gm_session=%" };
  const me = await fetch(base + "/api/me", { headers });
  assert.equal(me.status, 200);
  for (let i = 0; i < 3; i++) {
    const ac = new AbortController();
    const st = await fetch(base + "/api/stream", { headers, signal: ac.signal });
    assert.equal(st.status, 200);
    ac.abort();
  }
});

test("an open view's polls do not lock /mcp out for other callers", async () => {
  const poll = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "jobfeed_feed_dashboard", arguments: { since_version: "1" } } });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (let i = 0; i < 700; i++) {
    const r = await fetch(base + "/mcp", { method: "POST", headers, body: poll });
    assert.notEqual(r.status, 429, `poll ${i} was rate limited`);
    await r.body?.cancel();
  }
  const other = await fetch(base + "/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
  assert.notEqual(other.status, 429);
  await other.body?.cancel();
});

test("editing needs a session and a same-origin request", async () => {
  const body = JSON.stringify({ input: "/sort salary" });
  const anon = await fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base }, body });
  assert.equal(anon.status, 401);
  const login = await fetch(base + "/auth/dev-login", { redirect: "manual" });
  const cookie = (login.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
  const cross = await fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", cookie }, body });
  assert.equal(cross.status, 403);
  const ok = await fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body });
  assert.equal(ok.status, 200);
});

test("MCP: tools take no peer, render the ui:// view and apply edits", async () => {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["jobfeed_edit_dashboard", "jobfeed_feed_dashboard", "jobfeed_match_vacancies", "jobfeed_whats_new"]);
    const uris = new Set<string>();
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
      assert.ok(!props.some((p) => /peer|chat|channel/i.test(p)), `${t.name} exposes ${props}`);
      if (t.name === "jobfeed_match_vacancies" || t.name === "jobfeed_whats_new") continue; // text tools, no view
      uris.add((t._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri ?? "");
    }
    // The view URI names the view's content, so a host that caches by URI fetches a changed view.
    assert.equal(uris.size, 1);
    const [uri] = [...uris];
    assert.match(uri!, /^ui:\/\/mctl-jobfeed\/dashboard-[0-9a-f]{12}\.html$/);
    const matched = await client.callTool({ name: "jobfeed_match_vacancies", arguments: { profile: "Python, Django, PostgreSQL" } });
    const mr = matched.structuredContent as { considered: number; feed?: { status: string }; matches: Array<{ matched: string[] }> };
    assert.ok(mr.considered > 0 && mr.feed?.status);
    for (const m of mr.matches) assert.ok(m.matched.length > 0);
    // Every answer that lists or counts roles says the feed is a sample.
    const covered = (r: unknown, what: string) => {
      const a = r as { content: Array<{ text: string }>; structuredContent: { coverage?: string } };
      assert.ok(a.content[0]!.text.includes(COVERAGE), `${what} text`);
      assert.equal(a.structuredContent.coverage, COVERAGE, `${what} structuredContent`);
    };
    assert.match(COVERAGE, /sample[\s\S]*not the full getmatch\.ru catalog/);
    assert.ok(client.getInstructions()?.includes(COVERAGE), "instructions");
    covered(matched, "match");

    // Short, neutral tool descriptions: ChatGPT's tool classifier flagged the full
    // component spec as "Suspicious Instruction"; the spec is served by /help instead.
    const edit = tools.find((t) => t.name === "jobfeed_edit_dashboard")!;
    assert.ok((edit.description ?? "").length < 600, `edit description is ${edit.description?.length} chars`);
    assert.doesNotMatch(edit.description ?? "", /closed|exactly one|Component catalog/i);
    const res = await client.readResource({ uri: uri! });
    assert.equal(res.contents[0]?.mimeType, "text/html;profile=mcp-app");
    const legacy = await client.readResource({ uri: "ui://mctl-jobfeed/dashboard.html" });
    assert.equal((legacy.contents[0] as { text: string }).text, (res.contents[0] as { text: string }).text, "an old chat's URI serves the current view");
    const help = await client.callTool({ name: "jobfeed_edit_dashboard", arguments: { dashboard_id: "m:00000000000000000000000000000000", command: "/help" } });
    assert.match((help.content as Array<{ text: string }>)[0]!.text, /Component catalog[\s\S]*ui\.filters keys/, "/help carries the component reference");
    const stale = await client.readResource({ uri: "ui://mctl-jobfeed/dashboard-0123456789ab.html" });
    assert.match((res.contents[0] as { text: string }).text, /class="app-coverage"[\s\S]*not the full getmatch\.ru catalog/, "the view says it too");
    assert.equal(stale.contents[0]?.uri, "ui://mctl-jobfeed/dashboard-0123456789ab.html");
    assert.equal(stale.contents[0]?.mimeType, "text/html;profile=mcp-app");
    assert.equal((stale.contents[0] as { text: string }).text, (res.contents[0] as { text: string }).text, "an earlier hashed URI serves the current view");

    const shown = await client.callTool({ name: "jobfeed_feed_dashboard", arguments: {} });
    const sc = shown.structuredContent as { dashboardId: string; version: string; a2ui: unknown[] };
    assert.match(sc.dashboardId, /^m:[0-9a-f]{32}$/);
    assert.equal(sc.a2ui.length, 1);
    covered(shown, "dashboard");

    const same = await client.callTool({ name: "jobfeed_feed_dashboard", arguments: { dashboard_id: sc.dashboardId, since_version: sc.version } });
    assert.equal((same.structuredContent as { unchanged?: boolean }).unchanged, true);

    const edited = await client.callTool({ name: "jobfeed_edit_dashboard", arguments: { dashboard_id: sc.dashboardId, command: "/filter stack:Go" } });
    assert.ok(!edited.isError);
    covered(edited, "edit");
    assert.notEqual((edited.structuredContent as { version: string }).version, sc.version);

    const bad = await client.callTool({ name: "jobfeed_edit_dashboard", arguments: { dashboard_id: sc.dashboardId, surface: { components: [{ id: "root", component: "Iframe" }], ui: {} } } });
    assert.equal(bad.isError, true);
    const share = await client.callTool({ name: "jobfeed_edit_dashboard", arguments: { dashboard_id: sc.dashboardId, command: "/share" } });
    assert.equal(share.isError, true);
  } finally {
    await client.close();
  }
});

test("the page's MCP App mode edits a minted view dashboard and mirrors the user's layout", async () => {
  const login = await fetch(base + "/auth/dev-login", { redirect: "manual" });
  const cookie = (login.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
  const post = (payload: object) =>
    fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify(payload) });

  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  try {
    const show = async (id?: string) =>
      ((await client.callTool({ name: "jobfeed_feed_dashboard", arguments: id ? { dashboard_id: id } : {} })).structuredContent as {
        dashboardId: string;
        surface: { ui: { sort?: string; style?: { scheme?: string } } };
      });
    const id = (await show()).dashboardId;

    // A made-up id is refused rather than silently creating or editing something.
    assert.equal((await post({ input: "/sort salary", dashboard_id: "m:00000000000000000000000000000000" })).status, 404);
    assert.equal((await post({ input: "/sort salary", dashboard_id: "u:someone" })).status, 404);

    // Mirror copies the user's own layout onto the view's dashboard.
    assert.equal((await post({ input: "/theme dark" })).status, 200);
    assert.equal((await post({ mirror: true, dashboard_id: id })).status, 200);
    assert.equal((await show(id)).surface.ui.style?.scheme, "dark");

    // An edit with dashboard_id changes the view's dashboard, not the user's.
    assert.equal((await post({ input: "/theme light", dashboard_id: id })).status, 200);
    assert.equal((await show(id)).surface.ui.style?.scheme, "light");
    assert.equal((await post({ mirror: true, dashboard_id: id })).status, 200);
    assert.equal((await show(id)).surface.ui.style?.scheme, "dark", "the user's own layout stayed dark");

    // /share publishes only the user's own layout, even for the admin.
    assert.equal((await post({ input: "/theme light", dashboard_id: id })).status, 200);
    const refused = await post({ input: "/share", dashboard_id: id });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /embedded view/);
    assert.notEqual((await show()).surface.ui.style?.scheme, "light", "the shared layout did not change");
  } finally {
    await client.close();
  }
});

test("/api/match ranks a profile for anyone on the site and refuses other origins", async () => {
  const post = (origin: string, payload: object) =>
    fetch(base + "/api/match", { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(payload) });
  assert.equal((await post("https://evil.example", { profile: "Python" })).status, 403);
  assert.equal((await post(base, { nope: 1 })).status, 400);
  const ok = await post(base, { profile: "Python, Django, PostgreSQL" });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as { considered: number; open: number; openIds: number[]; matches: Array<{ id: number; score: number; matched: string[] }> };
  assert.ok(body.considered > 0);
  for (const m of body.matches) assert.ok(m.matched.length > 0, "every match shares a skill");
  assert.equal(body.openIds.length, body.open, "the page is told which roles were ranked over");
  for (const m of body.matches) assert.ok(body.openIds.includes(m.id));
  // A post with no stack is skipped by the ranker, so it was not ranked over.
  const bare = feed.get().vacancies.find((v) => v.id === body.openIds[0])!;
  const stack = bare.stack;
  bare.stack = [];
  try {
    const again = (await (await post(base, { profile: "Python" })).json()) as { openIds: number[] };
    assert.ok(!again.openIds.includes(bare.id), "an unranked role is not claimed as ranked");
    assert.equal(again.openIds.length, body.openIds.length - 1);
  } finally {
    bare.stack = stack;
  }
});

test("MCP: every tool call leaves one log line with what the dashboard now shows; profiles are never logged", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const orig = console.log;
  console.log = (s: unknown) => { try { const o = JSON.parse(String(s)); if (o.msg === "mcp tool") lines.push(o); } catch { /* not ours */ } };
  const client = new Client({ name: "test", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
    const shown = await client.callTool({ name: "jobfeed_feed_dashboard", arguments: {} });
    const sc = shown.structuredContent as { dashboardId: string; version: string };
    await client.callTool({ name: "jobfeed_feed_dashboard", arguments: { dashboard_id: sc.dashboardId, since_version: sc.version } });
    const edited = await client.callTool({ name: "jobfeed_edit_dashboard", arguments: { dashboard_id: sc.dashboardId, command: "/filter q:AI Infrastructure" } });
    const text = (edited.content as Array<{ text: string }>)[0]!.text;
    assert.match(text, /Saved filters on this dashboard: \{"query":"AI Infrastructure"\}/, "the host model is told what narrows the view");
    assert.ok(Array.isArray((edited.structuredContent as { suggestions?: unknown[] }).suggestions));
    await client.callTool({ name: "jobfeed_edit_dashboard", arguments: { dashboard_id: sc.dashboardId, command: "/nope" } });
    await client.callTool({ name: "jobfeed_match_vacancies", arguments: { profile: "SECRET-PROFILE Python" } });
  } finally {
    console.log = orig;
    await client.close();
  }
  assert.deepEqual(lines.map((l) => l.tool), ["jobfeed_feed_dashboard", "jobfeed_edit_dashboard", "jobfeed_edit_dashboard", "jobfeed_match_vacancies"], "the view's polls are not logged");
  assert.deepEqual(lines[1]!.filters, { query: "AI Infrastructure" });
  assert.equal(lines[1]!.input, "/filter q:AI Infrastructure");
  assert.equal(lines[2]!.outcome, "error");
  assert.ok(!JSON.stringify(lines).includes("SECRET-PROFILE"));
  assert.equal(lines[3]!.profileChars, "SECRET-PROFILE Python".length);
});

test("the view URI changes with the view's HTML and only then", async () => {
  const { viewUri } = await import("../src/mcp/server.ts");
  assert.equal(viewUri("<p>a</p>"), viewUri("<p>a</p>"));
  assert.notEqual(viewUri("<p>a</p>"), viewUri("<p>b</p>"));
});

test("the walkthrough script is served and the recorded video is gone", async () => {
  const walk = await fetch(base + "/static/walkthrough.js");
  assert.equal(walk.status, 200);
  assert.match(walk.headers.get("content-type") ?? "", /^text\/javascript/);
  await walk.text();
  for (const name of ["demo-en.mp4", "demo-ru.mp4", "demo-en.jpg", "demo-ru.jpg"]) {
    const gone = await fetch(`${base}/static/${name}`);
    assert.equal(gone.status, 404, name);
    await gone.text();
  }
  const page = await fetch(base + "/");
  assert.doesNotMatch(page.headers.get("content-security-policy") ?? "", /media-src/);
  assert.doesNotMatch(await page.text(), /<video|demo-video/);
});

test("link preview: absolute og:image that serves a 1200x627 PNG", async () => {
  const html = await (await fetch(base + "/")).text();
  assert.doesNotMatch(html, /%PUBLIC_URL%/);
  const meta = (p: string) => new RegExp(`<meta property="${p}" content="([^"]+)">`).exec(html)?.[1];
  assert.ok(meta("og:title"));
  assert.ok(meta("og:description"));
  const image = new URL(meta("og:image")!);
  assert.equal(image.pathname, "/static/og.png");
  const res = await fetch(base + image.pathname);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  const png = Buffer.from(await res.arrayBuffer());
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [Number(meta("og:image:width")), Number(meta("og:image:height"))]);
});

test("/api/demo-run: unavailable without a recording, the record once there is one", async () => {
  const none = await (await fetch(base + "/api/demo-run")).json();
  assert.deepEqual(none, { status: "unavailable" });
  const { DemoRun } = await import("../src/agui/demo.ts");
  const { defaultSurface } = await import("../src/a2ui/catalog.ts");
  const s = defaultSurface("main");
  const demo = new DemoRun({ editor: { edit: async () => ({ surface: s, reply: "ok" }) }, model: "m", log: () => {} });
  await demo.refresh();
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  srv.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null, demo }));
  try {
    const got = (await (await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/api/demo-run`)).json()) as { status: string; record: { model: string; usable: boolean } };
    assert.equal(got.status, "ok");
    assert.equal(got.record.model, "m");
    assert.equal(got.record.usable, false, "an unchanged layout is flagged, so the page falls back to its replay");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
