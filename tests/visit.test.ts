import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { FakeElement, fakeDocument } from "./fake-dom.ts";

const EARLIER = "2026-11-28T10:00:00Z";
const NOW = "2026-11-30T10:00:00Z";
const role = (id: number, extra = {}) => ({ id, date: new Date().toISOString(), stack: ["Go"], ...extra });

type Visit = { status?: string; vacancies: object[]; match?: { matches: object[]; openIds: number[]; feed: object; profile?: object } | null; held?: Promise<void> };

/** Runs app.js for a returning visitor with a saved profile and returns the banner text. */
async function visit({ status = "ok", vacancies, match = null, held }: Visit) {
  const byId: Record<string, FakeElement> = {};
  const listeners: Record<string, (ev: { data: string }) => void> = {};
  const data = { feed: { status, fetchedAt: NOW }, vacancies };
  const told: object[] = [];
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
    GmWalk: { feed: (f: object) => told.push(f) },
    EventSource: class { addEventListener(name: string, fn: (ev: { data: string }) => void) { listeners[name] = fn; } close() {} },
    fetch: async () => { await held; return { ok: match !== null, status: match ? 200 : 503, json: async () => match ?? {} }; },
  };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
  const personal: Record<string, unknown> = {};
  ctx.GmA2UI.create = () => ({ setPersonal(p: object) { Object.assign(personal, p); }, setView() {}, render() {}, reset() {}, process() {}, state: () => new Map([["s", { data }]]) });
  runInNewContext(readFileSync(new URL("../web/app.js", import.meta.url), "utf8"), ctx);
  /** One more stream event: the feed as it is now. */
  const deliver = async (next: { status?: string; vacancies?: object[] } = {}) => {
    if (next.status) data.feed = { status: next.status, fetchedAt: NOW };
    if (next.vacancies) data.vacancies = next.vacancies;
    listeners.a2ui({ data: "[]" });
    await new Promise((r) => setImmediate(r));
  };
  await deliver();
  const forget = () => byId["forget-me"]!.listeners.click!();
  const submit = () => byId["match-form"]!.listeners.submit!({ preventDefault() {} });
  return { deliver, told, ctx, byId, personal, forget, submit, text: () => byId["visit-text"]?.textContent ?? "", hidden: () => byId["visit-banner"]?.hidden };
}
const banner = async (v: Visit) => (await visit(v)).text();

const ranking = (matches: object[], openIds: number[] = [1], fetchedAt = NOW) => ({ matches, openIds, feed: { status: "ok", fetchedAt } });
const DOES_NOT_FIT = /None of them fits your saved profile at 70\+\./;

test("a ranking that covered a new role may say that it does not fit", async () => {
  assert.match(await banner({ vacancies: [role(1)], match: ranking([{ id: 1, score: 40 }]) }), DOES_NOT_FIT);
  assert.match(await banner({ vacancies: [role(1)], match: ranking([{ id: 1, score: 90, title: "Dev" }]) }), /1 of them fit your saved profile \(score 70\+\): Dev\./);
});

test("a role the ranking never saw is not ranked, not a misfit", async () => {
  // An older snapshot without the role, and the same snapshot after the listing sweep closed it.
  for (const at of [EARLIER, NOW]) {
    const text = await banner({ vacancies: [role(1)], match: ranking([], [], at) });
    assert.match(text, /is not known/);
    assert.doesNotMatch(text, DOES_NOT_FIT);
  }
  const some = await banner({ vacancies: [role(1), role(2)], match: ranking([], [1]) });
  assert.match(some, /None of the ranked ones fits your saved profile at 70\+; 1 were not ranked\./);
});

test("a delisted role is not counted as new, and is never called a misfit", async () => {
  const closed = role(2, { listing: "closed" });
  const one = await banner({ vacancies: [role(1), closed], match: ranking([], [1]) });
  assert.match(one, /: 1 new vacancy, marked in the list\. None of them fits/);
  const only = await banner({ vacancies: [closed], match: ranking([], []) });
  assert.match(only, /is still current: it is closed/);
  assert.doesNotMatch(only, /new vacanc|Nothing new|fits your saved profile/);
  assert.match(await banner({ vacancies: [role(1, { listing: "unknown" })] }), /1 new vacancy/);
});

