import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { CALLBACK_ERROR_OPENAI, EVENT_NAME, EventsHub, parseFilter } from "../src/events/hub.ts";
import { checkCallbackUrl, decodeSecret, isPublicAddress, makePublicLookup, sign, withDeadline, verifyCallback, type WebhookSender } from "../src/events/webhook.ts";
import type { FeedSnapshot } from "../src/feed/store.ts";
import type { Vacancy } from "../src/feed/parse.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");
const NOW = Date.parse("2026-11-29T12:00:00Z");

function vac(id: number, over: Partial<Vacancy> = {}): Vacancy {
  const date = new Date(NOW - 3600_000).toISOString();
  return {
    id, date, title: `Role ${id}`, company: "Acme", salaryMin: 5000, salaryMax: 7000, currency: "EUR", location: "Белград",
    places: ["Белград"], countries: ["Сербия"], format: "remote", relocation: false, stack: ["Go", "Kubernetes"], english: "B2",
    tasks: "Build the platform. ".repeat(20), about: "We make things. ".repeat(20), reposts: 0, firstPosted: date, deadline: null, campaign: false,
    ...over,
  };
}
const snap = (vacancies: Vacancy[], status: FeedSnapshot["status"] = "ok") =>
  ({ status, vacancies, fetchedAt: new Date(NOW).toISOString(), lastAttemptAt: null, other: {} }) as unknown as FeedSnapshot;

/** A callback that echoes challenges and records deliveries. */
function receiver(opts: { echo?: boolean; status?: number } = {}) {
  const got: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const send: WebhookSender = async (url, headers, body) => {
    const parsed = JSON.parse(body);
    got.push({ url, headers, body: parsed });
    if (parsed.type === "verification") {
      return { status: 200, body: JSON.stringify({ challenge: opts.echo === false ? "wrong" : parsed.challenge }) };
    }
    return { status: opts.status ?? 204, body: "" };
  };
  return { got, send, deliveries: () => got.filter((g) => g.body.type !== "verification") };
}

const sub = (args: Record<string, unknown> = {}, url = "https://hooks.example.com/mcp") => ({
  name: EVENT_NAME,
  arguments: args,
  delivery: { mode: "webhook", url, secret: SECRET },
});

test("Standard Webhooks signature matches the spec's reference vector", () => {
  const key = decodeSecret("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw")!;
  assert.equal(sign(key, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}'), "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  assert.equal(decodeSecret("whsec_" + Buffer.alloc(8).toString("base64")), null, "too short");
  assert.equal(decodeSecret("nope"), null);
});

test("callback urls: only public https hosts", () => {
  checkCallbackUrl("https://chatgpt.com/backend-api/mcp/events/abc");
  for (const bad of ["http://example.com/x", "https://127.0.0.1/x", "https://[::1]/x", "https://localhost/x", "https://example.com:8443/x", "https://u:p@example.com/x", "https://intranet/x", "https://svc.internal/x"]) {
    assert.throws(() => checkCallbackUrl(bad), bad);
  }
  for (const a of ["10.1.2.3", "100.64.0.1", "169.254.169.254", "172.20.0.1", "192.168.1.1", "127.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0"]) {
    assert.equal(isPublicAddress(a), false, a);
  }
  for (const a of ["1.1.1.1", "104.18.0.1", "2606:4700::1111"]) assert.equal(isPublicAddress(a), true, a);
});

test("the connection's own lookup refuses a name with any non-public address", async () => {
  const lookupWith = (addrs: string[]) =>
    new Promise<{ err: any; address: string }>((res) =>
      makePublicLookup((_h, _o, cb) => cb(null, addrs.map((a) => ({ address: a, family: a.includes(":") ? 6 : 4 }))))("h.example.com", {}, (err: any, address: any) => res({ err, address })),
    );
  assert.equal((await lookupWith(["93.184.216.34"])).address, "93.184.216.34");
  assert.equal((await lookupWith(["93.184.216.34", "10.0.0.5"])).err?.code, "ENOTPUBLIC", "one private answer is enough to refuse");
  assert.equal((await lookupWith(["169.254.169.254"])).err?.code, "ENOTPUBLIC");
  assert.equal((await lookupWith([])).err?.code, "ENOTPUBLIC");
});

test("a callback that never answers cannot hold a subscribe open", async () => {
  const hang: WebhookSender = () => new Promise(() => undefined);
  const t0 = Date.now();
  assert.equal(await verifyCallback(hang, "https://h.example.com/x", decodeSecret(SECRET)!, "s", 50), "timeout");
  assert.ok(Date.now() - t0 < 1000);
  await assert.rejects(withDeadline(new Promise(() => undefined), 20), /timed out/);
});

test("failed verifications are capped per domain and globally; a verified host is never blocked by others", async () => {
  let echo = false;
  const send: WebhookSender = async (_u, _h, body) => {
    const p = JSON.parse(body);
    return { status: 200, body: JSON.stringify({ challenge: echo ? p.challenge : "wrong" }) };
  };
  let now = NOW;
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send, now: () => now });
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) await hub.subscribe(sub({ query: `q${i}` }, "https://relay.example.com/x")).catch((e) => codes.push(e.code));
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(CALLBACK_ERROR_OPENAI));
  assert.deepEqual(codes.slice(10), [-32000, -32000], "after 10 failures the server stops posting to that domain");
  const rotated = await hub.subscribe(sub({ query: "z" }, "https://a99.relay.example.com/x")).catch((e) => e.code);
  assert.equal(rotated, -32000, "a new subdomain of the same domain shares the budget");

  echo = true;
  for (let i = 0; i < 30; i++) await hub.subscribe(sub({ query: `ok${i}` }, `https://u${i}.chatgpt.example/cb`));
  assert.equal(hub.status().subscriptions, 30, "successes cost nothing: many users of one receiver domain all subscribe");

  echo = false;
  for (let d = 0; d < 20; d++) for (let i = 0; i < 10; i++) await hub.subscribe(sub({ query: `f${i}` }, `https://x.junk${d}.example/x`)).catch(() => undefined);
  const fresh = await hub.subscribe(sub({}, "https://new.other.example/x")).catch((e) => e.code);
  assert.equal(fresh, -32000, "past the global failure count, unknown domains wait");
  echo = true;
  const known = await hub.subscribe(sub({ query: "known" }, "https://u5.chatgpt.example/cb"));
  assert.ok(known.id, "a host that verified before is still served");
  now += 3_600_001;
  assert.ok((await hub.subscribe(sub({ query: "later" }, "https://new.other.example/x"))).id, "the window rolls over");
});

