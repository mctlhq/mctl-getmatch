import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// The renderer is a browser script; its pure helpers run without a DOM.
const ctx: Record<string, any> = { Date, Math, Number, Object, Array, String, JSON, Intl };
runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
const { postedText, pageOf, freshness, inMarket, benchmark, roleKey } = ctx.GmA2UI._test;

test("pageOf slices pages and clamps out-of-range pages", () => {
  const rows = Array.from({ length: 50 }, (_, i) => i);
  const p0 = pageOf(rows, 24, undefined);
  assert.deepEqual([p0.page, p0.pages, p0.from, p0.to, p0.rows.length], [0, 3, 1, 24, 24]);
  const p2 = pageOf(rows, 24, 2);
  assert.deepEqual([p2.from, p2.to, p2.rows], [49, 50, [48, 49]]);
  assert.equal(pageOf(rows, 24, 9).page, 2, "past the end clamps to the last page");
  assert.equal(pageOf(rows, 24, -1).page, 0);
  const empty = pageOf([], 24, 3);
  assert.deepEqual([empty.page, empty.pages, empty.from, empty.to], [0, 1, 0, 0]);
});

test("postedText: relative for two days, then a calendar date", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  assert.equal(postedText("2026-11-29T11:30:00Z", "en", now), "30 min ago");
  assert.equal(postedText("2026-11-29T07:00:00Z", "ru", now), "5 ч назад");
  assert.match(postedText("2026-11-20T07:00:00Z", "en", now), /20 Nov/);
  // UTC calendar day, whatever the viewer's zone: matches the UTC tooltip.
  assert.match(postedText("2026-11-20T23:30:00Z", "en", now), /20 Nov/);
  assert.match(postedText("2025-11-20T07:00:00Z", "en", now), /2025/);
  assert.equal(postedText("not a date", "en", now), "");
});

test("freshness: new within a week, current within a month, else archive; a past deadline archives", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const at = (d: string, deadline: string | null = null) => ({ date: d, deadline });
  assert.equal(freshness(at("2026-11-25T00:00:00Z"), now), "new");
  assert.equal(freshness(at("2026-11-10T00:00:00Z"), now), "current");
  assert.equal(freshness(at("2026-10-01T00:00:00Z"), now), "archive");
  assert.equal(freshness(at("2026-11-27T00:00:00Z", "2026-11-28T23:59:59Z"), now), "archive", "closed even when fresh");
  assert.equal(freshness(at("2026-11-27T00:00:00Z", "2026-12-05T23:59:59Z"), now), "new");
  assert.equal(freshness(at("not a date"), now), "archive", "an unreadable date is never shown as current");
});

test("inMarket: the last 12 months, open roles only", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  assert.equal(inMarket({ date: "2026-01-10T00:00:00Z", deadline: null }, now), true);
  assert.equal(inMarket({ date: "2025-11-01T00:00:00Z", deadline: null }, now), false);
  assert.equal(inMarket({ date: "2026-11-01T00:00:00Z", deadline: "2026-11-20T23:59:59Z" }, now), false);
});

test("benchmark counts above / within / below the posted ranges, per currency", () => {
  const fx = { EUR: 1, USD: 1, RUB: 0.01 };
  const v = (stack: string[], min: number | null, max: number | null, currency = "EUR") => ({ stack, salaryMin: min, salaryMax: max, currency });
  const roles = [
    ...Array.from({ length: 10 }, () => v(["Python"], 4000, 6000)), // within for 5000
    v(["Python"], 2000, 3000), // above
    v(["Python"], 6000, null), // one-sided "from 6000": below
    v(["Go"], 7000, 9000, "USD"), // other skill
    v(["Python"], null, null), // no salary: not counted
  ];
  const b = benchmark(roles, 5000, ["python"], fx, 10);
  assert.deepEqual([b.scope, b.n, b.above, b.within, b.below], ["skills", 12, 1, 10, 1]);
  assert.deepEqual(b.currencies.map((c: { currency: string; n: number }) => [c.currency, c.n]), [["EUR", 12]]);
  // Who would pay it: the range reaches the expectation (within) or starts above it (below).
  assert.equal(b.wouldPay, 11);
  assert.equal(b.currencies[0].wouldPay, 11);
  assert.equal(benchmark([v(["Python"], 2000, 3000)], 9000, ["Python"], fx, 1).wouldPay, 0, "asking above every range: nobody pays it");
});

test("benchmark widens to all roles when too few share the skills, and says so", () => {
  const fx = { EUR: 1 };
  const roles = [{ stack: ["Rust"], salaryMin: 3000, salaryMax: 4000, currency: "EUR" }, { stack: ["Go"], salaryMin: 6000, salaryMax: 7000, currency: "EUR" }];
  const b = benchmark(roles, 5000, ["Rust"], fx, 10);
  assert.deepEqual([b.scope, b.skillMatches, b.n, b.above, b.below], ["all", 1, 2, 1, 1]);
  assert.equal(benchmark(roles, 5000, [], { }, 10).n, 0, "an unknown currency rate is not a salary");
});

test("roleKey survives a repost: same title and company, any spacing or case", () => {
  assert.equal(roleKey({ title: "Senior  QA", company: "Mayflower" }), roleKey({ title: "senior qa", company: "MAYFLOWER " }));
  assert.notEqual(roleKey({ title: "Senior QA", company: "A" }), roleKey({ title: "Senior QA", company: "B" }));
});

test("matchGroups: only roles that confirm every stated condition meet them", () => {
  const { matchGroups } = ctx.GmA2UI._test;
  const ok = { id: 1, unmet: [], unstated: [] };
  const miss = { id: 2, unmet: ["salary"], unstated: [] };
  const silent = { id: 3, unmet: [], unstated: ["salary"] };
  const g = matchGroups([ok, miss, silent], { salaryEur: 6000 });
  assert.equal(g.stated, true);
  assert.deepEqual(g.meets.map((m: { id: number }) => m.id), [1]);
  assert.deepEqual(g.close.map((m: { id: number }) => m.id), [2, 3]);
  const none = matchGroups([ok, miss, silent], { salaryEur: null, remote: false, relocation: false, english: null });
  assert.equal(none.stated, false);
  assert.equal(none.meets.length, 3);
  assert.equal(none.close.length, 0);
});
