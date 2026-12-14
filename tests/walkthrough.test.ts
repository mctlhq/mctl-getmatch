import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { FakeElement, fakeDocument } from "./fake-dom.ts";

function load() {
  const ctx: Record<string, any> = { document: { getElementById: () => null } };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/walkthrough.js", import.meta.url), "utf8"), ctx);
  return ctx.GmWalk._test;
}

const OK = { status: "ok", fetchedAt: "2026-11-30T10:00:00Z" };
const STALE = { status: "stale", fetchedAt: "2026-11-28T10:00:00Z" };
const LIVE = "Live · sample profile, ranked against the feed now";
const STALE_TEXT = "Feed as of 2026-11-28 · a refresh failed";
// [match read, stream read, live, header]; null = not read.
const HEADERS: [typeof OK | null, typeof OK | null, boolean, string][] = [
  [OK, OK, true, LIVE],
  [OK, null, true, LIVE],
  [OK, STALE, false, STALE_TEXT],
  [STALE, OK, false, STALE_TEXT],
  [STALE, STALE, false, STALE_TEXT],
  [STALE, null, false, STALE_TEXT],
  [null, OK, false, "Feed read · the sample match failed"],
  [null, STALE, false, STALE_TEXT + " · the sample match failed"],
  [null, null, false, "Feed status unknown · the latest read failed"],
];

test("the header is live only when every read behind a shown scene is fresh", () => {
  const { headState } = load();
  for (const [ranked, stream, live, text] of HEADERS) {
    const got = headState(ranked && { feed: ranked }, stream);
    assert.deepEqual([got.live, got.text], [live, text], `match ${ranked?.status}, stream ${stream?.status}`);
  }
});

const REPLAY = "Replay · edit by prompt, vacancies from the feed";
/** The header over a drawn page: the edit scene, shown when the stream was read, keeps its label. */
const over = (text: string, stream: unknown) => (stream ? `${text} · ${REPLAY}` : text);

type Walk = { still?: boolean; before?: { status: string; fetchedAt?: string | null }; failed?: { status: string; fetchedAt?: string | null }; record?: object };

/** Runs the whole script, by default with reduced motion, so both scenes are drawn at once. */
async function walk(ranked: typeof OK | null, stream: typeof OK | null, matches: object[] = [], opts: Walk = {}) {
  const box = new FakeElement();
  const label = new FakeElement();
  box.querySelector = (s: string) => (s === ".walk-label" ? label : null);
  const answer = { considered: 3, open: 2, matches, feed: ranked };
  const timers: (() => void)[] = [];
  const ctx: Record<string, any> = {
    document: fakeDocument({ walk: box }),
    matchMedia: () => ({ matches: opts.still !== false }),
    setTimeout: (fn: () => void) => timers.push(fn),
    GmLatestFeed: opts.before,
    GmFailedFeed: opts.failed,
    GmA2UI: { freshness: () => "current" },
    GmFirstData: Promise.resolve({ feed: stream ?? { status: "unavailable" }, vacancies: [] }),
    fetch: async (url: string) => ({
      ok: url === "/api/match" ? ranked !== null : opts.record !== undefined,
      status: 503,
      json: async () => (url === "/api/match" ? answer : { status: "ok", record: opts.record }),
    }),
  };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/walkthrough.js", import.meta.url), "utf8"), ctx);
  await new Promise((r) => setImmediate(r));
  const read = () => ({ label: label.textContent, aria: box.attrs["aria-label"], stale: box.classes.has("stale"), screen: box.textContent });
  /** Plays the animation on until the other scene is the one shown. */
  const nextScene = () => {
    const stage = box.children[0] as FakeElement;
    const shown = () => stage.children.findIndex((s: FakeElement) => s.classes.has("shown"));
    const was = shown();
    for (let i = 0; i < 100 && shown() === was; i++) timers.pop()!();
    assert.notEqual(shown(), was, "the other scene came up");
    return read();
  };
  return { ...read(), read, nextScene, feed: ctx.GmWalk.feed as (f: object) => void };
}

test("the drawn header and its accessible name agree for every pair of reads", async () => {
  const match = [{ title: "Dev", company: "Acme", score: 80 }];
  for (const [ranked, stream, live, text] of HEADERS) {
    for (const matches of [match, []]) {
      const got = await walk(ranked, stream, matches);
      const want = over(text, stream);
      assert.deepEqual([got.label, got.aria, got.stale], [want, want, !live], `match ${ranked?.status}, stream ${stream?.status}`);
    }
  }
});

const MATCH = [{ title: "Dev", company: "Acme", score: 80 }];

test("the edit scene keeps its own label whatever the header has to say", async () => {
  const record = { usable: true, prompt: "P", steps: [{ name: "generate" }], reply: "R", before: [], after: [], at: "2026-12-01T19:30:12.000Z", model: "m" };
  const labels: [object | undefined, string][] = [[undefined, REPLAY], [record, "Real model run · recorded 19:30 UTC · m"]];
  for (const [ranked, stream, live, text] of HEADERS) {
    if (!stream) continue; // no edit scene
    for (const [rec, own] of labels) {
      const edit = await walk(ranked, stream, MATCH, { still: false, record: rec });
      const want = live ? own : `${text} · ${own}`;
      assert.deepEqual([edit.label, edit.aria], [want, want]);
      const match = edit.nextScene();
      assert.deepEqual([match.label, match.aria], [text, text]);
    }
  }
});