test("concurrent subscribes cannot get past the verification bounds", async () => {
  let posts = 0;
  const waiting: Array<() => void> = [];
  const send: WebhookSender = (_u, _h, body) => {
    posts++;
    const p = JSON.parse(body);
    return new Promise((res) => waiting.push(() => res({ status: 200, body: JSON.stringify({ challenge: p.challenge + "x" }) })));
  };
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send, now: () => NOW });
  const all = Array.from({ length: 40 }, (_, i) => hub.subscribe(sub({ query: `c${i}` }, "https://victim.example/x")).catch((e) => e.code));
  await new Promise((r) => setImmediate(r));
  assert.equal(posts, 5, "at most 5 verifications in flight per domain");
  waiting.splice(0).forEach((f) => f());
  await Promise.all(all);
  assert.equal(posts, 5, "the rest were refused, not queued");
});

test("trust is per verified host: junk elsewhere cannot lock it out, a shared suffix is not trusted", async () => {
  let echo = true;
  let posts = 0;
  const send: WebhookSender = async (_u, _h, body) => {
    posts++;
    const p = JSON.parse(body);
    return { status: 200, body: JSON.stringify({ challenge: echo ? p.challenge : "wrong" }) };
  };
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send, now: () => NOW });
  await hub.subscribe(sub({}, "https://attacker.shared.example/cb"));
  echo = false;
  // the verified host's neighbour on the same suffix gets the unknown-domain budget
  posts = 0;
  for (let i = 0; i < 20; i++) await hub.subscribe(sub({ query: `v${i}` }, "https://victim.shared.example/x")).catch(() => undefined);
  assert.equal(posts, 10, "a verified tenant does not open the whole suffix");
  // the verified host itself is still served, and has a cap too
  echo = true;
  assert.ok((await hub.subscribe(sub({ query: "again" }, "https://attacker.shared.example/cb"))).id, "junk on the suffix does not lock out the verified host");
  echo = false;
  posts = 0;
  for (let i = 0; i < 120; i++) await hub.subscribe(sub({ query: `k${i}` }, "https://attacker.shared.example/cb")).catch(() => undefined);
  assert.equal(posts, 100, "a known host has a failure cap of its own");
});

