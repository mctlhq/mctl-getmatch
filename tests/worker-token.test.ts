import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseToken, WorkerTokenKeeper, type RenewFetch } from "../src/feed/worker-token.ts";

const DAY = 86_400;
const T0 = 1_800_000_000;

function jwt(claims: Record<string, unknown>): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "ES256" })}.${b(claims)}.sig`;
}
const tok = (iat: number, origIat = iat, jti = "J1") => jwt({ iat, exp: iat + 30 * DAY, orig_iat: origIat, jti });

function fakeFetch(reply: (auth: string) => { status: number; body: string }) {
  const calls: Array<{ url: string; auth: string }> = [];
  const fn: RenewFetch = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization! });
    const r = reply(init.headers.authorization!);
    return { ok: r.status < 300, status: r.status, text: async () => r.body };
  };
  return { fn, calls };
}

const dir = () => mkdtemp(join(tmpdir(), "gm-tok-"));

test("parseToken reads exp, iat, orig_iat and jti; junk is null", () => {
  const t = parseToken(tok(T0, T0 - DAY))!;
  assert.equal(t.exp, T0 + 30 * DAY);
  assert.equal(t.origIat, T0 - DAY);
  assert.equal(t.jti, "J1");
  assert.equal(parseToken("not-a-jwt"), null);
  assert.equal(parseToken(jwt({ iat: T0 })), null, "no exp");
  assert.equal(parseToken(""), null);
});

test("no renewal while more than a third of the lifetime is left", async () => {
  const f = fakeFetch(() => ({ status: 200, body: JSON.stringify({ worker_token: tok(T0 + 15 * DAY, T0) }) }));
  const k = new WorkerTokenKeeper({ seed: tok(T0), stateDir: null, mcpUrl: "https://tg.example/mcp", fetch: f.fn });
  await k.check(T0 + 15 * DAY);
  assert.equal(f.calls.length, 0);
});

test("renews in the last third, saves the new token 0600 and uses it", async () => {
  const d = await dir();
  const seed = tok(T0);
  const fresh = tok(T0 + 21 * DAY, T0);
  const f = fakeFetch(() => ({ status: 200, body: JSON.stringify({ worker_token: fresh }) }));
  const k = new WorkerTokenKeeper({ seed, stateDir: d, mcpUrl: "https://tg.example/mcp", fetch: f.fn });
  await k.check(T0 + 21 * DAY);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.url, "https://tg.example/api/mcp/worker-token/renew");
  assert.equal(f.calls[0]!.auth, `Bearer ${seed}`);
  assert.equal(k.token(), fresh);
  assert.equal((await readFile(join(d, "tg-worker-token"), "utf8")).trim(), fresh);
  assert.equal((await stat(join(d, "tg-worker-token"))).mode & 0o777, 0o600);
  assert.equal(k.status().lastError, null);

  // A restart picks the saved renewal over the older seed of the same chain.
  const k2 = new WorkerTokenKeeper({ seed, stateDir: d, mcpUrl: "https://tg.example/mcp", fetch: f.fn });
  await k2.load();
  assert.equal(k2.token(), fresh);
});

test("a human re-mint in the seed beats a later-expiring renewal of the old chain", async () => {
  const d = await dir();
  await writeFile(join(d, "tg-worker-token"), tok(T0 + 25 * DAY, T0) + "\n");
  const remint = tok(T0 + 5 * DAY, T0 + 5 * DAY, "J2");
  const k = new WorkerTokenKeeper({ seed: remint, stateDir: d, mcpUrl: "https://tg.example/mcp" });
  await k.load();
  assert.equal(k.token(), remint);
});

test("a failed renewal keeps the current token and reports it", async () => {
  const seed = tok(T0);
  for (const reply of [
    { status: 403, body: '{"error":"renewal window exhausted"}' },
    { status: 200, body: "{}" },
    { status: 200, body: JSON.stringify({ worker_token: tok(T0 - DAY) }) },
  ]) {
    const f = fakeFetch(() => reply);
    const k = new WorkerTokenKeeper({ seed, stateDir: null, mcpUrl: "https://tg.example/mcp", fetch: f.fn });
    await k.check(T0 + 25 * DAY);
    assert.equal(k.token(), seed, reply.body);
    assert.ok(k.status().lastError, reply.body);
    assert.doesNotMatch(k.status().lastError!, new RegExp(seed.split(".")[1]!), "the token never lands in the error");
  }
});

test("an expired token is not sent for renewal", async () => {
  const f = fakeFetch(() => ({ status: 200, body: "{}" }));
  const k = new WorkerTokenKeeper({ seed: tok(T0), stateDir: null, mcpUrl: "https://tg.example/mcp", fetch: f.fn });
  await k.check(T0 + 31 * DAY);
  assert.equal(f.calls.length, 0);
  assert.match(k.status().lastError!, /expired/);
});

test("a renewal that cannot be saved is still used, and reported", async () => {
  // A state dir under a regular file cannot be created, even by root.
  const d = await dir();
  await writeFile(join(d, "file"), "x");
  const fresh = tok(T0 + 21 * DAY, T0);
  const f = fakeFetch(() => ({ status: 200, body: JSON.stringify({ worker_token: fresh }) }));
  const k = new WorkerTokenKeeper({ seed: tok(T0), stateDir: join(d, "file", "state"), mcpUrl: "https://tg.example/mcp", fetch: f.fn });
  await k.check(T0 + 21 * DAY);
  assert.equal(k.token(), fresh);
  assert.match(k.status().lastError ?? "", /cannot save/);
});

test("an opaque seed is still sent, and an unreadable state file is not a renewal failure", async () => {
  const k = new WorkerTokenKeeper({ seed: "opaque-token", stateDir: null, mcpUrl: "https://tg.example/mcp" });
  assert.equal(k.token(), "opaque-token");
  const d = await dir();
  await writeFile(join(d, "tg-worker-token"), "garbage");
  const k2 = new WorkerTokenKeeper({ seed: tok(T0), stateDir: d, mcpUrl: "https://tg.example/mcp" });
  await k2.load();
  assert.equal(k2.token(), tok(T0));
  assert.equal(k2.status().lastError, null);
  assert.equal(k2.status().stateUnreadable, true);
});

test("renewal cannot recreate an offline volume", async () => {
  const d = await dir();
  const fresh = tok(T0 + 21 * DAY, T0);
  const f = fakeFetch(() => ({ status: 200, body: JSON.stringify({ worker_token: fresh }) }));
  const k = new WorkerTokenKeeper({ seed: tok(T0), stateDir: d, mcpUrl: "https://tg.example/mcp", fetch: f.fn });
  await k.load();
  await rename(d, d + "-offline");
  await k.check(T0 + 21 * DAY);
  assert.match(k.status().lastError ?? "", /cannot save/);
  await assert.rejects(stat(d), { code: "ENOENT" });
});
