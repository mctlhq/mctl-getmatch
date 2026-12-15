import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const PRIMARY = "jb.example.test";
const ALIAS = "gm.example.test";
const KEYS = ["SESSION_SECRET", "DEV_LOGIN", "PUBLIC_URL", "ALIAS_HOSTS", "REDIRECT_HOSTS"];

let server: Server;
let port = 0;

before(async () => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-00";
  process.env.DEV_LOGIN = "1";
  process.env.PUBLIC_URL = `https://${PRIMARY}`;
  process.env.ALIAS_HOSTS = ` ${ALIAS.toUpperCase()} , `;
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  server = createServer(createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
after(async () => {
  for (const k of KEYS) delete process.env[k];
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }
const call = (method: string, path: string, host: string, origin?: string): Promise<Res> =>
  new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host, "content-type": "application/json" };
    if (origin) headers.origin = origin;
    const rq = request({ host: "127.0.0.1", port, path, method, headers }, (r) => {
      let body = "";
      r.on("data", (c) => (body += c));
      r.on("end", () => resolve({ status: r.statusCode!, headers: r.headers, body }));
    });
    rq.on("error", reject);
    rq.end(method === "POST" || method === "DELETE" ? "{}" : undefined);
  });

// Every endpoint that compares the Origin header. A new guard must be added here.
const GUARDED: Array<[string, string]> = [
  ["POST", "/api/edit"],
  ["POST", "/agui"],
  ["POST", "/api/match"],
  ["POST", "/auth/logout"],
  ["POST", "/api/shares"],
  ["DELETE", "/api/shares/abc"],
  ["POST", "/api/shares/abc/copy"],
];

for (const [method, path] of GUARDED) {
  test(`${method} ${path}: alias origin passes the origin guard, primary too, foreign and wrong scheme do not`, async () => {
    assert.notEqual((await call(method, path, ALIAS, `https://${ALIAS}`)).status, 403, "alias origin");
    assert.notEqual((await call(method, path, PRIMARY, `https://${PRIMARY}`)).status, 403, "primary origin");
    assert.equal((await call(method, path, ALIAS, "https://evil.example.test")).status, 403, "foreign origin");
    assert.equal((await call(method, path, ALIAS, `http://${ALIAS}`)).status, 403, "alias on the wrong scheme");
    assert.equal((await call(method, path, ALIAS)).status, 403, "no origin");
    // The Origin must be the host the request went to: an alias page cannot drive the primary, nor the reverse.
    assert.equal((await call(method, path, PRIMARY, `https://${ALIAS}`)).status, 403, "alias origin sent to the primary host");
    assert.equal((await call(method, path, ALIAS, `https://${PRIMARY}`)).status, 403, "primary origin sent to an alias host");
    assert.equal((await call(method, path, "other.example.test", `https://${PRIMARY}`)).status, 403, "primary origin sent to an unlisted host");
    assert.notEqual((await call(method, path, `${ALIAS}:443`, `https://${ALIAS}`)).status, 403, "explicit default port in Host, none in Origin");
    assert.equal((await call(method, path, `unlisted.example.test@${PRIMARY}`, `https://${PRIMARY}`)).status, 403, "userinfo in Host");
    assert.equal((await call(method, path, `${PRIMARY}/x`, `https://${PRIMARY}`)).status, 403, "path in Host");
    assert.notEqual((await call(method, path, `${PRIMARY.toUpperCase()}:443`, `https://${PRIMARY}`)).status, 403, "upper-case Host with the default port");
  });
}

test("X-Robots-Tag: noindex only on alias hosts, never on the primary or /healthz", async () => {
  assert.equal((await call("GET", "/", ALIAS)).headers["x-robots-tag"], "noindex");
  assert.equal((await call("GET", "/api/me", ALIAS)).headers["x-robots-tag"], "noindex");
  assert.equal((await call("GET", "/", PRIMARY)).headers["x-robots-tag"], undefined);
  const health = await call("GET", "/healthz", ALIAS);
  assert.equal(health.status, 200);
  assert.equal(health.headers["x-robots-tag"], undefined);
});

test("an alias host is served, not redirected, and its page canonical points at PUBLIC_URL", async () => {
  const r = await call("GET", "/", ALIAS);
  assert.equal(r.status, 200);
  assert.equal(r.headers.location, undefined);
  assert.ok(r.body.includes(`<link rel="canonical" href="https://${PRIMARY}/">`));
  assert.ok(r.body.includes(`<meta property="og:url" content="https://${PRIMARY}/">`));
  assert.ok(!r.body.includes(ALIAS), "no alias host leaks into the page");
});

