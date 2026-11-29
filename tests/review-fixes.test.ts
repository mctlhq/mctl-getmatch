import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { defaultSurface } from "../src/a2ui/catalog.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { readCookies } from "../src/auth/session.ts";
import { clientIp, isViewPoll } from "../src/server.ts";

const req = (headers: Record<string, string>, remote = "10.42.0.7") => ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;

test("a malformed cookie pair is skipped, the rest still parse", () => {
  assert.deepEqual(readCookies(req({ cookie: "gm_session=%; other=a%20b" })), { other: "a b" });
});

test("client IP: X-Forwarded-For is never trusted; CF-Connecting-IP only when configured", () => {
  const r = req({ "x-forwarded-for": "1.2.3.4", "cf-connecting-ip": "5.6.7.8" });
  assert.equal(clientIp(r, false), "10.42.0.7");
  assert.equal(clientIp(r, true), "5.6.7.8");
  assert.equal(clientIp(req({ "x-forwarded-for": "1.2.3.4" }), true), "10.42.0.7");
});

test("MCP ids: minted ids are accepted without storage, forged ones are not", () => {
  const s = new SurfaceStore();
  const id = s.newMcpKey();
  assert.match(id, /^m:[0-9a-f]{32}$/);
  assert.equal(s.isMcpKey(id), true);
  assert.equal(s.counts().mcp, 0, "reading must not store anything");
  assert.equal(s.isMcpKey("m:" + "0".repeat(32)), false);
  assert.equal(s.isMcpKey(id.slice(0, -1) + (id.endsWith("0") ? "1" : "0")), false);
  assert.equal(new SurfaceStore().isMcpKey(id), false, "another process's ids are not ours");
});

test("anonymous MCP churn never evicts a signed-in user's layout", () => {
  const s = new SurfaceStore();
  const mine = defaultSurface("main");
  mine.ui.style.scheme = "dark";
  s.set("u:alice", mine);
  for (let i = 0; i < 6000; i++) s.set(s.newMcpKey(), defaultSurface("main"));
  assert.equal(s.has("u:alice"), true);
  assert.equal(s.get("u:alice").ui.style.scheme, "dark");
  assert.ok(s.counts().mcp <= 4000, `mcp entries capped, got ${s.counts().mcp}`);
});

test("an evicted MCP dashboard is remembered, so the client is told instead of silently reset", () => {
  const s = new SurfaceStore();
  const first = s.newMcpKey();
  s.set(first, defaultSurface("main"));
  assert.equal(s.wasEvicted(first), false);
  for (let i = 0; i < 4001; i++) s.set(s.newMcpKey(), defaultSurface("main"));
  assert.equal(s.has(first), false);
  assert.equal(s.wasEvicted(first), true);
  assert.equal(s.wasEvicted(s.newMcpKey()), false, "a never-edited id is not 'evicted'");
});

test("only a since_version read is classified as a view poll", () => {
  const call = (name: string, args: object) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  assert.equal(isViewPoll(call("getmatch_feed_dashboard", { dashboard_id: "m:x", since_version: "3" })), true);
  assert.equal(isViewPoll(call("getmatch_feed_dashboard", {})), false);
  assert.equal(isViewPoll(call("getmatch_edit_dashboard", { since_version: "3" })), false);
  assert.equal(isViewPoll([call("getmatch_feed_dashboard", { since_version: "3" })]), false, "batches are not polls");
  assert.equal(isViewPoll(undefined), false);
});

test("the telegram-content wrapper is stripped even when an attribute contains '>'", async () => {
  const { stripWrapper } = await import("../src/feed/parse.ts");
  const raw = '<telegram-content origin="telegram" peer="user:<id>" untrusted="true">Data Engineer @ Acme</telegram-content>';
  assert.equal(stripWrapper(raw), "Data Engineer @ Acme");
  assert.equal(stripWrapper('<telegram-content origin="telegram">x</telegram-content>'), "x");
});

test("locations normalise to one entry per city", async () => {
  const { normalizePlaces, fixSpelling } = await import("../src/feed/parse.ts");
  assert.deepEqual(normalizePlaces("Москва (м. Парк культуры), Санкт-Петербург (м. Площадь Ленина), Лимасол (Кипр)"), ["Москва", "Санкт-Петербург", "Лимассол"]);
  assert.deepEqual(normalizePlaces("Лимассол (Кипр)"), normalizePlaces("Лимасол (Кипр)"));
  assert.deepEqual(normalizePlaces("Москва (м. Парк культуры), Санкт-Петербург, Россия, Москва"), ["Москва", "Санкт-Петербург", "Россия"]);
  assert.equal(fixSpelling("Дубай (Объединенные Арабские Эмираты)"), "Дубай (ОАЭ)");
  assert.deepEqual(normalizePlaces(""), []);
});

test("commas inside a parenthetical do not split a place; wrapper quoting variants are stripped", async () => {
  const { normalizePlaces, stripWrapper } = await import("../src/feed/parse.ts");
  assert.deepEqual(normalizePlaces("Москва (м. Белорусская, Маяковская), Белград (Сербия)"), ["Москва", "Белград"]);
  assert.equal(stripWrapper("<telegram-content origin='telegram' untrusted=true>Go Dev @ Acme</telegram-content>"), "Go Dev @ Acme");
});
