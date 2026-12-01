import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { defaultSurface } from "../src/a2ui/catalog.ts";
import { EditError } from "../src/edit/llm.ts";
import { NebiusEditor } from "../src/edit/nebius.ts";

// A fake OpenAI-compatible endpoint that answers with scripted tool calls.
async function fakeNebius(replies: Array<(body: any) => unknown>) {
  const seen: any[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ auth: req.headers.authorization, path: req.url, body });
      const next = replies.shift();
      if (!next) { res.writeHead(500).end(); return; }
      const out = next(body);
      if (typeof out === "number") { res.writeHead(out, { "content-type": "application/json" }).end('{"error":"secret-echo"}'); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen, close: () => server.close() };
}
const call = (args: unknown) => ({
  choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "apply_surface", arguments: typeof args === "string" ? args : JSON.stringify(args) } }] } }],
});

test("nebius editor: valid surface on the first try is returned, request is OpenAI-shaped", async () => {
  const s = defaultSurface("main");
  s.ui.style.scheme = "dark";
  const f = await fakeNebius([() => call({ surface: s, reply: "Dark now." })]);
  try {
    const r = await new NebiusEditor({ apiKey: "k", model: "m", baseUrl: f.baseUrl }).edit(defaultSurface("main"), "dark please");
    assert.equal(r.surface.ui.style.scheme, "dark");
    assert.equal(r.reply, "Dark now.");
    assert.equal(f.seen[0].path, "/v1/chat/completions");
    assert.equal(f.seen[0].auth, "Bearer k");
    assert.equal(f.seen[0].body.model, "m");
    assert.match(f.seen[0].body.messages[1].content, /Write "reply" in English\.$/);
    assert.equal(f.seen[0].body.tool_choice.function.name, "apply_surface");
  } finally { f.close(); }
});

test("nebius editor: invalid surface gets one corrective retry with the problems", async () => {
  const good = defaultSurface("main");
  const f = await fakeNebius([
    () => call({ surface: { components: [] }, reply: "x" }),
    (body) => {
      const last = body.messages.at(-1);
      assert.equal(last.role, "tool");
      assert.equal(last.tool_call_id, "c1");
      assert.match(last.content, /invalid/);
      return call({ surface: good, reply: "Fixed." });
    },
  ]);
  try {
    const r = await new NebiusEditor({ apiKey: "k", model: "m", baseUrl: f.baseUrl }).edit(defaultSurface("main"), "x");
    assert.equal(r.reply, "Fixed.");
    assert.equal(f.seen.length, 2);
  } finally { f.close(); }
});

test("nebius editor: two invalid answers or no tool call change nothing", async () => {
  const f = await fakeNebius([() => call("{not json"), () => call({ surface: { components: [] }, reply: "x" })]);
  try {
    await assert.rejects(new NebiusEditor({ apiKey: "k", model: "m", baseUrl: f.baseUrl }).edit(defaultSurface("main"), "x"), EditError);
  } finally { f.close(); }
  const g = await fakeNebius([() => ({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "hi" } }] })]);
  try {
    await assert.rejects(new NebiusEditor({ apiKey: "k", model: "m", baseUrl: g.baseUrl }).edit(defaultSurface("main"), "x"), EditError);
  } finally { g.close(); }
});

test("nebius editor: an HTTP error is a failure, and its body is not surfaced", async () => {
  const f = await fakeNebius([() => 401]);
  try {
    await assert.rejects(
      new NebiusEditor({ apiKey: "k", model: "m", baseUrl: f.baseUrl }).edit(defaultSurface("main"), "x"),
      (e: Error) => !(e instanceof EditError) && /HTTP 401/.test(e.message) && !e.message.includes("secret-echo"),
    );
  } finally { f.close(); }
});
