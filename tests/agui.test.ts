import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { EventSchemas } from "@ag-ui/core/schemas";
import { MessageProcessor, Catalog } from "@a2ui/web_core/v1_0";
import { z } from "zod";
import { CATALOG, CATALOG_ID, defaultSurface } from "../src/a2ui/catalog.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { EditError, type SurfaceEditor } from "../src/edit/llm.ts";
import { NebiusEditor } from "../src/edit/nebius.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

let server: Server;
let base = "";
let cookie = "";
let calls = 0;
const surfaces = new SurfaceStore();
const editor: SurfaceEditor = {
  async edit(current, prompt, onStep) {
    calls++;
    onStep?.("generate");
    if (prompt === "fail") throw new EditError("The model declined this request.");
    if (prompt === "crash") throw new Error("secret upstream detail");
    onStep?.("validate");
    const surface = structuredClone(current);
    if (prompt === "invalid") surface.components = [];
    if (prompt === "limassol") surface.ui.filters.location = "Лимасол";
    surface.ui.style.scheme = "dark";
    return { surface, reply: "Dark now." };
  },
};

before(async () => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-00";
  process.env.DEV_LOGIN = "1";
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.PUBLIC_URL = base;
  server.on("request", createApp({ config: loadConfig(), feed, surfaces, editor }));
  const login = await fetch(base + "/auth/dev-login", { redirect: "manual" });
  cookie = (login.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
});
after(() => new Promise<void>((r) => server.close(() => r())));

const anyComponents = () => Object.keys(CATALOG).map((name) => ({ name, schema: z.object({}).passthrough() }));
const input = (content: string) => ({ threadId: "t1", runId: "r1", messages: [{ id: "m1", role: "user", content }], tools: [], context: [] });
const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + "/agui", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie, ...headers }, body: JSON.stringify(body) });

async function events(res: Response): Promise<any[]> {
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
  const out = (await res.text()).split("\n\n").filter((b) => b.startsWith("data:")).map((b) => JSON.parse(b.slice(5)));
  for (const e of out) assert.ok(EventSchemas.safeParse(e).success, `not a valid AG-UI event: ${JSON.stringify(e).slice(0, 200)}`);
  return out;
}

test("agui: a run reports its steps, the new surface and the reply, and applies the edit", async () => {
  const got = await events(await post(input("dark please")));
  assert.deepEqual(got.map((e) => (e.stepName ? `${e.type}:${e.stepName}` : e.type)), [
    "RUN_STARTED", "STEP_STARTED:generate", "STEP_FINISHED:generate", "STEP_STARTED:validate", "STEP_FINISHED:validate",
    "ACTIVITY_SNAPSHOT", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED",
  ]);
  const activity = got.find((e) => e.type === "ACTIVITY_SNAPSHOT");
  assert.equal(activity.activityType, "a2ui-surface");
  const processor = new MessageProcessor([new Catalog(CATALOG_ID, "1.0", anyComponents())]);
  processor.processMessages(activity.content.a2ui_operations);
  assert.ok(processor.model.getSurface("main"), "an A2UI v1.0 client with this catalog accepts the activity");
  assert.equal(got.find((e) => e.type === "TEXT_MESSAGE_CONTENT").delta, "Dark now.");
  const mine = activity.content.a2ui_operations[0].createSurface;
  assert.equal(mine.dataModel.ui.style.scheme, "dark");
});

test("agui: a failed edit ends in RUN_ERROR, changes nothing and hides internal detail", async () => {
  for (const [prompt, message] of [["fail", "The model declined this request."], ["crash", "the edit failed; nothing changed"]]) {
    const before = JSON.stringify(surfaces.get("u:dev"));
    const got = await events(await post(input(prompt!)));
    assert.deepEqual(got.map((e) => e.type), ["RUN_STARTED", "STEP_STARTED", "RUN_ERROR"]);
    assert.equal(got.at(-1).message, message);
    assert.equal(JSON.stringify(surfaces.get("u:dev")), before);
  }
});

test("agui: refused requests get a status, no stream and no model call", async () => {
  const seen = calls;
  const cases: Array<[number, Promise<Response>]> = [
    [403, post(input("x"), { origin: "https://evil.example" })],
    [415, post(input("x"), { "content-type": "text/plain" })],
    [401, post(input("x"), { cookie: "" })],
    [400, post({ input: "x" })],
    [400, post({ ...input("x"), messages: [{ id: "m", role: "assistant", content: "x" }] })],
    [400, post(input("   "))],
    [400, post(input("x".repeat(501)))],
    [400, post(input("/reset"))],
  ];
  for (const [status, pending] of cases) {
    const res = await pending;
    assert.equal(res.status, status);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    await res.text();
  }
  assert.equal(calls, seen);
});

test("agui: the activity carries the stored layout, and an invalid one lists its problems", async () => {
  const got = await events(await post(input("limassol")));
  const shown = got.find((e) => e.type === "ACTIVITY_SNAPSHOT").content.a2ui_operations[0].createSurface.dataModel.ui;
  assert.deepEqual(shown, surfaces.get("u:dev").ui);
  assert.notEqual(shown.filters.location, "Лимасол");
  const failed = (await events(await post(input("invalid")))).at(-1);
  assert.equal(failed.type, "RUN_ERROR");
  assert.equal(failed.code, "invalid_layout");
  assert.match(failed.message, /^invalid layout, nothing changed\n.+/);
});

// Last: it spends the user's hourly budget.
test("agui: shares the prompt budget with /api/edit", async () => {
  let status = 200;
  for (let i = 0; i < 25 && status === 200; i++) {
    const res = await post(input("dark please"));
    status = res.status;
    await res.text();
  }
  assert.equal(status, 429);
  const edit = await fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ input: "dark" }) });
  assert.equal(edit.status, 429);
});

test("editor progress: a corrective retry is reported as its own step", async () => {
  const answers = [{ components: [] }, defaultSurface("main")].map((surface) => ({
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "apply_surface", arguments: JSON.stringify({ surface, reply: "ok" }) } }] } }],
  }));
  const model = createServer((_req, res) => res.end(JSON.stringify(answers.shift())));
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const steps: string[] = [];
  try {
    const baseUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`;
    await new NebiusEditor({ apiKey: "k", model: "m", baseUrl }).edit(defaultSurface("main"), "x", (s) => steps.push(s));
  } finally {
    model.close();
  }
  assert.deepEqual(steps, ["generate", "validate", "retry", "validate"]);
});
