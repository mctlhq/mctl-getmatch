import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { editRequest, replyLanguage } from "../src/edit/reply.ts";

function load() {
  const ctx: Record<string, any> = {};
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/runlog.js", import.meta.url), "utf8"), ctx);
  return ctx.GmRunLog;
}
const shape = (run: any) => run.steps.map((s: any) => `${s.name}:${s.state}:${s.ms}`).join(" ");

test("the run log keeps every step with its duration and the reply", () => {
  const log = load();
  const run = log.start("dark", 0);
  const feed: Array<[Record<string, unknown>, number]> = [
    [{ type: "STEP_STARTED", stepName: "generate" }, 10], [{ type: "STEP_FINISHED", stepName: "generate" }, 2010],
    [{ type: "STEP_STARTED", stepName: "validate" }, 2010], [{ type: "STEP_FINISHED", stepName: "validate" }, 2011],
    [{ type: "TEXT_MESSAGE_CONTENT", delta: "Dark now." }, 2012], [{ type: "RUN_FINISHED" }, 2013],
  ];
  for (const [e, at] of feed) log.apply(run, e, at);
  assert.equal(shape(run), "generate:done:2000 validate:done:1");
  assert.equal(run.state, "done");
  assert.equal(run.reply, "Dark now.");
});

test("a failed run and a dropped one are told apart", () => {
  const log = load();
  const failed = log.start("x", 0);
  log.apply(failed, { type: "STEP_STARTED", stepName: "generate" }, 0);
  log.apply(failed, { type: "RUN_ERROR", message: "The model declined this request." }, 500);
  assert.equal(failed.state, "failed");
  assert.equal(shape(failed), "generate:failed:500");
  const lost = log.start("x", 0);
  log.apply(lost, { type: "STEP_STARTED", stepName: "generate" }, 0);
  log.lose(lost, 700);
  assert.equal(lost.state, "unknown");
  assert.equal(shape(lost), "generate:unknown:700");
});

test("the reply language follows the request", () => {
  assert.equal(replyLanguage("Make the salary histogram large, €5000!"), "English");
  assert.equal(replyLanguage("Покажи стек облаком тегов"), "Russian");
  assert.equal(replyLanguage("show only Яндекс roles"), "English");
  assert.equal(replyLanguage("Покажи только Python, Go и Kubernetes с FastAPI, Kafka, Redis"), "Russian");
  assert.equal(replyLanguage("/"), "English");
  assert.equal(replyLanguage("把列表放在最前面"), "the language of the request");
  assert.match(editRequest({ surfaceId: "main" }, "dark"), /Request: dark\n\nWrite "reply" in English\.$/);
});
