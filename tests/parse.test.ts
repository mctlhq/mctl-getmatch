import { test } from "node:test";
import assert from "node:assert/strict";
import { deadlineOf, parseCampaign, parseFeed, parseVacancy } from "../src/feed/parse.ts";
import { feedData, feedSummary } from "../src/feed/data.ts";
import { FeedStore } from "../src/feed/store.ts";
import { fixturePosts, ScriptedSource, SENTINEL } from "./helpers.ts";

test("vacancy posts become structured vacancies", () => {
  const { vacancies, other } = parseFeed(fixturePosts());
  assert.equal(vacancies.length, 42);
  const go = vacancies.find((v) => v.title === "Senior Go developer" && v.company === "Northwind Labs");
  assert.ok(go);
  assert.equal(go.currency, "EUR");
  assert.equal(go.salaryMax, null, "'от' means a lower bound only");
  assert.deepEqual(go.stack, ["Go", "PostgreSQL", "Kafka", "Kubernetes"]);
  assert.equal(go.relocation, true);
  assert.equal(go.english, "B2");
  assert.deepEqual(other, { survey: 1, promo: 1, other: 2 });
});

test("a repost collapses into one vacancy with a counter", () => {
  const { vacancies } = parseFeed(fixturePosts());
  assert.equal(vacancies.filter((v) => v.reposts > 0).length, 1);
});

test("non-vacancy text never leaves the parser (detector)", async () => {
  const parsed = parseFeed(fixturePosts());
  assert.ok(!JSON.stringify(parsed).includes(SENTINEL));
  const store = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await store.refresh();
  const snap = store.get();
  assert.ok(!JSON.stringify(feedData(snap)).includes(SENTINEL));
  assert.ok(!feedSummary(snap).includes(SENTINEL));
});

test("a post without a stack line is not a vacancy", () => {
  assert.equal(parseVacancy({ id: 1, date: "2026-01-01T00:00:00Z", text: "Engineer @ Acme\n300 000 ₽" }), null);
});

test("every post of one role folds into the newest, whatever the salary", () => {
  const card = (id: number, date: string, salary: string) => ({
    id, date, text: `Backend lead @ Acme Labs\n\n${salary}\n\n📍 Лимассол (Кипр)\n\nСтек: Python, Kafka`,
  });
  const { vacancies } = parseFeed([
    card(3, "2026-11-20T10:00:00Z", "от 6 000 €"),
    card(2, "2026-06-01T10:00:00Z", "от 5 000 €"),
    card(1, "2025-12-01T10:00:00Z", "от 4 000 €"),
  ]);
  assert.equal(vacancies.length, 1);
  const v = vacancies[0]!;
  assert.equal(v.id, 3, "the newest post is the one shown");
  assert.equal(v.salaryMin, 6000, "with the newest terms");
  assert.equal(v.reposts, 2);
  assert.equal(v.firstPosted, "2025-12-01T10:00:00Z");
});

test("a hiring-campaign post becomes a role with its deadline, not its prose", () => {
  const prose = "Мы ищем людей, которым скучно в рутине. FIXTURE-CAMPAIGN-PROSE.";
  const { vacancies, other } = parseFeed([{
    id: 7, date: "2026-11-17T12:00:00Z",
    text: `🔥 Последний шанс\n\nNorthwind ищет Senior QA Engineer с опытом от 4 лет и английским от B1. ${prose}\n\nКомпания поможет с релокацией.\n\n📌 Заявки принимаются до 23 ноября`,
  }]);
  assert.equal(vacancies.length, 1);
  const v = vacancies[0]!;
  assert.deepEqual([v.title, v.company, v.campaign, v.relocation, v.english], ["Senior QA Engineer", "Northwind", true, true, "B1"]);
  assert.equal(v.deadline, "2026-11-23T23:59:59Z");
  assert.ok(!JSON.stringify(vacancies).includes("FIXTURE-CAMPAIGN-PROSE"), "prose is dropped");
  assert.equal(other.promo + other.survey + other.other, 0);
});

test("a campaign folds into the card of the same role and keeps the card's details", () => {
  const { vacancies } = parseFeed([
    { id: 9, date: "2026-11-27T09:00:00Z", text: "Northwind ищет Senior QA Engineer: заявки до 5 декабря" },
    { id: 5, date: "2026-10-01T09:00:00Z", text: "Senior QA Engineer @ Northwind\n\nот 4 000 €\n\nСтек: Python, Playwright" },
  ]);
  assert.equal(vacancies.length, 1);
  const v = vacancies[0]!;
  assert.deepEqual([v.id, v.date, v.campaign, v.salaryMin, v.reposts], [9, "2026-11-27T09:00:00Z", false, 4000, 1]);
  assert.deepEqual(v.stack, ["Python", "Playwright"]);
  assert.equal(v.deadline, "2026-12-05T23:59:59Z");
});

test("deadlineOf: post year, next year when already past, invalid dates refused", () => {
  assert.equal(deadlineOf("Заявки до 23 ноября", "2026-11-17T00:00:00Z"), "2026-11-23T23:59:59Z");
  assert.equal(deadlineOf("откликнуться можно до 5 января", "2026-12-20T00:00:00Z"), "2027-01-05T23:59:59Z");
  assert.equal(deadlineOf("Заявки до 31 февраля", "2026-01-10T00:00:00Z"), null);
  assert.equal(deadlineOf("Заявки до 23 ноября", "2026-11-25T00:00:00Z"), "2026-11-23T23:59:59Z", "a repost after the deadline stays closed");
  assert.equal(deadlineOf("Работа до 18 часов", "2026-01-10T00:00:00Z"), null, "needs an application word");
  assert.equal(deadlineOf("Заявки до 3 мая", "not a date"), null);
});

test("a campaign without a role word is not a vacancy", () => {
  assert.equal(parseCampaign({ id: 1, date: "2026-11-01T00:00:00Z", text: "Компания ищет специалистов" }), null);
});
