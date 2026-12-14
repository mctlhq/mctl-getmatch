import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore, type FeedSnapshot } from "../src/feed/store.ts";
import { feedData } from "../src/feed/data.ts";
import { COVERAGE } from "../src/mcp/coverage.ts";
import { WHATS_NEW_URI, resolveSince, resourceIds, whatsNew, whatsNewText } from "../src/feed/whatsnew.ts";
import { watchNewRoles } from "../src/mcp/server.ts";
import { createApp } from "../src/server.ts";
import type { RawPost } from "../src/feed/parse.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const DAY = 86_400_000;

async function snapOf(posts: RawPost[]): Promise<FeedSnapshot> {
  const feed = new FeedStore(new ScriptedSource([posts]), "@g_jobbot", 1);
  await feed.refresh();
  return feed.get();
}

/** A vacancy post in the fixture's own shape, with a fresh id, date and title. */
function post(id: number, date: number, title: string, company = "Fresh Co"): RawPost {
  const tpl = fixturePosts()[0]!;
  const text = tpl.text.replace(/^(<telegram-content>)[^\n]*/, `$1${title} @ ${company}`);
  return { ...tpl, id, date: new Date(date).toISOString(), text };
}

test("whats_new: only roles posted after since, newest first, with reposts flagged", async () => {
  const snap = await snapOf(fixturePosts());
  const r = whatsNew(snap, { days: 7 }, NOW);
  assert.equal(r.state, "ok");
  assert.ok(r.newCount > 0);
  for (const v of r.roles) assert.ok(Date.parse(v.date) > NOW - 7 * DAY, `${v.title} is older than 7 days`);
  const dates = r.roles.map((v) => v.date);
  assert.deepEqual(dates, [...dates].sort().reverse());
  // A narrower window is a subset.
  const day = whatsNew(snap, { days: 1 }, NOW);
  assert.ok(day.newCount <= r.newCount);
  for (const v of r.roles) assert.equal(v.repost, Date.parse(snap.vacancies.find((x) => x.id === v.id)!.firstPosted) <= NOW - 7 * DAY);
});

test("whats_new: a role past its stated deadline is not new; a repost of an older role is flagged", async () => {
  const snap = await snapOf(fixturePosts());
  const [closed, reposted, open] = snap.vacancies.filter((v) => Date.parse(v.date) > NOW - 7 * DAY);
  assert.ok(closed && reposted && open);
  const edited: FeedSnapshot = {
    ...snap,
    vacancies: snap.vacancies.map((v) =>
      v.id === closed.id ? { ...v, deadline: new Date(NOW - DAY).toISOString() }
      : v.id === reposted.id ? { ...v, firstPosted: new Date(NOW - 30 * DAY).toISOString(), reposts: 1 }
      : v.id === open.id ? { ...v, deadline: new Date(NOW + DAY).toISOString() }
      : v),
  };
  const r = whatsNew(edited, { days: 7, limit: 50 }, NOW);
  assert.ok(!r.roles.some((x) => x.id === closed.id), "past deadline is left out");
  assert.equal(r.newCount, whatsNew(snap, { days: 7 }, NOW).newCount - 1);
  assert.ok(r.roles.some((x) => x.id === open.id), "a future deadline is still open");
  assert.equal(r.roles.find((x) => x.id === reposted.id)?.repost, true);
  assert.equal(r.roles.find((x) => x.id === open.id)?.repost, false);
});

test("whats_new: an unreadable feed is 'unknown', never 'nothing new'", async () => {
  const feed = new FeedStore(new ScriptedSource([new Error("upstream down")]), "@g_jobbot", 1);
  await feed.refresh();
  const r = whatsNew(feed.get(), { days: 7 }, NOW);
  assert.equal(r.state, "unknown");
  const text = whatsNewText(r, "https://example.test");
  assert.match(text, /could not be read/);
  assert.doesNotMatch(text, /No new roles/);
  // And a readable feed with nothing in the window says "no new roles", not "could not read".
  const quiet = whatsNew(await snapOf(fixturePosts()), { since: new Date(NOW - 1000).toISOString() }, NOW);
  assert.equal(quiet.state, "ok");
  assert.equal(quiet.newCount, 0);
  assert.match(whatsNewText(quiet, "https://example.test"), /No new roles/);
});