test("verification: the callback must echo the challenge, signed", async () => {
  const r = receiver();
  assert.equal(await verifyCallback(r.send, "https://hooks.example.com/x", decodeSecret(SECRET)!, "sub_1"), null);
  const v = r.got[0]!;
  assert.equal(v.body.type, "verification");
  const expect = "v1," + createHmac("sha256", decodeSecret(SECRET)!).update(`${v.headers["webhook-id"]}.${v.headers["webhook-timestamp"]}.${JSON.stringify(v.body)}`).digest("base64");
  assert.equal(v.headers["webhook-signature"], expect);
  assert.equal(v.headers["x-mcp-subscription-id"], "sub_1");
  assert.equal(await verifyCallback(receiver({ echo: false }).send, "https://h.example.com/x", decodeSecret(SECRET)!, "s"), "challenge_failed");
  const redirect: WebhookSender = async () => ({ status: 302, body: "" });
  assert.equal(await verifyCallback(redirect, "https://h.example.com/x", decodeSecret(SECRET)!, "s"), "redirect");
});

test("subscribe verifies, is idempotent, and an unverified callback gets the callback error", async () => {
  const r = receiver();
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send: r.send, now: () => NOW });
  const a = await hub.subscribe(sub({ stack: ["Kubernetes", "Go"] }));
  const b = await hub.subscribe(sub({ stack: ["Go", "Kubernetes"] }));
  assert.equal(a.id, b.id, "same filters in another order are the same subscription");
  assert.equal(r.got.length, 1, "a repeat with the same secret is not verified again");
  assert.equal(hub.status().subscriptions, 1);
  assert.equal(Date.parse(a.refreshBefore), NOW + 7 * 86_400_000);
  assert.equal(a.cursor, null);

  const bad = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send: receiver({ echo: false }).send, now: () => NOW });
  await assert.rejects(bad.subscribe(sub()), (e: any) => e.code === CALLBACK_ERROR_OPENAI && e.data.reason === "challenge_failed");
  await assert.rejects(bad.subscribe(sub(), "sep"), (e: any) => e.code === -32027);
  assert.equal(bad.status().subscriptions, 0);

  await assert.rejects(hub.subscribe({ ...sub(), name: "other" }), (e: any) => e.code === -32602);
  await assert.rejects(hub.subscribe({ ...sub(), delivery: { mode: "push" } }), (e: any) => e.code === -32602);
  await assert.rejects(hub.subscribe(sub({ salary: 1 })), (e: any) => e.code === -32602);
  await assert.rejects(hub.subscribe(sub({}, "https://10.0.0.1/x")), (e: any) => e.code === -32602);

  assert.deepEqual(await hub.unsubscribe({ name: EVENT_NAME, arguments: { stack: ["Go", "Kubernetes"] }, delivery: { mode: "webhook", url: "https://hooks.example.com/mcp" } }), { resultType: "complete" });
  assert.equal(hub.status().subscriptions, 0);
});

test("only roles new since the last look are delivered, to matching subscriptions, signed", async () => {
  const r = receiver();
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send: r.send, now: () => NOW });
  await hub.subscribe(sub({ stack: ["Go"], location: "Serbia" }));
  await hub.subscribe(sub({ stack: ["Rust"] }, "https://other.example.com/cb"));
  hub.onSnapshot(snap([vac(1)])); // first look: baseline only
  hub.onSnapshot(snap([], "unavailable")); // unreadable: nothing
  hub.onSnapshot(snap([vac(1), vac(2), vac(3, { stack: ["Python"] })]));
  await new Promise((res) => setImmediate(res));
  const d = r.deliveries();
  assert.deepEqual(d.map((x) => x.body.data.id), [2], "role 1 was already there; role 3 does not match; Rust has no match");
  const e = d[0]!;
  assert.equal(e.url, "https://hooks.example.com/mcp");
  assert.equal(e.body.name, EVENT_NAME);
  assert.equal(e.headers["webhook-id"], e.body.eventId);
  assert.equal(e.body.data.salary, "5,000–7,000 EUR/month");
  assert.ok(!("tasksExcerpt" in e.body.data) && !("aboutExcerpt" in e.body.data), "posted prose is not republished");
  assert.ok(!JSON.stringify(e.body).includes("Build the platform"), "nor any part of it");
  const expect = "v1," + createHmac("sha256", decodeSecret(SECRET)!).update(`${e.headers["webhook-id"]}.${e.headers["webhook-timestamp"]}.${JSON.stringify(e.body)}`).digest("base64");
  assert.equal(e.headers["webhook-signature"], expect);
  hub.onSnapshot(snap([vac(1), vac(2), vac(3)]));
  await new Promise((res) => setImmediate(res));
  assert.equal(r.deliveries().length, 1, "a role is announced once");
});

