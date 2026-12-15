import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { FakeElement, fakeDocument } from "./fake-dom.ts";

const role = (id: number) => ({ id, date: new Date().toISOString(), stack: ["Go"] });
const ANSWER = { matches: [], considered: 3, open: 2, feed: { status: "ok" }, profile: { salaryEur: 5000, skills: ["Go"] } };

/** Runs app.js for a returning visitor with a saved profile. */
async function visit(vacancies: object[], held?: Promise<void>, opts: { status?: string; late?: boolean; answer?: object; down?: boolean } = {}) {
  const byId: Record<string, FakeElement> = {};
  const listeners: Record<string, (ev: { data: string }) => void> = {};
  const data = { feed: { status: opts.status ?? "ok" }, vacancies };
  const asked: string[] = [];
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
    fetch: async (url: string) => { asked.push(url); await held; return { ok: !opts.down, status: opts.down ? 503 : 200, json: async () => (opts.down ? { error: "down" } : opts.answer ?? ANSWER) }; },
  };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
  const personal: Record<string, unknown> = {};
  ctx.GmA2UI.create = () => ({ setPersonal(p: object) { Object.assign(personal, p); }, setView() {}, render() {}, reset() {}, process() {}, state: () => new Map([["s", { data }]]) });
  runInNewContext(readFileSync(new URL("../web/app.js", import.meta.url), "utf8"), ctx);
  const feed = async () => { listeners.a2ui!({ data: "[]" }); await new Promise((r) => setImmediate(r)); };
  if (!opts.late) await feed();
  return { byId, personal, asked, feed };
}

test("the last-visit banner only counts new vacancies and ranks nothing", async () => {
  const { byId, asked } = await visit([role(1), role(2)]);
  assert.match(byId["visit-text"]!.textContent, /^Since your last visit on .+: 2 new vacancies, marked in the list\.$/);
  assert.equal(byId["visit-banner"]!.hidden, false);
  assert.ok(!asked.includes("/api/match"));
});

test("with no new vacancy the banner stays away", async () => {
  const { byId } = await visit([]);
  assert.equal(byId["visit-text"], undefined);
  assert.equal(byId["visit-banner"], undefined);
});

test("Forget me while the match form is ranking brings nothing back", async () => {
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  const { byId, personal } = await visit([role(1)], held);
  byId["match-input"]!.value = "Go developer";
  const done = byId["match-form"]!.listeners.submit!({ preventDefault() {} });
  byId["forget-me"]!.listeners.click!();
  open();
  await done;
  assert.match(byId["match-note"]!.textContent, /^Forgotten/);
  assert.equal(personal.expectEUR, null);
  assert.notEqual(byId["bench"]?.hidden, false);
});

test("a closed role is not counted as new", async () => {
  const { byId } = await visit([{ ...role(1), listing: "closed" }]);
  assert.equal(byId["visit-banner"], undefined);
});

test("a kept stale snapshot gives no new-vacancy count", async () => {
  const { byId } = await visit([role(1)], undefined, { status: "stale" });
  assert.equal(byId["visit-banner"], undefined);
});

test("Forget me before the feed arrives does not bring the old visit back", async () => {
  const { byId, feed } = await visit([role(1)], undefined, { late: true });
  byId["forget-me"]!.listeners.click!();
  await feed();
  assert.notEqual(byId["visit-banner"]?.hidden, false);
});

async function submit(opts: Parameters<typeof visit>[2], vacancies: object[] = [role(1)]) {
  const r = await visit(vacancies, undefined, opts);
  r.byId["match-input"]!.value = "Go developer";
  await r.byId["match-form"]!.listeners.submit!({ preventDefault() {} });
  return r;
}

test("a stale feed gives no salary comparison and no absence claim", async () => {
  const { byId } = await submit({ status: "stale" });
  assert.notEqual(byId["bench"]?.hidden, false);
  assert.doesNotMatch(byId["bench"]?.textContent ?? "", /No vacancy/);
});

test("a 2xx answer without the expected shape, or with nothing considered, is not 'no matches'", async () => {
  for (const answer of [{}, { matches: null }, { matches: [] }, { matches: [], considered: 0, open: 0, feed: { status: "ok" } }]) {
    const { byId } = await submit({ answer });
    assert.match(byId["match-note"]!.textContent, /could not be read/);
    assert.doesNotMatch(byId["match-note"]!.textContent, /No vacancy|Profile read as/);
  }
});

test("an empty answer from a stale feed does not say no vacancy matches", async () => {
  const { byId } = await submit({ answer: { ...ANSWER, feed: { status: "stale" } } });
  assert.match(byId["match-note"]!.textContent, /cannot be confirmed/);
  assert.doesNotMatch(byId["match-note"]!.textContent, /No vacancy posted/);
  assert.doesNotMatch(byId["match-note"]!.textContent, /older snapshot/);
});

test("an ok feed without a vacancy array gives no salary comparison", async () => {
  const { byId } = await submit({}, null as unknown as object[]);
  assert.notEqual(byId["bench"]?.hidden, false);
});

test("a failed ranking removes the previous profile's benchmark", async () => {
  const opts = { down: false };
  const r = await visit([{ ...role(1), salary: { from: 4000, to: 6000, currency: "EUR" } }], undefined, opts);
  r.byId["match-input"]!.value = "Go developer";
  await r.byId["match-form"]!.listeners.submit!({ preventDefault() {} });
  assert.equal(r.byId["bench"]!.hidden, false);
  opts.down = true;
  r.byId["match-input"]!.value = "Rust developer";
  await r.byId["match-form"]!.listeners.submit!({ preventDefault() {} });
  assert.notEqual(r.byId["bench"]!.hidden, false);
  assert.equal(r.personal.expectEUR, null);
});
