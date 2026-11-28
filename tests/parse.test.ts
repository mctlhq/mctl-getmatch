import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFeed, parseVacancy } from "../src/feed/parse.ts";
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
