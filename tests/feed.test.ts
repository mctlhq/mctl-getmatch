import { test } from "node:test";
import assert from "node:assert/strict";
import { FeedStore } from "../src/feed/store.ts";
import { ALLOWED_PEERS, FeedReadError, parseToolResult, TgMcpClient } from "../src/feed/tgclient.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

test("a failed first read is unavailable, not zero vacancies", async () => {
  const store = new FeedStore(new ScriptedSource([new FeedReadError("down")]), "@g_jobbot", 1);
  assert.equal(await store.refresh(), false);
  assert.equal(store.get().status, "unavailable");
  assert.equal(store.get().fetchedAt, null);
});

test("a failed refresh after a good one keeps data and goes stale", async () => {
  const store = new FeedStore(new ScriptedSource([fixturePosts(), new FeedReadError("down")]), "@g_jobbot", 1);
  await store.refresh();
  const good = store.get();
  assert.equal(good.status, "ok");
  await store.refresh();
  assert.equal(store.get().status, "stale");
  assert.equal(store.get().vacancies.length, good.vacancies.length);
  assert.equal(store.get().fetchedAt, good.fetchedAt);
});

test("concurrent refreshes share one upstream read", async () => {
  const src = new ScriptedSource([fixturePosts()]);
  const store = new FeedStore(src, "@g_jobbot", 1);
  await Promise.all([store.refresh(), store.refresh(), store.refresh()]);
  assert.equal(src.calls, 1);
});

test("only the job bot may be read", async () => {
  assert.deepEqual([...ALLOWED_PEERS], ["@g_jobbot"]);
  const client = new TgMcpClient("http://127.0.0.1:9/mcp", () => "token");
  await assert.rejects(client.getMessages("@someone_else", 10), FeedReadError);
});

test("malformed tool results are failed reads, never empty pages", () => {
  for (const bad of [null, {}, { isError: true }, { content: [{ type: "text", text: "not json" }] }, { structuredContent: { messages: "x" } }, { structuredContent: { messages: [{ id: "1" }] } }]) {
    assert.throws(() => parseToolResult(bad), FeedReadError);
  }
  assert.deepEqual(parseToolResult({ structuredContent: { messages: [] } }), { posts: [], nextBeforeId: null });
});