test("whats_new: a profile keeps only roles at min_score, best first", async () => {
  const snap = await snapOf(fixturePosts());
  const all = whatsNew(snap, { days: 90, profile: "Senior Go, Kubernetes, Kafka, PostgreSQL" }, NOW);
  assert.ok(all.roles.length > 0);
  for (const v of all.roles) assert.ok((v.score ?? 0) > 0, "with min_score 0, a role sharing no skill is left out");
  const scores = all.roles.map((v) => v.score!);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  const strict = whatsNew(snap, { days: 90, profile: "Senior Go, Kubernetes, Kafka, PostgreSQL", minScore: 80 }, NOW);
  for (const v of strict.roles) assert.ok(v.score! >= 80);
  assert.equal(strict.matching, all.roles.filter((v) => v.score! >= 80).length);
  assert.equal(strict.newCount, all.newCount, "newCount counts new roles before the profile filter");
});

test("whats_new: a new role with no stack is said to be unscored, not left to look like a misfit", async () => {
  const snap = await snapOf(fixturePosts());
  const bare: FeedSnapshot = { ...snap, vacancies: snap.vacancies.map((v) => ({ ...v, stack: [] })) };
  const r = whatsNew(bare, { days: 90, profile: "Senior Go, Kafka" }, NOW);
  assert.ok(r.newCount > 0);
  assert.equal(r.unranked, r.newCount);
  assert.match(whatsNewText(r, "https://example.test"), new RegExp(`${r.newCount} of the new role\\(s\\) state no stack and were not scored`));
  const ranked = whatsNew(snap, { days: 90, profile: "Senior Go, Kafka" }, NOW);
  assert.doesNotMatch(whatsNewText({ ...ranked, unranked: 0 }, "https://example.test"), /were not scored/);
});

test("since: bounded to 90 days, refuses the future and garbage", () => {
  assert.equal(resolveSince({ since: "2020-01-01" }, NOW), NOW - 90 * DAY);
  assert.equal(resolveSince({ days: 3 }, NOW), NOW - 3 * DAY);
  assert.equal(resolveSince({ days: 365 }, NOW), NOW - 90 * DAY);
  assert.throws(() => resolveSince({ since: "2027-01-01" }, NOW), /future/);
  assert.throws(() => resolveSince({ since: "next tuesday" }, NOW), /not a date/);
});

test("subscribers are told only when a new role appears", async () => {
  const base = fixturePosts();
  const newer = [...base, post(9001, Date.now() - 60_000, "Staff Rust engineer")];
  const feed = new FeedStore(new ScriptedSource([base, base, new Error("down"), newer, newer]), "@g_jobbot", 1);
  await feed.refresh();
  const sent: string[] = [];
  watchNewRoles(feed, (uri) => sent.push(uri));
  await feed.refresh(); // same posts again
  assert.deepEqual(sent, [], "a refresh that adds nothing is silent");
  await feed.refresh(); // upstream fails
  assert.deepEqual(sent, [], "an unreadable feed is silent");
  await feed.refresh(); // a new role
  assert.deepEqual(sent, [WHATS_NEW_URI]);
  await feed.refresh(); // still the same set
  assert.deepEqual(sent, [WHATS_NEW_URI]);
});

test("a role that was archived and comes back unknown does not look new", () => {
  const now = Date.now();
  const v = { id: 7, date: new Date(now - 3_600_000).toISOString(), deadline: null };
  const at = (listing: string) => ({ status: "ok", vacancies: [{ ...v, listing }] }) as unknown as FeedSnapshot;
  assert.deepEqual([...resourceIds(at("closed"), now)!], [7], "an archived role is still counted as known");
  assert.deepEqual([...resourceIds(at("unknown"), now)!], [7]);
});

test("a role leaving a window of more than 50 does not make the 51st look new", async () => {
  const now = Date.now();
  const many = Array.from({ length: 60 }, (_, i) => post(20_000 + i, now - (i + 1) * 3_600_000, `Role ${i} engineer`, `Co ${i}`));
  const before = await snapOf(many);
  assert.ok(before.vacancies.length > 50);
  const newest = before.vacancies.reduce((a, b) => (a.date > b.date ? a : b));
  const after: FeedSnapshot = {
    ...before,
    vacancies: before.vacancies.map((v) => (v.id === newest.id ? { ...v, deadline: new Date(now - 1000).toISOString() } : v)),
  };
  const a = resourceIds(before, now)!, b = resourceIds(after, now)!;
  assert.equal(a.size, 60);
  assert.deepEqual([...b].filter((id) => !a.has(id)), [], "no id appears that was not there before");
});

