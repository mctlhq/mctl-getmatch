import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fetchListing, ListingChecker, offerId, type Listing } from "../src/feed/listing.ts";
import { FeedStore } from "../src/feed/store.ts";
import { rank } from "../src/match/rank.ts";
import { whatsNew } from "../src/feed/whatsnew.ts";
import { ScriptedSource } from "./helpers.ts";

const NOW = Date.now();
const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const card = (title: string) => `${title} @ Acme Labs\n\nот 6 000 €\n\n📍 Лимассол (Кипр)\n\nСтек: Python, Kafka`;
const POSTS = [
  { id: 3, date: day(1), text: card("Backend lead"), links: [{ text: "Backend lead", url: "https://getmatch.ru/vacancies/101-backend-lead" }] },
  { id: 2, date: day(2), text: card("Data engineer"), links: [{ text: "Data engineer", url: "https://getmatch.ru/vacancies/102-data-engineer" }] },
  { id: 1, date: day(3), text: card("Platform engineer"), links: [{ text: "Platform engineer", url: "https://getmatch.ru/vacancies/103-platform" }] },
];

/** A vacancy page as getmatch.ru serves it: the offer's data is JSON inside a script string. */
const page = (slug: string, data: unknown) =>
  `<!doctype html><script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(["$", "$L1c", null, { vacancySlug: slug, initialVacancy: data }]))}])</script>`;
const reply = (status: number, body: string) => async () => new Response(body, { status, headers: { "content-type": "text/html" } });
const offer = (flag: unknown, extra: object = {}) => ({ published_at: "2026-11-27T14:53:31", is_active: flag, position: "x", ...extra });

test("offerId reads the id of a getmatch.ru vacancy page only", () => {
  assert.equal(offerId("https://getmatch.ru/vacancies/37057-backend-lead"), 37057);
  assert.equal(offerId("https://getmatch.ru/vacancies/37057"), 37057);
  for (const u of [null, undefined, "", "https://evil.example/vacancies/1-x", "https://getmatch.ru/vacancies/abc", "http://getmatch.ru/vacancies/1"]) assert.equal(offerId(u), null, String(u));
});

test("fetchListing: only the offer's own is_active flag is an answer; anything else is a failed read", async () => {
  const read = (status: number, body: string) => fetchListing(101, reply(status, body) as typeof fetch);
  assert.equal(await read(200, page("101-backend-lead", offer(true))), "open");
  assert.equal(await read(200, page("101", offer(false))), "closed");
  for (const status of [401, 404, 410, 500]) await assert.rejects(read(status, page("101", offer(false))), new RegExp(`HTTP ${status}`));
  // A missing offer is a 200 page without the data; so is a changed layout.
  await assert.rejects(read(200, "<html>Vacancy</html>"), /no is_active/);
  await assert.rejects(read(200, page("101", { position: "x" })), /no is_active/);
  await assert.rejects(read(200, page("101", offer("false"))), /no is_active/);
  // Another offer's flag, a nested object's flag, and text quoting the flag do not count.
  await assert.rejects(read(200, page("1011-other", offer(false))), /no is_active/);
  await assert.rejects(read(200, page("101", { company: { is_active: false } })), /no is_active/);
  await assert.rejects(read(200, page("101", { position: 'say ,"is_active":false' })), /no is_active/);
  assert.equal(await read(200, page("101", { position: 'say ,"is_active":false', is_active: true })), "open");
  await assert.rejects(read(200, " ".repeat(3_000_001) + page("101", offer(true))), /too large/);
});

test("fetchListing reads the public vacancy page, never /api/", async () => {
  const asked: string[] = [];
  await fetchListing(101, (async (u: string) => { asked.push(u); return new Response(page("101", offer(true))); }) as unknown as typeof fetch);
  assert.deepEqual(asked, ["https://getmatch.ru/vacancies/101"]);
});

test("a failed read is unknown, never closed, and keeps an earlier answer", async () => {
  const answers: Record<number, Listing | Error> = { 101: new Error("timeout"), 102: "closed" };
  const ask = async (id: number) => {
    const a = answers[id]!;
    if (a instanceof Error) throw a;
    return a;
  };
  const c = new ListingChecker(ask, { retryMs: 1000, closedTtlMs: 5000 });
  assert.equal(await c.sweep([101, 102], 0), true);
  assert.equal(c.get(101), "unknown", "never answered");
  assert.equal(c.get(102), "closed");
  answers[102] = new Error("down");
  assert.equal(await c.sweep([102], 6000), false, "a failure is not a change");
  assert.equal(c.get(102), "closed", "the last answer stays, like a stale feed keeps its data");
  answers[102] = "open";
  assert.equal(await c.sweep([102], 6500), false, "a failed id waits out the retry delay");
  assert.equal(await c.sweep([102], 7000), true);
  assert.equal(c.get(102), "open");
});

