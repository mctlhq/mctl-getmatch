import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// The renderer is a browser script; its pure helpers run without a DOM.
const ctx: Record<string, any> = { Date, Math, Number, Object, Array, String, JSON, Intl };
runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
const { postedText, pageOf, freshness, inMarket } = ctx.GmA2UI._test;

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