test("the banner follows the stream after it is shown", async () => {
  const page = await visit({ vacancies: [] });
  assert.match(page.text(), /^Nothing new since/);
  await page.deliver({ status: "stale" });
  assert.match(page.text(), /not known whether anything is new/);
  await page.deliver({ status: "unavailable" });
  assert.equal(page.hidden(), true);
  await page.deliver({ status: "ok", vacancies: [role(1)] });
  assert.equal(page.hidden(), false);
  assert.match(page.text(), /1 new vacancy, marked in the list\.$/);

  const fit = await visit({ vacancies: [role(1)], match: ranking([{ id: 1, score: 40 }]) });
  await fit.deliver({ vacancies: [role(1), role(2)] });
  assert.match(fit.text(), /2 new vacancies.*1 were not ranked/);
  await fit.deliver({ vacancies: [role(1, { listing: "closed" })] });
  assert.match(fit.text(), /is still current/);
});

test("every feed state the stream delivers reaches the walkthrough", async () => {
  const page = await visit({ vacancies: [] });
  await page.deliver({ status: "stale" });
  assert.equal(JSON.stringify(page.told), JSON.stringify([{ status: "ok", fetchedAt: NOW }, { status: "stale", fetchedAt: NOW }]));
});

test("a role cut off by the ranking limit or without a stack is not called a misfit", async () => {
  const full = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, score: 75 }));
  assert.match(await banner({ vacancies: [role(1)], match: ranking(full) }), /None of them is among the top 10 matches/);
  assert.match(await banner({ vacancies: [role(1, { stack: [] })], match: ranking([]) }), /None states a stack, so they were not ranked/);
  const mixed = await banner({ vacancies: [role(1), role(2, { stack: [] })], match: ranking([], [1, 2]) });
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

const settle = () => new Promise((r) => setImmediate(r));
const PROFILE_ANSWER = { ...ranking([]), profile: { salaryEur: 5000, skills: ["Go"] } };
function gate() {
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  return { held, open };
}

test("Forget me while the banner's ranking is in flight brings nothing back", async () => {
  for (const match of [PROFILE_ANSWER, null]) {
    const { held, open } = gate();
    const page = await visit({ vacancies: [role(1)], match, held });
    page.forget();
    open();
    await settle();
    await page.deliver();
    assert.equal(page.text(), "");
    assert.equal(page.hidden(), true);
    assert.equal(page.personal.expectEUR, null);
    assert.notEqual(page.byId["bench"]?.hidden, false);
  }
});

test("Forget me before the feed is in leaves no banner for the forgotten visit", async () => {
  const page = await visit({ status: "loading", vacancies: [] });
  page.forget();
  await page.deliver({ status: "ok", vacancies: [role(1)] });
  assert.equal(page.text(), "");
});

test("Forget me while the match form is ranking brings nothing back", async () => {
  const { held, open } = gate();
  const page = await visit({ status: "loading", vacancies: [], match: PROFILE_ANSWER, held });
  page.byId["match-input"]!.value = "Go developer";
  const done = page.submit();
  page.forget();
  open();
  await done;
  await page.deliver({ status: "ok", vacancies: [role(1)] });
  assert.match(page.byId["match-note"]!.textContent, /^Forgotten/);
  assert.equal(page.personal.expectEUR, null);
  assert.notEqual(page.byId["bench"]?.hidden, false);
});

test("a feed failure is kept for a script that loads later, and a first load is not one", async () => {
  const page = await visit({ status: "unavailable", vacancies: [] });
  assert.equal(page.ctx.GmFailedFeed, undefined);
  await page.deliver({ status: "ok" });
  await page.deliver({ status: "unavailable" });
  await page.deliver({ status: "ok" });
  assert.equal(page.ctx.GmFailedFeed?.status, "unavailable");
});