test("failed deliveries retry with the same eventId; 410 ends the subscription", async () => {
  let status = 503;
  const got: any[] = [];
  const send: WebhookSender = async (_u, headers, body) => {
    const p = JSON.parse(body);
    if (p.type === "verification") return { status: 200, body: JSON.stringify({ challenge: p.challenge }) };
    got.push(headers["webhook-id"]);
    return { status, body: "" };
  };
  const later: Array<() => void> = [];
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send, now: () => NOW, schedule: (fn) => later.push(fn) });
  await hub.subscribe(sub());
  hub.onSnapshot(snap([]));
  hub.onSnapshot(snap([vac(5)]));
  await new Promise((res) => setImmediate(res));
  assert.equal(later.length, 1, "a 503 is retried");
  await hub.subscribe(sub()); // same subscription refreshed before the scheduled retry
  status = 410;
  later.shift()!();
  await new Promise((res) => setImmediate(res));
  assert.equal(got.length, 2);
  assert.equal(got[0], got[1], "same eventId on retry");
  assert.equal(later.length, 0, "410 is not retried");
  assert.equal(hub.status().subscriptions, 0, "410 removes the subscription");
});

test("a twin subscribe that verifies later keeps the retry already scheduled", async () => {
  let status = 503;
  const got: string[] = [];
  const challenges: Array<() => void> = [];
  const send: WebhookSender = (_u, headers, body) => {
    const p = JSON.parse(body);
    if (p.type === "verification") {
      return new Promise((resolve) => challenges.push(() => resolve({ status: 200, body: JSON.stringify({ challenge: p.challenge }) })));
    }
    got.push(headers["webhook-id"]);
    return Promise.resolve({ status, body: "" });
  };
  const later: Array<() => void> = [];
  const hub = new EventsHub({ stateDir: null, publicUrl: "https://gm.example", send, now: () => NOW, schedule: (fn) => later.push(fn) });
  // Same callback, filters and secret: neither request sees the other yet.
  const first = hub.subscribe(sub());
  const second = hub.subscribe(sub());
  assert.equal(challenges.length, 2, "both are verifying");
  challenges[0]();
  await first;
  hub.onSnapshot(snap([]));
  hub.onSnapshot(snap([vac(5)]));
  await new Promise((res) => setImmediate(res));
  assert.equal(later.length, 1, "a 503 is retried");
  challenges[1]();
  await second;
  status = 200;
  later.shift()!();
  await new Promise((res) => setImmediate(res));
  assert.equal(got.length, 2, "the retry is sent after the twin commits");
  assert.equal(got[0], got[1], "same eventId on retry");
  assert.equal(hub.status().subscriptions, 1);
  assert.equal(hub.status().delivered, 1);
});

test("subscriptions and the seen set survive a restart; the file is 0600", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-ev-"));
  const r = receiver();
  const hub = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: r.send, now: () => NOW });
  await hub.subscribe(sub());
  hub.onSnapshot(snap([vac(1)]));
  await hub.flush();
  assert.equal((await stat(join(dir, "event-subscriptions.json"))).mode & 0o777, 0o600);
  const again = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: r.send, now: () => NOW });
  await again.load();
  assert.equal(again.status().subscriptions, 1);
  again.onSnapshot(snap([vac(1), vac(2)]));
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(r.deliveries().map((x) => x.body.data.id), [2], "role 1 is not re-announced after a restart");
  await again.flush(); // A restart fences the old writer before reloading.
  const expired = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: r.send, now: () => NOW + 8 * 86_400_000 });
  await expired.load();
  assert.equal(expired.status().subscriptions, 0, "past refreshBefore is gone");
  assert.ok(!(await readFile(join(dir, "event-subscriptions.json"), "utf8")).includes("profile"));
});

test("parseFilter keeps only known keys and normalises the stack", () => {
  assert.deepEqual(parseFilter({ stack: ["Go", " Go", "Rust"], location: " Кипр " }), { stack: ["Go", "Rust"], location: "Кипр" });
  assert.throws(() => parseFilter({ profile: "my resume" }));
});

async function rpc(base: string, method: string, params: Record<string, unknown> = {}) {
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
  const r = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
  });
  return (await r.json()) as { result?: any; error?: { code: number; message: string } };
}

