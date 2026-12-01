import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSurface, type Surface } from "../src/a2ui/catalog.ts";
import { blocks, DemoRun, DEMO_PROMPT } from "../src/agui/demo.ts";
import { EditError, type EditProgress, type SurfaceEditor } from "../src/edit/llm.ts";

/** What the model should do: the list block first, relocation the only filter. */
function listFirst(): Surface {
  const s = defaultSurface("main");
  const root = s.components.find((c) => c.id === "root")!;
  const kids = root.children as string[];
  root.children = ["jobs", ...kids.filter((k) => k !== "jobs")];
  s.ui.filters = { relocation: true };
  return s;
}

function clock(start = Date.parse("2026-12-01T12:00:00Z")) {
  let t = start;
  return { now: () => t, tick: (ms: number) => { t += ms; } };
}
const quiet = () => {};

test("the default layout's blocks: the list is inside 'jobs'", () => {
  const b = blocks(defaultSurface("main"));
  assert.ok(b.length >= 4);
  assert.equal(b.filter((x) => x.hasList).length, 1);
  assert.equal(b.find((x) => x.hasList)!.id, "jobs");
});

test("a real run is recorded with each step's duration and what the model produced", async () => {
  const c = clock();
  const editor: SurfaceEditor = {
    async edit(_cur, prompt, onStep?: EditProgress) {
      assert.equal(prompt, DEMO_PROMPT);
      onStep?.("generate"); c.tick(2400);
      onStep?.("validate"); c.tick(5);
      onStep?.("retry"); c.tick(2100);
      onStep?.("validate"); c.tick(4);
      return { surface: listFirst(), reply: "Moved the list up." };
    },
  };
  const demo = new DemoRun({ editor, model: "m", now: c.now, log: quiet });
  assert.equal(demo.record(), null);
  await demo.refresh();
  const r = demo.record()!;
  assert.deepEqual(r.steps, [{ name: "generate", ms: 2400 }, { name: "validate", ms: 5 }, { name: "retry", ms: 2100 }, { name: "validate", ms: 4 }]);
  assert.equal(r.reply, "Moved the list up.");
  assert.equal(r.after[0]!.id, "jobs");
  assert.equal(r.before[0]!.id, "title");
  assert.deepEqual(r.filters, { relocation: true });
  assert.equal(r.usable, true);
});

test("a result the scene cannot draw is marked, not hidden", async () => {
  const wrong = defaultSurface("main"); // nothing moved, no filter
  const demo = new DemoRun({ editor: { edit: async () => ({ surface: wrong, reply: "ok" }) }, model: "m", log: quiet });
  await demo.refresh();
  assert.equal(demo.record()!.usable, false);
  const extra = listFirst(); extra.ui.filters = { relocation: true, stack: ["Go"] };
  const d2 = new DemoRun({ editor: { edit: async () => ({ surface: extra, reply: "ok" }) }, model: "m", log: quiet });
  await d2.refresh();
  assert.equal(d2.record()!.usable, false);
});

test("a result that wraps, removes or adds a block is not drawn as the model's layout", async () => {
  const wrap = (mutate: (s: Surface) => void) => {
    const s = listFirst();
    mutate(s);
    return new DemoRun({ editor: { edit: async (_c, _p, onStep) => { onStep?.("generate"); return { surface: s, reply: "ok" }; } }, model: "m", log: quiet });
  };
  const rootOf = (s: Surface) => s.components.find((c) => c.id === "root")!;
  const cases: Array<[string, (s: Surface) => void]> = [
    ["wrapped", (s) => { s.components.push({ id: "wrap", component: "Card", child: "jobs" }); rootOf(s).children = (rootOf(s).children as string[]).map((k) => (k === "jobs" ? "wrap" : k)); }],
    ["removed", (s) => { rootOf(s).children = (rootOf(s).children as string[]).filter((k) => k !== "charts"); }],
    ["added", (s) => { s.components.push({ id: "extra", component: "Divider" }); (rootOf(s).children as string[]).push("extra"); }],
  ];
  for (const [name, mutate] of cases) {
    const d = wrap(mutate);
    await d.refresh();
    assert.equal(d.record()!.usable, false, name);
  }
  const ok = wrap(() => {});
  await ok.refresh();
  assert.equal(ok.record()!.usable, true, "a pure reordering is drawn");
  const noSteps = new DemoRun({ editor: { edit: async () => ({ surface: listFirst(), reply: "ok" }) }, model: "m", log: quiet });
  await noSteps.refresh();
  assert.equal(noSteps.record()!.usable, false, "no step reported: nothing to draw");
});

test("runs are single-flight and only when the record is missing or older than the TTL", async () => {
  const c = clock();
  let calls = 0;
  const editor: SurfaceEditor = { edit: async () => { calls++; c.tick(10); return { surface: listFirst(), reply: "ok" }; } };
  const demo = new DemoRun({ editor, model: "m", now: c.now, ttlMs: 1000, log: quiet });
  await Promise.all([demo.refresh(), demo.refresh(), demo.refresh()]);
  assert.equal(calls, 1);
  await demo.refresh();
  assert.equal(calls, 1, "fresh: no call");
  c.tick(1500);
  await demo.refresh();
  assert.equal(calls, 2, "older than the TTL: one more");
});

test("a failed refresh keeps the last good record until it is too old, and waits before retrying", async () => {
  const c = clock();
  let fail = false, calls = 0;
  const editor: SurfaceEditor = { edit: async () => { calls++; if (fail) throw new EditError("down"); return { surface: listFirst(), reply: "ok" }; } };
  const demo = new DemoRun({ editor, model: "m", now: c.now, ttlMs: 1000, keepMs: 5000, retryMs: 300, log: quiet });
  await demo.refresh();
  fail = true;
  c.tick(1500);
  await demo.refresh();
  assert.equal(calls, 2);
  assert.ok(demo.record(), "the last good record is still shown, with its own timestamp");
  c.tick(100);
  await demo.refresh();
  assert.equal(calls, 2, "inside the retry wait: no call");
  c.tick(300);
  await demo.refresh();
  assert.equal(calls, 3);
  c.tick(5000);
  assert.equal(demo.record(), null, "too old to show: unavailable, not a stale claim of liveness");
});

test("with no good record a failure is 'unavailable', never an empty record", async () => {
  const demo = new DemoRun({ editor: { edit: async () => { throw new Error("boom"); } }, model: "m", log: quiet });
  await demo.refresh();
  assert.equal(demo.record(), null);
});
