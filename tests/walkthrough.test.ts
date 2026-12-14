import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function load() {
  const ctx: Record<string, any> = { document: { getElementById: () => null } };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/walkthrough.js", import.meta.url), "utf8"), ctx);
  return ctx.GmWalk._test;
}

test("the walkthrough calls a kept snapshot stale, never live", () => {
  const { headState } = load();
  assert.equal(headState({ feed: { status: "ok" } }).live, true);
  const s = headState({ feed: { status: "stale", fetchedAt: "2026-11-28T10:00:00Z" } });
  assert.equal(s.live, false);
  assert.match(s.text, /as of 2026-11-28/);
  // A failed match request is not a feed that was read.
  for (const unread of [null, {}]) assert.equal(headState(unread).live, false);
});

test("an empty answer says whether the feed was read", () => {
  const { emptyText } = load();
  assert.match(emptyText(null), /could not be read/);
  assert.match(emptyText({ considered: 110, open: 0, matches: [] }), /was read, but no role in it is open/);
  assert.match(emptyText({ considered: 110, open: 4, matches: [] }), /no open role shares a skill/);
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