test("ALIAS_HOSTS validation: the PUBLIC_URL host and REDIRECT_HOSTS entries are refused at startup", () => {
  const saved = { ...process.env };
  try {
    process.env.ALIAS_HOSTS = `${PRIMARY.toUpperCase()}`;
    assert.throws(() => loadConfig(), /ALIAS_HOSTS must not contain the PUBLIC_URL host/);
    process.env.ALIAS_HOSTS = `${ALIAS}, other.example.test`;
    process.env.REDIRECT_HOSTS = "Other.example.test";
    assert.throws(() => loadConfig(), /ALIAS_HOSTS must not overlap REDIRECT_HOSTS/);
    delete process.env.REDIRECT_HOSTS;
    assert.deepEqual(loadConfig().aliasHosts, [ALIAS, "other.example.test"]);
    delete process.env.ALIAS_HOSTS;
    assert.deepEqual(loadConfig().aliasHosts, []);
  } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

for (const path of ["/auth/login?next=%2Fshare", "/auth/dev-login?next=%2Fshare"]) {
  test(`${path.split("?")[0]} on an alias host sends the visitor to the primary host`, async () => {
    const r = await call("GET", path, ALIAS);
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, `https://${PRIMARY}${path}`);
    // On the primary it is not bounced: dev-login starts a session there.
    const onPrimary = await call("GET", "/auth/dev-login", PRIMARY);
    assert.equal(onPrimary.status, 302);
    assert.equal(onPrimary.headers.location, "/");
  });
}

test("ALIAS_HOSTS entries with a scheme, port or path are a startup error", () => {
  for (const bad of ["https://gm.example.test", "gm.example.test:443", "gm.example.test/x"]) {
    process.env.ALIAS_HOSTS = bad;
    assert.throws(() => loadConfig(), /bare host names/, bad);
  }
  process.env.ALIAS_HOSTS = ALIAS;
});

test("a non-default PUBLIC_URL port: the alias Origin must carry the same port as the Host", async () => {
  const saved = { ...process.env };
  process.env.PUBLIC_URL = `https://${PRIMARY}:8443`;
  process.env.ALIAS_HOSTS = ALIAS;
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  const srv = createServer(createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const prt = (srv.address() as { port: number }).port;
  const post = (host: string, origin: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const rq = request({ host: "127.0.0.1", port: prt, path: "/api/match", method: "POST", headers: { host, origin, "content-type": "application/json" } }, (r) => { r.resume(); r.on("end", () => resolve(r.statusCode!)); });
      rq.on("error", reject);
      rq.end("{}");
    });
  try {
    assert.notEqual(await post(`${ALIAS}:8443`, `https://${ALIAS}:8443`), 403, "alias with port");
    assert.equal(await post(`${ALIAS}:8443`, `https://${ALIAS}`), 403, "alias origin without the port");
    assert.notEqual(await post(`${PRIMARY}:8443`, `https://${PRIMARY}:8443`), 403, "primary with port");
    assert.equal(await post(PRIMARY, `https://${PRIMARY}`), 403, "primary on the default port when PUBLIC_URL uses 8443");
    assert.equal(await post(`${ALIAS}:9999`, `https://${ALIAS}:9999`), 403, "alias on a port PUBLIC_URL does not use");
  } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("REDIRECT_HOSTS keep matching on any port, and a bracketed IPv6 primary passes the origin guard", async () => {
  const saved = { ...process.env };
  process.env.PUBLIC_URL = "http://[::1]:8080";
  process.env.ALIAS_HOSTS = ALIAS;
  process.env.REDIRECT_HOSTS = "old.example.test";
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  const srv = createServer(createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const prt = (srv.address() as { port: number }).port;
  const send = (method: string, path: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> =>
    new Promise((resolve, reject) => {
      const rq = request({ host: "127.0.0.1", port: prt, path, method, headers: { ...headers, "content-type": "application/json" } }, (r) => { r.resume(); r.on("end", () => resolve({ status: r.statusCode!, location: r.headers.location })); });
      rq.on("error", reject);
      rq.end(method === "POST" ? "{}" : undefined);
    });
  try {
    for (const host of ["old.example.test", "old.example.test:80", "OLD.example.test:9999"]) {
      const r = await send("GET", "/x?y=1", { host });
      assert.equal(r.status, 308, host);
      assert.equal(r.location, "http://[::1]:8080/x?y=1", host);
    }
    assert.notEqual((await send("POST", "/auth/logout", { host: "[::1]:8080", origin: "http://[::1]:8080" })).status, 403, "bracketed IPv6 primary");
    assert.equal((await send("POST", "/auth/logout", { host: "[::1]:8080", origin: "http://[::1]:9090" })).status, 403, "IPv6 with another port in Origin");
  } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
