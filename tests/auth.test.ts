import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { authorizeUrl, exchangeCode, isAdminEmail } from "../src/auth/google.ts";
import { Sessions, Signer } from "../src/auth/session.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const SECRET = "test-secret-test-secret-test-secret-00";
const cfg = { clientId: "id", clientSecret: "secret", redirectUri: "https://x.test/auth/callback" };

test("isAdminEmail: exact verified match only, case-insensitive", () => {
  assert.equal(isAdminEmail("Owner@Example.com", "owner@example.com"), true);
  assert.equal(isAdminEmail("owner@example.com", null), false);
  assert.equal(isAdminEmail(null, "owner@example.com"), false);
  assert.equal(isAdminEmail("other@example.com", "owner@example.com"), false);
  assert.equal(isAdminEmail("owner@example.com.evil", "owner@example.com"), false);
});

test("authorizeUrl asks for the email only on the admin sign-in", () => {
  assert.equal(new URL(authorizeUrl(cfg, "s", "c")).searchParams.get("scope"), "openid profile");
  assert.equal(new URL(authorizeUrl(cfg, "s", "c", true)).searchParams.get("scope"), "openid profile email");
});

/** Minimal response stub that collects Set-Cookie headers. */
function fakeRes(): ServerResponse & { cookies(): string } {
  const headers = new Map<string, unknown>();
  const res = {
    getHeader: (k: string) => headers.get(k),
    setHeader: (k: string, v: unknown) => void headers.set(k, v),
    cookies: () => ((headers.get("set-cookie") as string[] | undefined) ?? []).map((c) => c.split(";")[0]).join("; "),
  };
  return res as unknown as ServerResponse & { cookies(): string };
}
const reqWith = (cookie: string) => ({ headers: { cookie } }) as IncomingMessage;

test("the admin flag survives the login round-trip and lands in the session", () => {
  const sessions = new Sessions(new Signer(SECRET), false);
  for (const admin of [true, false]) {
    const r1 = fakeRes();
    const { state } = sessions.beginLogin(r1, admin);
    const back = sessions.finishLogin(reqWith(r1.cookies()), fakeRes(), state);
    assert.deepEqual(back && back.admin, admin);
  }
  const r2 = fakeRes();
  sessions.start(r2, "sub-1", "Owner", "Owner@Example.com");
  const owner = sessions.get(reqWith(r2.cookies()));
  assert.ok(owner?.adminTag && !owner.adminTag.includes("@"), "the cookie holds a digest, not the address");
  assert.equal(sessions.isAdminFor(owner, "owner@example.com"), true);
  assert.equal(sessions.isAdminFor(owner, "someone@example.com"), false, "a changed admin address revokes the session");
  assert.equal(sessions.isAdminFor(owner, null), false);
  const r3 = fakeRes();
  sessions.start(r3, "sub-2", "Visitor");
  const visitor = sessions.get(reqWith(r3.cookies()));
  assert.equal(visitor?.adminTag, undefined);
  assert.equal(sessions.isAdminFor(visitor, "owner@example.com"), false);
});

test("exchangeCode keeps the email only when Google marks it verified (boolean true)", async () => {
  const realFetch = globalThis.fetch;
  const run = async (info: Record<string, unknown>) => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const body = url.includes("/token") ? { access_token: "at" } : { sub: "s1", name: "N", ...info };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      return (await exchangeCode(cfg, "code", "verifier")).email;
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  assert.equal(await run({ email: "owner@example.com", email_verified: true }), "owner@example.com");
  assert.equal(await run({ email: "owner@example.com", email_verified: false }), null);
  assert.equal(await run({ email: "owner@example.com", email_verified: "true" }), null);
  assert.equal(await run({ email: "owner@example.com" }), null);
});

async function withApp(env: Record<string, string | undefined>, fn: (base: string) => Promise<void>): Promise<void> {
  const keys = ["SESSION_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ADMIN_GOOGLE_EMAIL", "ADMIN_GOOGLE_SUB", "DEV_LOGIN", "PUBLIC_URL"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const server = createServer();
  try {
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, { SESSION_SECRET: SECRET, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" });
    for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
    const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.PUBLIC_URL = base;
    server.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
    await fn(base);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const scopeOf = async (url: string) => {
  const r = await fetch(url, { redirect: "manual" });
  assert.equal(r.status, 302);
  return new URL(r.headers.get("location") ?? "").searchParams.get("scope");
};

test("/auth/login?admin=1 asks for the email only when ADMIN_GOOGLE_EMAIL is set", async () => {
  await withApp({ ADMIN_GOOGLE_EMAIL: "owner@example.com" }, async (base) => {
    assert.equal(await scopeOf(base + "/auth/login"), "openid profile");
    assert.equal(await scopeOf(base + "/auth/login?admin=1"), "openid profile email");
  });
  await withApp({}, async (base) => {
    assert.equal(await scopeOf(base + "/auth/login?admin=1"), "openid profile");
  });
});

test("an admin session counts only while ADMIN_GOOGLE_EMAIL names the same address", async () => {
  const r = fakeRes();
  new Sessions(new Signer(SECRET), false).start(r, "sub-1", "Owner", "owner@example.com");
  const cookie = r.cookies();
  await withApp({ ADMIN_GOOGLE_EMAIL: "owner@example.com" }, async (base) => {
    const me = (await (await fetch(base + "/api/me", { headers: { cookie } })).json()) as { user: { admin: boolean } };
    assert.equal(me.user.admin, true);
  });
  for (const env of [{}, { ADMIN_GOOGLE_EMAIL: "new-owner@example.com" }]) {
    await withApp(env, async (base) => {
      const me = (await (await fetch(base + "/api/me", { headers: { cookie } })).json()) as { user: { admin: boolean } };
      assert.equal(me.user.admin, false);
    });
  }
});
