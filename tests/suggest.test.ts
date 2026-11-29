import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { matchesFilters, suggestions, suggestionsText } from "../src/feed/suggest.ts";
import { feedData } from "../src/feed/data.ts";
import { normalizeCountries, normalizePlaces } from "../src/feed/places.ts";
import type { Vacancy } from "../src/feed/parse.ts";
import type { FeedSnapshot } from "../src/feed/store.ts";
import { runCommand } from "../src/edit/commands.ts";
import { defaultSurface } from "../src/a2ui/catalog.ts";

const ctx: Record<string, any> = { Date, Math, Number, Object, Array, String, JSON, Intl };
runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
const { applyFilters, inMarket, savedFilterText, savedCount, i18n } = ctx.GmA2UI._test;

const NOW = Date.parse("2026-11-29T12:00:00Z");
let id = 0;
function vac(daysAgo: number, location: string, stack: string[], salary: [number, number, "EUR" | "RUB"] | null, relocation: boolean, deadline: string | null = null): Vacancy {
  const date = new Date(NOW - daysAgo * 86_400_000).toISOString();
  return {
    id: ++id, date, title: `Role ${id}`, company: "Acme", salaryMin: salary?.[0] ?? null, salaryMax: salary?.[1] ?? null, currency: salary?.[2] ?? null,
    location, places: normalizePlaces(location), countries: normalizeCountries(location), format: "unknown", relocation, stack, english: null,
    tasks: "", about: "", reposts: 0, firstPosted: date, deadline, campaign: false, url: null,
  };
}
const snap = (vacancies: Vacancy[], status: FeedSnapshot["status"] = "ok"): FeedSnapshot =>
  ({ status, source: "@g_jobbot", fetchedAt: new Date(NOW).toISOString(), lastAttemptAt: null, vacancies, otherPosts: { survey: 0, promo: 0, other: 0 } });

const feed = snap([
  vac(2, "Лимассол (Кипр)", ["Python", "Docker"], [5000, 7000, "EUR"], true),
  vac(20, "Кипр", ["Python"], [4000, 5000, "EUR"], true),
  vac(40, "Limassol (Cyprus)", ["Python", "Go"], [6000, 8000, "EUR"], true),
  vac(60, "Белград (Сербия)", ["Go"], [300000, 400000, "RUB"], false),
  vac(80, "Москва", ["Python"], [200000, 250000, "RUB"], false),
  vac(90, "Никосия", ["Java"], null, true),
  // Ranges whose midpoint and lower bound fall on different sides of the median: pins the salary rule.
  vac(100, "Москва", ["Rust"], [3000, 4600, "EUR"], false),
  vac(110, "Москва", ["Rust"], [3900, 4200, "EUR"], false),
  vac(3, "Кипр", ["Python"], [9000, 9000, "EUR"], true, "2026-11-20T23:59:59Z"), // past deadline: not in the market
  vac(400, "Кипр", ["Python"], [9000, 9000, "EUR"], true), // older than 12 months
]);

test("suggestions come from the data: top country, top stack, median salary, relocation, new this week", () => {
  const s = suggestions(feed, NOW);
  assert.deepEqual(s.map((x) => x.id), ["new", "country", "stack", "salary"], "at most four, in this order");
  assert.equal(s[0]!.count, 1);
  assert.equal(s[0]!.command, null, "a question for the model, not a filter");
  assert.deepEqual([s[1]!.command, s[1]!.count], ["/filter location:Кипр", 4]);
  assert.deepEqual([s[2]!.command, s[2]!.count], ["/filter stack:Python", 4]);
  assert.deepEqual([s[3]!.command, s[3]!.count], ["/filter min:4000", 4]);
});

test("each suggestion's count is what the dashboard shows after its command", () => {
  const data = feedData(feed);
  const market = (data.vacancies as Vacancy[]).filter((v) => inMarket(v, NOW));
  for (const x of suggestions(feed, NOW)) {
    if (!x.command) continue;
    const r = runCommand(x.command, defaultSurface("main"), { isAdmin: false });
    assert.equal(r.kind, "surface", x.command);
    const filters = (r as { surface: { ui: { filters: object } } }).surface.ui.filters;
    assert.equal(applyFilters(market, filters, data.fx, data.placeAliases).length, x.count, x.command);
  }
});

