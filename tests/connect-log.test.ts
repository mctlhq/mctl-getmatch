import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp, isConnectPath } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

test("connect paths: /mcp and OAuth probes, nothing else", () => {
  for (const p of ["/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/register", "/authorize", "/token", "/oauth/callback"]) {
    assert.equal(isConnectPath(p), true, p);
  }
  for (const p of ["/", "/healthz", "/api/edit", "/mcp-app", "/auth/callback", "/registers"]) assert.equal(isConnectPath(p), false, p);
});

test("connection attempts are logged with status, rpc method and agent, never a token or body", async () => {
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  process.env.PUBLIC_URL = base;
  srv.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await fetch(base + "/.well-known/oauth-protected-resource/mcp", { headers: { "user-agent": "openai-mcp/1.0" } });
    await fetch(base + "/mcp?token=SECRETQ", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer SECRETTOKEN", "user-agent": "openai-mcp/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "SECRETBODY", version: "1" } } }),
    }).then((r) => r.text());
    await fetch(base + "/healthz");
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    console.log = orig;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  const connect = lines.filter((l) => l.includes('"msg":"connect"')).map((l) => JSON.parse(l));
  assert.deepEqual(
    connect.map((c) => [c.method, c.path, c.status, c.rpc, c.auth, c.ua]),
    [
      ["GET", "/.well-known/oauth-protected-resource/mcp", 404, null, false, "openai-mcp/1.0"],
      ["POST", "/mcp", 200, "initialize", true, "openai-mcp/1.0"],
    ],
  );
  const all = lines.join("\n");
  for (const secret of ["SECRETTOKEN", "SECRETQ", "SECRETBODY"]) assert.ok(!all.includes(secret), secret);
});