test("the MCP endpoint advertises events both ways and answers events/list and subscribe", async () => {
  const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await feed.refresh();
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  process.env.PUBLIC_URL = base;
  srv.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null }));
  try {
    const caps = (await rpc(base, "server/discover")).result.capabilities;
    assert.deepEqual(caps.events, {}, "OpenAI dialect: capabilities.events");
    assert.ok(caps.extensions?.["io.modelcontextprotocol/events"], "SEP-3415: extension");
    const list = (await rpc(base, "events/list")).result;
    assert.equal(list.events[0].name, EVENT_NAME);
    assert.deepEqual(list.events[0].delivery, ["webhook"]);
    const bad = await rpc(base, "events/subscribe", { name: EVENT_NAME, arguments: {}, delivery: { mode: "webhook", url: "http://x.example.com/", secret: SECRET } });
    assert.equal(bad.error?.code, -32602);
    assert.match(bad.error?.message ?? "", /https/);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("an archived role is never announced, and stays seen when it comes back unknown after a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-ev-"));
  const r = receiver();
  const hub = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: r.send, now: () => NOW });
  await hub.subscribe(sub());
  hub.onSnapshot(snap([]));
  hub.onSnapshot(snap([vac(1), vac(2, { listing: "closed" })]));
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(r.deliveries().map((x) => x.body.data.id), [1], "the archived role is not announced");
  hub.onSnapshot(snap([vac(1, { listing: "closed" }), vac(2, { listing: "closed" })]));
  await hub.flush();
  // A restart: the listing cache is gone, so both are unknown again.
  const again = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: r.send, now: () => NOW });
  await again.load();
  again.onSnapshot(snap([vac(1, { listing: "unknown" }), vac(2, { listing: "unknown" })]));
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(r.deliveries().map((x) => x.body.data.id), [1], "neither is announced again");
});

test("invalid file state cannot reset subscriptions or the seen baseline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-events-"));
  const path = join(dir, "event-subscriptions.json");
  await writeFile(path, "{}");
  const hub = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: receiver().send });
  await hub.load();
  assert.equal(hub.status().stateUnreadable, true);
  assert.equal(hub.status().subscriptions, null);
  await assert.rejects(hub.subscribe(sub()), /unavailable/);
  await assert.rejects(hub.unsubscribe(sub()), /unavailable/);
  hub.onSnapshot(snap([vac(1)]));
  await hub.flush();
  assert.equal(await readFile(path, "utf8"), "{}");
});

test("what subscribe() saves always loads again, whatever the clock did", async () => {
  const load = async (dir: string, now: number) => {
    const hub = new EventsHub({ stateDir: dir, publicUrl: "https://gm.example", send: receiver().send, now: () => now });
    await hub.load();
    return hub.status();
  };
  const shortest = { ...sub(), ttlMs: 3_600_000 };
  // A clock that moves between two readings inside one subscribe().
  const ticking = await mkdtemp(join(tmpdir(), "gm-events-"));
  let tick = NOW;
  await new EventsHub({ stateDir: ticking, publicUrl: "https://gm.example", send: receiver().send, now: () => tick++ }).subscribe(shortest);
  assert.deepEqual(await load(ticking, tick), { subscriptions: 1, delivered: 0, failed: 0, dropped: 0, stateUnreadable: false });
  // A clock that steps back between the first subscribe and a refresh.
  const stepped = await mkdtemp(join(tmpdir(), "gm-events-"));
  let clock = NOW;
  const hub = new EventsHub({ stateDir: stepped, publicUrl: "https://gm.example", send: receiver().send, now: () => clock });
  await hub.subscribe(sub());
  clock = NOW - 5_000;
  await hub.subscribe(shortest);
  assert.deepEqual(await load(stepped, clock), { subscriptions: 1, delivered: 0, failed: 0, dropped: 0, stateUnreadable: false });
  const saved = JSON.parse(await readFile(join(stepped, "event-subscriptions.json"), "utf8")).subscriptions[0];
  assert.ok(Date.parse(saved.createdAt) + 3_600_000 <= saved.refreshBefore, "the expiry is at least the shortest TTL after createdAt");
});

test("a subscription saved by an earlier release still loads after the upgrade", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-events-"));
  const path = join(dir, "event-subscriptions.json");
  const options = { stateDir: dir, publicUrl: "https://gm.example", send: receiver().send, now: () => NOW };
  await new EventsHub(options).subscribe({ ...sub(), ttlMs: 3_600_000 });
  const state = JSON.parse(await readFile(path, "utf8"));
  // Earlier releases read the clock for the expiry first and for createdAt a millisecond later.
  state.subscriptions[0].createdAt = new Date(NOW + 1).toISOString();
  assert.equal(state.subscriptions[0].refreshBefore, NOW + 3_600_000);
  await writeFile(path, JSON.stringify(state));
  const hub = new EventsHub(options);
  await hub.load();
  assert.deepEqual(hub.status(), { subscriptions: 1, delivered: 0, failed: 0, dropped: 0, stateUnreadable: false });
});

