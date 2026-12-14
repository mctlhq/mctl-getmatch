import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { FakeElement, fakeDocument } from "./fake-dom.ts";

const EARLIER = "2026-11-28T10:00:00Z";
const NOW = "2026-11-30T10:00:00Z";
const role = (id: number, extra = {}) => ({ id, date: new Date().toISOString(), stack: ["Go"], ...extra });

type Visit = { status?: string; vacancies: object[]; match?: { matches: object[]; feed: object } | null };

/** Runs app.js for a returning visitor with a saved profile and returns the banner text. */
async function banner({ status = "ok", vacancies, match = null }: Visit): Promise<string> {
  const byId: Record<string, FakeElement> = {};
  const listeners: Record<string, (ev: { data: string }) => void> = {};
  const data = { feed: { status, fetchedAt: NOW }, vacancies };
  const saved: Record<string, string> = { "gm-profile": '"Go developer"', "gm-last-visit": String(Date.now() - 3 * 86_400_000) };
  const storage = (m: Record<string, string>) => ({ getItem: (k: string) => m[k] ?? null, setItem: (k: string, v: string) => { m[k] = v; }, removeItem: (k: string) => { delete m[k]; } });
  const ctx: Record<string, any> = {
    document: fakeDocument(byId),
    location: { pathname: "/", search: "", hash: "", origin: "http://x" },
    history: { replaceState: () => {} },
    localStorage: storage(saved),
    sessionStorage: storage({}),
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    URLSearchParams,
    setTimeout: () => 0,
    GmRunLog: { mount: () => ({}) },
    EventSource: class { addEventListener(name: string, fn: (ev: { data: string }) => void) { listeners[name] = fn; } close() {} },
    fetch: async () => ({ ok: match !== null, status: match ? 200 : 503, json: async () => match ?? {} }),
  };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
  ctx.GmA2UI.create = () => ({ setPersonal() {}, setView() {}, render() {}, reset() {}, process() {}, state: () => new Map([["s", { data }]]) });
  runInNewContext(readFileSync(new URL("../web/app.js", import.meta.url), "utf8"), ctx);
  listeners.a2ui({ data: "[]" });
  await new Promise((r) => setImmediate(r));
  return byId["visit-text"]?.textContent ?? "";
}

const ranking = (matches: object[], fetchedAt = NOW) => ({ matches, feed: { status: "ok", fetchedAt } });
const DOES_NOT_FIT = /None of them fits your saved profile at 70\+\./;

test("a ranking of the same or a later snapshot may say that a new role does not fit", async () => {
  for (const at of [NOW, "2026-12-01T10:00:00Z"]) {
    assert.match(await banner({ vacancies: [role(1)], match: ranking([{ id: 1, score: 40 }], at) }), DOES_NOT_FIT);
  }
  assert.match(await banner({ vacancies: [role(1)], match: ranking([{ id: 1, score: 90, title: "Dev" }]) }), /1 of them fit your saved profile \(score 70\+\): Dev\./);
});

test("a role the ranking never saw is not ranked, not a misfit", async () => {
  const text = await banner({ vacancies: [role(1)], match: ranking([], EARLIER) });
  assert.match(text, /is not known/);
  assert.doesNotMatch(text, DOES_NOT_FIT);
});

test("a role cut off by the ranking limit or without a stack is not called a misfit", async () => {
  const full = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, score: 75 }));
  assert.match(await banner({ vacancies: [role(1)], match: ranking(full) }), /None of them is among the top 10 matches/);
  assert.match(await banner({ vacancies: [role(1, { stack: [] })], match: ranking([]) }), /None states a stack, so they were not ranked/);
  const mixed = await banner({ vacancies: [role(1), role(2, { stack: [] })], match: ranking([]) });
  assert.match(mixed, /None of the ranked ones fits.*1 state no stack and were not ranked/);
});

test("a failed match leaves the count alone", async () => {
  const text = await banner({ vacancies: [role(1)] });
  assert.match(text, /1 new vacancy, marked in the list\.$/);
});

test("a stale stream never says that nothing is new", async () => {
  assert.match(await banner({ vacancies: [] }), /^Nothing new since/);
  const none = await banner({ status: "stale", vacancies: [] });
  assert.match(none, /not known whether anything is new/);
  assert.doesNotMatch(none, /Nothing new/);
  assert.match(await banner({ status: "stale", vacancies: [role(1)] }), /there may be more/);
});

test("an unread feed shows no banner", async () => {
  for (const status of ["loading", "unavailable"]) assert.equal(await banner({ status, vacancies: [] }), "");
});