test("MCP: jobfeed_whats_new over HTTP, and a listen subscription hears a new role", async () => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-00";
  const base = fixturePosts();
  const newer = [...base, post(9002, Date.now() - 60_000, "Principal Go engineer")];
  const feed = new FeedStore(new ScriptedSource([base, newer]), "@g_jobbot", 1);
  await feed.refresh();
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.PUBLIC_URL = url;
  server.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "jobfeed_whats_new"));
    const res = await client.callTool({ name: "jobfeed_whats_new", arguments: { days: 90, profile: "Go, Kubernetes", min_score: 1 } });
    assert.ok(!res.isError);
    const sc = res.structuredContent as { state: string; roles: Array<{ score: number }> };
    assert.equal(sc.state, "ok");
    assert.equal((res.structuredContent as { coverage?: string }).coverage, COVERAGE);
    assert.ok((res.content as Array<{ text: string }>)[0]!.text.includes(COVERAGE));
    for (const v of sc.roles) assert.ok(v.score >= 1);
    const bad = await client.callTool({ name: "jobfeed_whats_new", arguments: { since: "2999-01-01" } });
    assert.equal(bad.isError, true);

    const read = await client.readResource({ uri: WHATS_NEW_URI });
    assert.equal(read.contents[0]?.mimeType, "application/json");
    assert.equal((JSON.parse((read.contents[0] as { text: string }).text) as { coverage?: string }).coverage, COVERAGE);

    const heard = new Promise<string>((resolve) => {
      client.setNotificationHandler("notifications/resources/updated", (n) => resolve(n.params.uri));
    });
    const sub = await client.listen({ resourceSubscriptions: [WHATS_NEW_URI] });
    await feed.refresh();
    const uri = await Promise.race([heard, new Promise<string>((_, rej) => setTimeout(() => rej(new Error("no notification")), 3000))]);
    assert.equal(uri, WHATS_NEW_URI);
    await sub.close();
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("the posted prose is not kept at all, only the facts", async () => {
  const long = "word ".repeat(200);
  const tpl = fixturePosts()[0]!;
  const p = { ...tpl, id: 31_000, text: tpl.text.replace(/(Что делать: )[^\n]*/, `$1${long}`) };
  const snap = await snapOf([p]);
  assert.ok(p.text.includes("word word") && snap.vacancies.length === 1, "the post carries the text and parses");
  assert.ok(!JSON.stringify(snap).includes("word word"), "not even in the server's snapshot");
  const out = JSON.stringify(feedData(snap));
  assert.ok(!out.includes("word word"));
  for (const v of feedData(snap).vacancies) assert.ok(v.tasks === "" && v.about === "");
});

test("an old host name is redirected to PUBLIC_URL with 308; healthz is not", async () => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-00";
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  process.env.PUBLIC_URL = "https://new.example.test";
  process.env.REDIRECT_HOSTS = "old.example.test";
  const server = createServer(createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  delete process.env.REDIRECT_HOSTS;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const { request } = await import("node:http");
  const get = (host: string, path: string, method = "GET") =>
    new Promise<{ status: number; location?: string }>((resolve, reject) => {
      const rq = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (r) => { r.resume(); resolve({ status: r.statusCode!, location: r.headers.location }); });
      rq.on("error", reject); rq.end();
    });
  process.env.REDIRECT_HOSTS = "old.example.test, NEW.example.test";
  assert.throws(() => loadConfig(), /must not contain the PUBLIC_URL host/);
  delete process.env.REDIRECT_HOSTS;
  try {
    assert.deepEqual(await get("old.example.test", "/mcp?x=1", "POST"), { status: 308, location: "https://new.example.test/mcp?x=1" });
    assert.equal((await get("OLD.example.test:443", "/")).status, 308);
    assert.equal((await get("old.example.test", "/healthz")).status, 200);
    assert.notEqual((await get("new.example.test", "/")).status, 308);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