test("a feed that fails after load takes the header down, over both scenes", async () => {
  const cases: [object, string][] = [
    [{ status: "stale", fetchedAt: "2026-12-02T10:00:00Z" }, "Feed as of 2026-11-30 · a refresh failed"],
    [{ status: "unavailable", fetchedAt: null }, "Feed as of 2026-11-30 · the feed cannot be read now"],
  ];
  for (const [failed, text] of cases) {
    const page = await walk(OK, OK, MATCH, { still: false });
    page.feed(OK);
    assert.equal(page.read().stale, false);
    page.feed(failed);
    assert.deepEqual([page.read().label, page.read().aria, page.read().stale], [`${text} · ${REPLAY}`, `${text} · ${REPLAY}`, true]);
    assert.equal(page.nextScene().label, text);
    // A later good read does not renew what the scenes were built from.
    page.feed(OK);
    assert.equal(page.read().label, text);
    assert.equal(page.nextScene().label, `${text} · ${REPLAY}`);

    const still = await walk(OK, OK, MATCH);
    still.feed(OK);
    still.feed(failed);
    assert.equal(still.read().label, `${text} · ${REPLAY}`);
  }
});

test("a failure delivered before this script loaded is not lost, and a first load is not a failure", async () => {
  const early = await walk(OK, OK, MATCH, { before: STALE });
  assert.equal(early.label, `${STALE_TEXT} · ${REPLAY}`);
  for (const status of ["loading", "unavailable"]) {
    const page = await walk(OK, null, MATCH, { before: { status } });
    assert.deepEqual([page.label, page.stale], [LIVE, false]);
  }
});

test("a failure the stream moved past before this script loaded still takes the header down", async () => {
  const gone = { status: "unavailable", fetchedAt: null };
  const cases: [{ status: string; fetchedAt: string | null }, { status: string; fetchedAt: string | null }, string][] = [
    [gone, gone, "Feed as of 2026-11-30 · the feed cannot be read now"],
    [OK, STALE, STALE_TEXT],
  ];
  for (const [before, failed, text] of cases) {
    const page = await walk(OK, OK, MATCH, { before, failed });
    assert.deepEqual([page.label, page.stale], [`${text} · ${REPLAY}`, true]);
  }
});

test("a failed match is not an unreadable or an empty feed", async () => {
  for (const stream of [OK, STALE, null]) {
    const { screen } = await walk(null, stream);
    assert.match(screen, /sample profile could not be ranked/);
    assert.doesNotMatch(screen, /could not be read|no open role/);
  }
});

test("an empty ranking says what was read, and how old it is", () => {
  const { emptyText } = load();
  assert.match(emptyText({ considered: 0, open: 0, feed: OK }), /was read; it holds no vacancies/);
  assert.match(emptyText({ considered: 110, open: 0, feed: OK }), /was read, but no role in it is open right now/);
  assert.match(emptyText({ considered: 110, open: 4, feed: OK }), /was read; no open role shares a skill/);
  for (const open of [0, 4]) {
    const text = emptyText({ considered: 110, open, feed: STALE });
    assert.match(text, /^In an older feed snapshot/);
    assert.doesNotMatch(text, /right now|was read/);
  }
  assert.match(emptyText({ considered: 0, open: 0, feed: STALE }), /older feed snapshot there are no vacancies/);
});

test("the edit scene samples open recent roles of both kinds in feed order", () => {
  const { editView, keptText } = load();
  const v = (id: number, relocation: boolean, extra = {}) => ({ id, relocation, ...extra });
  const fresh = (x: any) => (x.old ? "archive" : "current");
  const view = editView([v(1, false), v(2, true), v(3, true, { listing: "closed" }), v(4, true, { old: true }), v(5, false, { listing: "unknown" })], fresh);
  assert.equal(view.rows.map((r: any) => r.id).join(), "1,2,5");
  assert.equal(view.kept, 1);
  assert.equal(view.total, 3);
  // With plenty of both, some of the shown rows stay and some go.
  const many = editView(Array.from({ length: 20 }, (_, i) => v(i, i < 10)), fresh);
  assert.equal(many.rows.length, 5);
  assert.equal(many.rows.filter((r: any) => r.relocation).length, 2);
  assert.match(keptText(view), /^1 of 3 /);
  assert.match(keptText({ rows: [], kept: 0, total: 3 }), /None of 3/);
  assert.match(keptText({ rows: [], kept: 0, total: 0 }), /was read/);
});

test("the edit plan uses a recorded real run only when the scene can draw it", () => {
  const { editPlan, recordedAt } = load();
  const record = { usable: true, prompt: "P", steps: [{ name: "generate", ms: 2400 }], reply: "R", before: [{ id: "a", component: "Row" }], after: [{ id: "a", component: "Row" }], at: "2026-12-01T19:30:12.000Z", model: "m" };
  const real = editPlan(record);
  assert.equal(real.real, true);
  assert.equal(real.reply, "R");
  assert.equal(recordedAt(record.at), "19:30 UTC");
  assert.equal(recordedAt("garbage"), "");
  for (const bad of [null, { ...record, usable: false }, { ...record, steps: null }, { ...record, steps: [] }, { ...record, after: undefined }]) {
    const plan = editPlan(bad);
    assert.equal(plan.real, false, "a script, labelled as a replay");
    assert.match(plan.prompt, /relocation/);
  }
});
