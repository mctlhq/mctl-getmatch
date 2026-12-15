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

const REPLAY = "Replay · edit by prompt, vacancies from the feed";
const EMPTY = "Nothing to show for the sample right now. Try it below.";
const UNREAD = "The sample is not available right now, so an empty list here is not an answer. Try it below.";
const STALE = "The feed is out of date right now, so the sample is not ranked against it. Try it below.";
const MATCH = [{ title: "Dev", company: "Acme", score: 80 }];

type Walk = { matchStatus?: string; still?: boolean; status?: string; matches?: object[] | null; vacancies?: boolean; record?: object };

/** Runs the whole script over a fake page. `matches` null = the match request failed. */
async function walk({ matchStatus, still = true, status = "ok", matches = MATCH, vacancies = true, record }: Walk = {}) {
  const box = new FakeElement();
  const label = new FakeElement();
  box.querySelector = (s: string) => (s === ".walk-label" ? label : null);
  const ctx: Record<string, any> = {
    document: fakeDocument({ walk: box }),
    matchMedia: () => ({ matches: still }),
    setTimeout: () => 0,
    GmA2UI: { freshness: () => "current" },
    GmFirstData: Promise.resolve({ feed: { status: vacancies ? status : "unavailable" }, vacancies: [] }),
    fetch: async (url: string) => ({
      ok: url === "/api/match" ? matches !== null : record !== undefined,
      status: 503,
      json: async () => (url === "/api/match" ? { considered: 3, open: 2, matches, feed: { status: matchStatus ?? status } } : { status: "ok", record }),
    }),
  };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/walkthrough.js", import.meta.url), "utf8"), ctx);
  await new Promise((r) => setImmediate(r));
  return { box, label, screen: box.textContent };
}

test("the walkthrough leaves its header alone and claims no feed state, whatever was read", async () => {
  for (const status of ["ok", "stale"]) {
    for (const matches of [MATCH, [], null]) {
      for (const still of [true, false]) {
        const { box, label, screen } = await walk({ status, matches, still });
        assert.deepEqual([label.textContent, box.attrs["aria-label"], [...box.classes].filter((c) => c !== "done")], ["", undefined, []]);
        assert.doesNotMatch(screen, /\blive\b|feed as of|refresh failed/i);
      }
    }
  }
});

test("the edit scene always says whether it is a replay or a recorded run", async () => {
  const record = { usable: true, prompt: "P", steps: [{ name: "generate" }], reply: "R", before: [], after: [], at: "2026-12-01T19:30:12.000Z", model: "m" };
  for (const still of [true, false]) {
    for (const matches of [MATCH, null]) {
      assert.ok((await walk({ still, matches })).screen.includes(REPLAY));
      assert.ok((await walk({ still, matches, record })).screen.includes("Real model run · recorded 19:30 UTC · m"));
    }
  }
});

test("an empty answer, a failed read and a stale feed each say their own thing", async () => {
  for (const vacancies of [true, false]) {
    const empty = await walk({ matches: [], vacancies });
    assert.ok(empty.screen.includes(EMPTY));
    const failed = await walk({ matches: null, vacancies });
    assert.ok(failed.screen.includes(UNREAD));
    assert.ok(!failed.screen.includes(EMPTY));
    const stale = await walk({ status: "stale", vacancies });
    assert.ok(stale.screen.includes(STALE));
    assert.doesNotMatch(stale.screen, /1 roles|roles in the feed/);
  }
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
  assert.match(keptText({ rows: [], kept: 0, total: 0 }), /No recent roles/);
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

test("a 2xx match answer without the expected shape, or with nothing considered, is unread", () => {
  const { matchShaped } = load();
  const ok = { matches: [], considered: 3, open: 2, feed: { status: "ok" } };
  assert.equal(matchShaped(ok), true);
  for (const bad of [null, {}, { matches: null, considered: 3, open: 2, feed: { status: "ok" } }, { ...ok, feed: undefined }, { ...ok, considered: 0 }, { ...ok, open: "2" }]) {
    assert.equal(matchShaped(bad), false);
  }
});

test("a stale feed builds no edit scene from the retained snapshot", async () => {
  const { screen } = await walk({ status: "stale" });
  assert.ok(!screen.includes(REPLAY));
  assert.doesNotMatch(screen, /open recent roles|No recent roles/);
});

test("a recording missing its prompt, reply, model or time falls back to the labelled replay", () => {
  const { editPlan } = load();
  const rec = { usable: true, prompt: "P", reply: "R", model: "m", at: "2026-12-01T19:30:12.000Z", steps: [{ name: "generate" }], before: [], after: [] };
  assert.equal(editPlan(rec).real, true);
  for (const bad of [{ prompt: undefined }, { reply: undefined }, { model: undefined }, { at: undefined }, { steps: [{}] }]) {
    assert.equal(editPlan({ ...rec, ...bad }).real, false);
  }
});

test("a 2xx match answer with no matches array reads as unavailable, not empty", async () => {
  const { screen } = await walk({ matches: {} as any });
  assert.ok(screen.includes(UNREAD));
  assert.ok(!screen.includes(EMPTY));
});

test("a refresh that failed after the first snapshot leaves no edit scene from that snapshot", async () => {
  const { screen } = await walk({ status: "ok", matchStatus: "stale" });
  assert.ok(!screen.includes(REPLAY));
  assert.ok(screen.includes(STALE));
});