test("a sweep asks at most perSweep ids, in the order given, and skips fresh answers", async () => {
  const asked: number[] = [];
  const c = new ListingChecker(async (id) => { asked.push(id); return "open"; }, { perSweep: 2, openTtlMs: 1000 });
  await c.sweep([5, 4, 3, 5], 0);
  assert.deepEqual(asked, [5, 4]);
  await c.sweep([5, 4, 3], 10);
  assert.deepEqual(asked, [5, 4, 3], "fresh answers are not asked again");
  await c.sweep([5, 4, 3], 2000);
  assert.deepEqual(asked, [5, 4, 3, 5, 4]);
});

test("the store marks each role; matching and what's new leave out only the closed one", async () => {
  const listings = new ListingChecker(async (id) => {
    if (id === 102) return "closed";
    if (id === 103) throw new Error("timeout");
    return "open";
  });
  const store = new FeedStore(new ScriptedSource([POSTS]), "@g_jobbot", 1, listings);
  assert.equal(await store.refresh(), true);
  await store.checkListings();
  const snap = store.get();
  const by = Object.fromEntries(snap.vacancies.map((v) => [v.title, v.listing]));
  assert.deepEqual(by, { "Backend lead": "open", "Data engineer": "closed", "Platform engineer": "unknown" });

  const ranked = rank(snap.vacancies, "Python, Kafka, senior", 10).matches.map((m) => m.title).sort();
  assert.deepEqual(ranked, ["Backend lead", "Platform engineer"], "an unknown role is still ranked");
  const fresh = whatsNew(snap, { days: 7 }).roles.map((r) => r.title).sort();
  assert.deepEqual(fresh, ["Backend lead", "Platform engineer"]);
});

test("the renderer hides roles archived on getmatch.ru until asked, and keeps unknown ones", () => {
  const ctx: Record<string, any> = { Date, Math, Number, Object, Array, String, JSON, Intl };
  runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
  const { listRows, delisted } = ctx.GmA2UI._test;
  const now = Date.now();
  const vac = [
    { id: 1, title: "a", listing: "open" },
    { id: 2, title: "b", listing: "closed" },
    { id: 3, title: "c", listing: "unknown" },
    { id: 4, title: "d" },
  ];
  const none = () => null;
  const off = listRows(vac, none, { savedOnly: false, showHidden: false, showArchived: false });
  assert.deepEqual(off.visible.map((v: { id: number }) => v.id), [1, 3, 4]);
  assert.equal(off.delistedCount, 1);
  const on = listRows(vac, none, { savedOnly: false, showHidden: false, showArchived: true });
  assert.deepEqual(on.visible.map((v: { id: number }) => v.id), [1, 2, 3, 4]);
  assert.equal(delisted({ listing: "unknown" }), false);
  // Every archived role is older than the list's month: the toggle still appears, and a
  // click on it also expands the older roles, so the archived ones actually show.
  const { toggleArchived, freshness } = ctx.GmA2UI._test;
  const old = new Date(now - 90 * 86_400_000).toISOString();
  const fresh = new Date(now).toISOString();
  const feed = [
    { id: 1, title: "recent", date: fresh, listing: "open" },
    { id: 2, title: "old archived", date: old, listing: "closed" },
  ];
  const shown = (st: { showArchived: boolean; showOlder: boolean }) =>
    listRows(feed, none, { savedOnly: false, showHidden: false, showArchived: st.showArchived }).visible
      .filter((v: { date: string }) => st.showOlder || freshness(v, now) !== "archive")
      .map((v: { id: number }) => v.id);
  const before = { showArchived: false, showOlder: false };
  assert.equal(listRows(feed, none, { savedOnly: false, showHidden: false, showArchived: false }).delistedCount, 1, "the toggle is offered");
  const after = toggleArchived(before);
  assert.deepEqual(shown(before), [1]);
  assert.deepEqual(shown(after), [1, 2], "the click shows the archived role it counted");
  assert.deepEqual({ ...toggleArchived(after) }, { showArchived: false, showOlder: true }, "hiding leaves older roles as they were");
  assert.equal(ctx.GmA2UI.inMarket({ date: new Date(now).toISOString(), deadline: null, listing: "closed" }, now), false, "archived roles leave the market figures");
  assert.equal(ctx.GmA2UI.inMarket({ date: new Date(now).toISOString(), deadline: null, listing: "unknown" }, now), true);
});

test("no card or match links to the bot chat: it cannot point at one role", () => {
  for (const f of ["../web/renderer.js", "../web/app.js"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(src, /t\.me\/g_jobbot/, f);
  }
});
