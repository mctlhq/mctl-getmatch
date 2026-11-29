import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseFeed, vacancyUrl } from "../src/feed/parse.ts";
import { parseToolResult } from "../src/feed/tgclient.ts";

const CARD = "Backend lead @ Acme Labs\n\nот 6 000 €\n\n📍 Лимассол (Кипр)\n\nСтек: Python, Kafka";
const PAGE = "https://getmatch.ru/vacancies/37057-backend-lead";

test("vacancyUrl keeps only a getmatch.ru vacancy page, without query or fragment", () => {
  assert.equal(vacancyUrl([{ text: "Acme Labs", url: "https://getmatch.ru/companies/x1-acme" }, { text: "Backend lead", url: PAGE + "?utm_source=tg&uid=42#apply" }]), PAGE);
  assert.equal(vacancyUrl([{ text: "x", url: "https://getmatch.ru/vacancies/37057" }]), "https://getmatch.ru/vacancies/37057");
  for (const url of [
    "http://getmatch.ru/vacancies/1-x",
    "https://getmatch.ru.evil.example/vacancies/1-x",
    "https://evil.example/vacancies/1-x",
    "https://user@getmatch.ru/vacancies/1-x",
    "https://getmatch.ru:8443/vacancies/1-x",
    "https://getmatch.ru/vacancies/",
    "https://getmatch.ru/vacancies/abc",
    "https://getmatch.ru/vacancies/1-x/../../admin",
    "https://getmatch.ru/surveys/1",
    "javascript:alert(1)",
  ]) assert.equal(vacancyUrl([{ text: "x", url }]), null, url);
  assert.equal(vacancyUrl(undefined), null);
});

test("a card carries its page; a repost without a link keeps the page of the newer post or borrows the older one", () => {
  const [v] = parseFeed([
    { id: 3, date: "2026-11-20T10:00:00Z", text: CARD },
    { id: 2, date: "2026-06-01T10:00:00Z", text: CARD, links: [{ text: "Backend lead", url: PAGE + "?t=1" }] },
  ]).vacancies;
  assert.equal(v!.id, 3);
  assert.equal(v!.url, PAGE);
  const [w] = parseFeed([{ id: 1, date: "2026-06-01T10:00:00Z", text: CARD }]).vacancies;
  assert.equal(w!.url, null);
});

test("the feed read keeps well-formed links and drops malformed ones without failing", () => {
  const page = parseToolResult({ structuredContent: { messages: [
    { id: 1, date: "2026-11-20T10:00:00Z", text: CARD, links: [{ text: "Backend lead", url: PAGE }, { url: 5 }, null, "x"] },
    { id: 2, date: "2026-11-20T10:00:00Z", text: CARD, links: "nope" },
  ] } });
  assert.deepEqual(page.posts[0]!.links, [{ text: "Backend lead", url: PAGE }]);
  assert.equal(page.posts[1]!.links, undefined);
});

test("the renderer links only a getmatch.ru vacancy page", () => {
  const ctx: Record<string, any> = { Date, Math, Number, Object, Array, String, JSON, Intl };
  runInNewContext(readFileSync(new URL("../web/renderer.js", import.meta.url), "utf8"), ctx);
  const { vacancyHref } = ctx.GmA2UI._test;
  assert.equal(vacancyHref(PAGE), PAGE);
  for (const bad of ["https://evil.example/vacancies/1", "javascript:alert(1)", PAGE + "?x=1", null, 5]) assert.equal(vacancyHref(bad), null, String(bad));
});

test("a campaign replacing a card keeps its own page, or takes the card's", () => {
  const card = { id: 5, date: "2026-10-01T09:00:00Z", text: "Senior QA Engineer @ Northwind\n\nот 4 000 €\n\nСтек: Python, Playwright", links: [{ text: "Senior QA Engineer", url: "https://getmatch.ru/vacancies/5-qa" }] };
  const campaign = { id: 9, date: "2026-11-27T09:00:00Z", text: "Northwind ищет Senior QA Engineer: заявки до 5 декабря" };
  const [a] = parseFeed([campaign, card]).vacancies;
  assert.equal(a!.url, "https://getmatch.ru/vacancies/5-qa");
  const [b] = parseFeed([{ ...campaign, links: [{ text: "Senior QA Engineer", url: "https://getmatch.ru/vacancies/9-qa" }] }, card]).vacancies;
  assert.equal(b!.url, "https://getmatch.ru/vacancies/9-qa");
});