test("a damaged time or counter is unreadable state, never an expired subscription", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-events-"));
  const path = join(dir, "event-subscriptions.json");
  const options = { stateDir: dir, publicUrl: "https://gm.example", send: receiver().send, now: () => NOW };
  await new EventsHub(options).subscribe(sub());
  const good = JSON.parse(await readFile(path, "utf8"));
  const createdAt: string = good.subscriptions[0].createdAt;
  const created = Date.parse(createdAt);
  const withField = (field: string, value: unknown) => {
    const state = structuredClone(good);
    state.subscriptions[0][field] = value;
    return JSON.stringify(state);
  };
  // The window a writer can produce, edges included. Earlier releases
  // read the clock twice, so their shortest expiry can sit just under one hour.
  for (const edge of [good.subscriptions[0].refreshBefore, created + 3_600_000, created + 3_599_999, created + 3_540_000, NOW + 31 * 86_400_000]) {
    assert.doesNotThrow(() => EventsHub.validateState(withField("refreshBefore", edge), NOW), `refreshBefore=${edge} is valid`);
  }
  const damage: Array<[string, unknown]> = [
    ["refreshBefore", -1e20], // finite, but no Date can hold it
    ["refreshBefore", 1e20],
    ["refreshBefore", -1],
    ["refreshBefore", created + 1], // a valid time, but under the shortest TTL
    ["refreshBefore", created + 3_539_999], // further under it than two clock readings can be
    ["refreshBefore", NOW + 31 * 86_400_000 + 1], // past the longest TTL and the clock slack
    ["refreshBefore", String(NOW + 86_400_000)],
    ["createdAt", "1"], // Date.parse() reads these two as 2001 and 2026
    ["createdAt", "2026"],
    ["createdAt", createdAt.replace(".000Z", "Z")],
    ["delivered", -1],
  ];
  for (const [field, value] of damage) {
    const text = withField(field, value);
    const label = `${field}=${JSON.stringify(value)}`;
    assert.throws(() => EventsHub.validateState(text, NOW), /invalid subscription/, label);
    await writeFile(path, text);
    const hub = new EventsHub(options);
    await hub.load();
    assert.equal(hub.status().stateUnreadable, true, label);
    assert.equal(hub.status().subscriptions, null, `${label}: not reported as zero subscriptions`);
    await assert.rejects(hub.subscribe(sub()), /unavailable/, label);
    hub.onSnapshot(snap([vac(1)]));
    await hub.flush();
    assert.equal(await readFile(path, "utf8"), text, `${label}: the damaged file is kept for repair`);
  }
});

test("an unavailable volume cannot acknowledge subscription changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-ev-"));
  const options = { stateDir: dir, publicUrl: "https://gm.example", send: receiver().send, now: () => NOW };
  await new EventsHub(options).subscribe(sub());
  const hub = new EventsHub(options);
  await hub.load();
  await rename(dir, dir + "-offline");
  const results = await Promise.allSettled([hub.unsubscribe(sub()), hub.unsubscribe(sub())]);
  assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
  assert.equal(hub.status().stateUnreadable, true);
  await assert.rejects(hub.subscribe(sub()), /unavailable/);
  await assert.rejects(stat(dir), { code: "ENOENT" });
});

test("no delivery escapes an uncommitted subscription", async () => {
  const { storage } = await import("../src/state/storage.ts");
  const files = storage(await mkdtemp(join(tmpdir(), "gm-commit-")));
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const r = receiver();
  let fail = false;
  const hub = new EventsHub({
    stateDir: { ...files, async write(name, text) {
      if (!fail) return files.write(name, text);
      started.resolve();
      await finish.promise;
      throw new Error("not committed");
    } },
    publicUrl: "https://gm.example", send: r.send, now: () => NOW,
  });
  hub.onSnapshot(snap([]));
  await hub.flush();
  fail = true;
  const pending = hub.subscribe(sub());
  await started.promise;
  hub.onSnapshot(snap([vac(1)]));
  finish.resolve();
  await assert.rejects(pending);
  await hub.flush();
  assert.equal(r.deliveries().length, 0);
});