test("with saved filters: counts are within them, set keys are not offered again, clear comes first", () => {
  const data = feedData(feed);
  const market = (data.vacancies as Vacancy[]).filter((v) => inMarket(v, NOW));
  for (const saved of [{ relocation: true }, { stack: ["Python"] }, { query: "nothing matches this" }, { location: "Кипр", minSalaryEUR: 4000 }]) {
    const s = suggestions(feed, NOW, saved as never);
    assert.equal(s[0]!.id, "clear", JSON.stringify(saved));
    assert.equal(s[0]!.count, market.length);
    const surface = defaultSurface("main");
    surface.ui.filters = { ...saved } as never;
    for (const x of s) {
      if (!x.command) continue;
      const r = runCommand(x.command, surface, { isAdmin: false }) as { kind: string; surface: { ui: { filters: Record<string, unknown> } } };
      assert.equal(r.kind, "surface");
      const after = r.surface.ui.filters;
      if (x.id !== "clear") for (const k of Object.keys(saved)) assert.deepEqual(after[k], (saved as Record<string, unknown>)[k], `${x.command} keeps ${k}`);
      assert.equal(applyFilters(market, after, data.fx, data.placeAliases).length, x.count, `${JSON.stringify(saved)} + ${x.command}`);
    }
  }
  const ids = (saved: object) => suggestions(feed, NOW, saved as never).map((x) => x.id);
  assert.ok(!ids({ stack: ["Python"] }).includes("stack"));
  assert.ok(!ids({ location: "Кипр" }).includes("country"));
  assert.ok(!ids({ minSalaryEUR: 1000 }).includes("salary"));
  assert.deepEqual(ids({ query: "nothing matches this" }), ["clear", "new"], "nothing to narrow: only clear and the question");
});

test("saved-filter count is unknown, not zero, while the feed is not read", () => {
  const data = feedData(feed);
  const market = (data.vacancies as Vacancy[]).filter((v) => inMarket(v, NOW));
  assert.equal(savedCount(false, [], { stack: ["Go"] }, data.fx, data.placeAliases), null);
  assert.equal(savedCount(true, market, { stack: ["Go"] }, data.fx, data.placeAliases), 2);
  assert.equal(savedCount(true, [], { stack: ["Go"] }, data.fx, data.placeAliases), 0);
});

test("no suggestions when the feed could not be read; few roles, no suggestion", () => {
  assert.deepEqual(suggestions(snap(feed.vacancies, "unavailable"), NOW), [], "even with roles in hand, an unreadable feed suggests nothing");
  assert.deepEqual(suggestions(snap([], "loading"), NOW), []);
  assert.deepEqual(suggestions(snap([vac(30, "Кипр", ["Rust"], null, false)]), NOW), [], "one role is not worth a filter");
  assert.equal(suggestionsText([]), "");
  assert.match(suggestionsText(suggestions(feed, NOW)), /jobfeed_edit_dashboard command "\/filter location:Кипр"/);
});

test("a quoted filter value is stored without its quotes", () => {
  for (const cmd of ['/filter q:"AI Infrastructure"', "/filter q:«AI Infrastructure»", "/filter q:“AI Infrastructure”", "/filter q:AI Infrastructure"]) {
    const r = runCommand(cmd, defaultSurface("main"), { isAdmin: false }) as { surface: { ui: { filters: { query?: string } } } };
    assert.equal(r.surface.ui.filters.query, "AI Infrastructure", cmd);
  }
  const r = runCommand('/filter q:"AI" location:"Кипр"', defaultSurface("main"), { isAdmin: false }) as { surface: { ui: { filters: Record<string, unknown> } } };
  assert.deepEqual(r.surface.ui.filters, { query: "AI", location: "Кипр" });
  const st = runCommand('/filter stack:"Go","Python"', defaultSurface("main"), { isAdmin: false }) as { surface: { ui: { filters: { stack?: string[] } } } };
  assert.deepEqual(st.surface.ui.filters.stack, ["Go", "Python"], "each list item is unquoted");
  const whole = runCommand('/filter stack:"Go, Python"', defaultSurface("main"), { isAdmin: false }) as { surface: { ui: { filters: { stack?: string[] } } } };
  assert.deepEqual(whole.surface.ui.filters.stack, ["Go", "Python"], "a quoted list is unquoted too");
  const odd = runCommand('/filter q:"foo»', defaultSurface("main"), { isAdmin: false }) as { surface: { ui: { filters: { query?: string } } } };
  assert.equal(odd.surface.ui.filters.query, '"foo»', "mismatched quotes are left alone");
});

test("the strip label is its own string, not the vacancy card's Save button", () => {
  assert.equal(i18n("en").savedFilter, "Dashboard filter:");
  assert.equal(i18n("ru").savedFilter, "Фильтр дашборда:");
  assert.equal(i18n("en").saved, "Saved");
});

test("saved filters are spelled out for the viewer", () => {
  assert.equal(savedFilterText({ query: "AI Infrastructure" }, "en"), "search “AI Infrastructure”");
  assert.equal(savedFilterText({ stack: ["Go", "Python"], minSalaryEUR: 5000, relocation: true }, "ru"), "Стек: Go, Python · от €5000 · Релокация: да");
  assert.equal(savedFilterText({}, "en"), "");
  assert.equal(savedFilterText(undefined, "en"), "");
});

test("a query matches the title only, never the unpublished prose", () => {
  const v = { ...vac(1, "Remote", [], null, false), title: "Data engineer", tasks: "secretword in the tasks", about: "secretword about" };
  assert.equal(matchesFilters(v, { query: "secretword" }), false);
  assert.equal(matchesFilters(v, { query: "data eng" }), true);
  assert.equal(applyFilters([v], { query: "secretword" }, {}, {}).length, 0, "the page agrees");
});
