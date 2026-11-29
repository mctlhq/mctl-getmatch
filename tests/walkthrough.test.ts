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
  assert.match(s.en, /as of 2026-11-28/);
  assert.match(s.ru, /на 2026-11-28/);
});

test("an empty answer says whether the feed was read", () => {
  const { emptyText } = load();
  assert.match(emptyText(null).en, /could not be read/);
  assert.match(emptyText({ considered: 110, open: 0, matches: [] }).en, /was read, but no role in it is open/);
  assert.match(emptyText({ considered: 110, open: 4, matches: [] }).en, /no open role shares a skill/);
});
