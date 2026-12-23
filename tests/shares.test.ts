import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSurface, type Surface } from "../src/a2ui/catalog.ts";
import { SHARE_ID, ShareStore } from "../src/a2ui/share-store.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { safeNext } from "../src/auth/session.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const tempDir = () => mkdtemp(join(tmpdir(), "gm-shares-"));
const quiet = () => undefined;

function arranged(stack = "Go"): Surface {
  const s = defaultSurface("main");
  s.ui.filters = { stack: [stack] };
  s.ui.sort = "salary";
  s.ui.style = { scheme: "dark", accent: "teal", density: "compact" };
  return s;
}

test("ShareStore: a share round-trips through disk and stores only id, surface, author sub, createdAt", async () => {
  const dir = await tempDir();
  try {
    const a = new ShareStore(dir);
    assert.equal(await a.load(quiet), 0, "no shares directory yet is an empty store, not an error");
    const r = await a.create("sub-1", arranged());
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    assert.match(r.share.id, SHARE_ID);
    assert.ok(Buffer.from(r.share.id, "base64url").length >= 12, "at least 96 random bits");

    const onDisk = JSON.parse(await readFile(join(dir, "shares", `${r.share.id}.json`), "utf8"));
    assert.deepEqual(Object.keys(onDisk).sort(), ["authorSub", "createdAt", "id", "surface"]);
    assert.equal(onDisk.authorSub, "sub-1");

    // A restart: a fresh store reads the same share back.
    const b = new ShareStore(dir);
    assert.equal(await b.load(quiet), 1);
    const back = await b.get(r.share.id);
    assert.equal(back.kind, "ok");
    if (back.kind !== "ok") return;
    assert.deepEqual(back.share.surface.ui, arranged().ui);
    assert.deepEqual(back.share.surface.components, arranged().components);
    assert.deepEqual(b.listBy("sub-1").map((x) => x.id), [r.share.id]);
    assert.deepEqual(b.listBy("sub-2"), []);
    // No temp files left behind.
    assert.deepEqual(await readdir(join(dir, "shares")), [`${r.share.id}.json`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShareStore: a layout over the size cap is refused and nothing is stored", async () => {
  // A valid surface tops out well below 64 KB, so the cap is lowered to reach it.
  const s = new ShareStore(null, { maxBytes: 1000 });
  const r = await s.create("sub-1", arranged());
  assert.equal(r.kind, "too-large");
  assert.equal(s.size(), 0);
  assert.equal((await new ShareStore(null).create("sub-1", arranged())).kind, "ok", "the default 64 KB cap admits a real layout");
});

test("ShareStore: per-user daily limit, deletes do not refund it, and the total cap refuses instead of evicting", async () => {
  let now = Date.parse("2026-11-29T10:00:00Z");
  const s = new ShareStore(null, { perUserDay: 3, maxTotal: 5, now: () => now });
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await s.create("alice", arranged());
    assert.equal(r.kind, "ok");
    if (r.kind === "ok") ids.push(r.share.id);
  }
  assert.equal((await s.create("alice", arranged())).kind, "user-limit");
  assert.equal((await s.delete(ids[0]!, "alice")).kind, "ok");
  assert.equal((await s.create("alice", arranged())).kind, "user-limit", "deleting does not give a share back");
  assert.equal((await s.create("bob", arranged())).kind, "ok", "the limit is per user");
  now += 24 * 60 * 60 * 1000 + 1;
  assert.equal((await s.create("alice", arranged())).kind, "ok", "a day later alice may share again");
  // 2 alice + 1 bob + 1 alice = 4 stored; one more fills the store.
  assert.equal((await s.create("bob", arranged())).kind, "ok");
  assert.equal(s.size(), 5);
  assert.equal((await s.create("carol", arranged())).kind, "full");
  for (const id of ids.slice(1)) assert.equal((await s.get(id)).kind, "ok", "nothing was evicted");
});

test("ShareStore: overlapping creates cannot both pass the caps", async () => {
  const dir = await tempDir();
  try {
    const s = new ShareStore(dir, { perUserDay: 2, maxTotal: 100 });
    await s.load(quiet);
    const results = await Promise.all([1, 2, 3, 4].map(() => s.create("alice", arranged())));
    assert.equal(results.filter((r) => r.kind === "ok").length, 2);
    assert.equal(results.filter((r) => r.kind === "user-limit").length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShareStore: only the author can delete; a deleted id is absent", async () => {
  const s = new ShareStore(null);
  const r = await s.create("alice", arranged());
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.equal((await s.delete(r.share.id, "mallory")).kind, "forbidden");
  assert.equal((await s.get(r.share.id)).kind, "ok", "a refused delete leaves the share in place");
  let removed = 0;
  s.onRemoved(r.share.id, () => removed++);
  assert.equal((await s.delete(r.share.id, "alice")).kind, "ok");
  assert.equal(removed, 1, "open views are told");
  assert.equal((await s.get(r.share.id)).kind, "absent");
  assert.equal((await s.delete(r.share.id, "alice")).kind, "absent");
});

test("ShareStore: an invalid surface is refused on create and on read", async () => {
  const dir = await tempDir();
  try {
    const s = new ShareStore(dir);
    await s.load(quiet);
    const bad = { ...arranged(), components: [{ id: "root", component: "Script", src: "x" }] } as unknown as Surface;
    const r = await s.create("alice", bad);
    assert.equal(r.kind, "invalid");
    assert.equal(s.size(), 0);

    // A stored file that no longer validates is an error, never served, never "absent".
    const ok = await s.create("alice", arranged());
    assert.equal(ok.kind, "ok");
    if (ok.kind !== "ok") return;
    const file = join(dir, "shares", `${ok.share.id}.json`);
    const rec = JSON.parse(await readFile(file, "utf8"));
    rec.surface.components[0].component = "Iframe";
    await writeFile(file, JSON.stringify(rec));
    const read = await s.get(ok.share.id);
    assert.equal(read.kind, "error");
    // The same file found at startup is a broken entry: an error too, and it cannot be deleted blind.
    const fresh = new ShareStore(dir);
    assert.equal(await fresh.load(quiet), null);
    assert.equal(fresh.loadFailed, true);
    assert.equal((await fresh.get(ok.share.id)).kind, "error");
    assert.equal((await fresh.delete(ok.share.id, "alice")).kind, "error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShareStore: an unknown or malformed id is absent", async () => {
  const s = new ShareStore(null);
  assert.equal((await s.get("AAAAAAAAAAAAAAAAAAAAAA")).kind, "absent");
  assert.equal((await s.get("../../etc/passwd")).kind, "absent");
});

test("ShareStore: an unreadable store is an error, never an empty one", async () => {
  const dir = await tempDir();
  try {
    // The share directory is a file: listing it fails with ENOTDIR (works as root too).
    await writeFile(join(dir, "shares"), "not a directory");
    const logs: string[] = [];
    const s = new ShareStore(dir);
    assert.equal(await s.load((l) => logs.push(l)), null);
    assert.ok(s.error, "the store knows it could not read");
    assert.match(logs.join("\n"), /share store unavailable/);
    assert.equal((await s.get("AAAAAAAAAAAAAAAAAAAAAA")).kind, "error", "not absent: we could not look");
    assert.throws(() => s.listBy("alice"), "not an empty list");
    assert.equal((await s.create("alice", arranged())).kind, "error");
    assert.equal((await s.delete("AAAAAAAAAAAAAAAAAAAAAA", "alice")).kind, "error");
    // A disk store that was never loaded cannot answer either.
    assert.equal((await new ShareStore(dir).get("AAAAAAAAAAAAAAAAAAAAAA")).kind, "error");

    // An indexed share whose file vanished or cannot be read is an error, not a 404.
    await rm(join(dir, "shares"));
    await mkdir(join(dir, "shares"));
    const t = new ShareStore(dir);
    await t.load(quiet);
    const r = await t.create("alice", arranged());
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    await rm(join(dir, "shares", `${r.share.id}.json`));
    assert.equal((await t.get(r.share.id)).kind, "error");
    assert.equal(t.loadFailed, true);
    await writeFile(join(dir, "shares", `${r.share.id}.json`), "{not json");
    assert.equal((await t.get(r.share.id)).kind, "error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("safeNext: only a shared-layout path survives sign-in", () => {
  assert.equal(safeNext("/s/AAAAAAAAAAAAAAAAAAAAAA"), "/s/AAAAAAAAAAAAAAAAAAAAAA");
  for (const bad of ["//evil.example", "https://evil.example/s/AAAAAAAAAAAAAAAAAAAAAA", "/s/../x", "/", "/s/AAAAAAAAAAAAAAAAAAAAAA/x", null, 1]) {
    assert.equal(safeNext(bad), null, String(bad));
  }
});

test("ShareStore: deleting does not refund the daily budget across a restart either", async () => {
  const dir = await tempDir();
  try {
    let now = Date.parse("2026-11-29T10:00:00Z");
    const opts = { perUserDay: 2, now: () => now };
    const a = new ShareStore(dir, opts);
    await a.load(quiet);
    const first = await a.create("alice", arranged());
    assert.equal((await a.create("alice", arranged())).kind, "ok");
    assert.equal(first.kind, "ok");
    if (first.kind !== "ok") return;
    assert.equal((await a.delete(first.share.id, "alice")).kind, "ok");
    assert.ok((await readdir(join(dir, "shares"))).includes(`${first.share.id}.deleted`));

    const b = new ShareStore(dir, opts);
    assert.equal(await b.load(quiet), 1, "the marker is not a share");
    assert.equal((await b.get(first.share.id)).kind, "absent");
    assert.equal((await b.create("alice", arranged())).kind, "user-limit", "the deleted share still counts after a restart");
    assert.equal((await b.create("bob", arranged())).kind, "ok");

    now += 24 * 60 * 60 * 1000 + 1;
    const c = new ShareStore(dir, opts);
    await c.load(quiet);
    assert.ok(!(await readdir(join(dir, "shares"))).includes(`${first.share.id}.deleted`), "an expired marker is dropped");
    assert.equal((await c.create("alice", arranged())).kind, "ok");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShareStore: an unreadable deletion marker refuses new shares but keeps links readable", async () => {
  const dir = await tempDir();
  try {
    const a = new ShareStore(dir);
    await a.load(quiet);
    const r = await a.create("alice", arranged());
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    await writeFile(join(dir, "shares", "BBBBBBBBBBBBBBBBBBBBBB.deleted"), "{broken");
    const logs: string[] = [];
    const b = new ShareStore(dir);
    assert.equal(await b.load((l) => logs.push(l)), null);
    assert.match(logs.join("\n"), /budgets unknown/);
    assert.equal((await b.create("alice", arranged())).kind, "error", "an unknown budget is not an unused one");
    assert.equal((await b.get(r.share.id)).kind, "ok");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ShareStore: a deletion marker with a damaged time is unreadable, never expired", async () => {
  const dir = await tempDir();
  try {
    const a = new ShareStore(dir);
    await a.load(quiet);
    const r = await a.create("alice", arranged());
    assert.equal(r.kind, "ok");
    if (r.kind !== "ok") return;
    const marker = join(dir, "shares", "BBBBBBBBBBBBBBBBBBBBBB.deleted");
    // Date.parse() reads all three as dates more than a day old.
    for (const createdAt of ["1", "2026", "2026-11-29T10:00:00Z"]) {
      const text = JSON.stringify({ authorSub: "alice", createdAt });
      await writeFile(marker, text);
      const logs: string[] = [];
      const b = new ShareStore(dir);
      assert.equal(await b.load((l) => logs.push(l)), null, createdAt);
      assert.match(logs.join("\n"), /budgets unknown/, createdAt);
      assert.equal((await b.create("alice", arranged())).kind, "error", `${createdAt}: the budget is not refunded`);
      assert.equal(await readFile(marker, "utf8"), text, `${createdAt}: the marker is kept, not retired as expired`);
      assert.equal((await b.get(r.share.id)).kind, "ok");
    }
    // A share file with such a time is broken, not a share from 2001.
    const file = join(dir, "shares", r.share.id + ".json");
    await writeFile(file, (await readFile(file, "utf8")).replace(r.share.createdAt, "1"));
    await rm(marker);
    const c = new ShareStore(dir);
    await c.load(quiet);
    assert.equal((await c.get(r.share.id)).kind, "error", "not a readable share with a date from 2001");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function withApp(shares: ShareStore, fn: (ctx: { base: string; cookie: string; surfaces: SurfaceStore }) => Promise<void>): Promise<void> {
  const keys = ["SESSION_SECRET", "DEV_LOGIN", "ADMIN_GOOGLE_SUB", "PUBLIC_URL"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const server = createServer();
  try {
    Object.assign(process.env, { SESSION_SECRET: "test-secret-test-secret-test-secret-00", DEV_LOGIN: "1" });
    delete process.env.ADMIN_GOOGLE_SUB;
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.PUBLIC_URL = base;
    const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
    await feed.refresh();
    const surfaces = new SurfaceStore();
    server.on("request", createApp({ config: loadConfig(), feed, surfaces, editor: null, shares }));
    const login = await fetch(base + "/auth/dev-login", { redirect: "manual" });
    const cookie = (login.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
    await fn({ base, cookie, surfaces });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** Reads SSE events from a stream until `want` events have arrived. */
async function sseEvents(res: Response, want: number): Promise<Array<{ event: string; data: unknown }>> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const out: Array<{ event: string; data: unknown }> = [];
  while (out.length < want) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (ev && data) out.push({ event: ev, data: JSON.parse(data) });
    }
  }
  await reader.cancel();
  return out;
}

test("HTTP: share, open read-only over the live feed, make it mine, delete; CSRF and states", async () => {
  const shares = new ShareStore(null);
  await withApp(shares, async ({ base, cookie, surfaces }) => {
    const post = (path: string, headers: Record<string, string> = {}) =>
      fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, cookie, ...headers }, body: "{}" });
    const edit = (input: string) =>
      fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ input }) });

    // Anonymous visitors cannot share; cross-origin and non-JSON posts are refused.
    assert.equal((await fetch(base + "/api/shares", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}" })).status, 401);
    assert.equal((await post("/api/shares", { origin: "https://evil.example" })).status, 403);
    assert.equal((await post("/api/shares", { "content-type": "text/plain" })).status, 415);

    assert.equal((await edit("/filter stack:Go")).status, 200);
    assert.equal((await edit("/sort salary")).status, 200);
    const created = await post("/api/shares");
    assert.equal(created.status, 201);
    const meta = (await created.json()) as { id: string; url: string; mine: boolean; persistent: boolean };
    assert.equal(meta.url, `${base}/s/${meta.id}`);
    assert.equal(meta.persistent, false);

    // Later edits do not change the shared snapshot.
    assert.equal((await edit("/filter stack:Rust")).status, 200);

    // Anyone opens it: the page, the metadata and the stream of exactly that layout.
    const page = await fetch(base + `/s/${meta.id}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.match(await page.text(), /id="share-view"/);
    const anonMeta = (await (await fetch(base + `/api/shares/${meta.id}`)).json()) as { mine: boolean; authorSub?: string };
    assert.equal(anonMeta.mine, false);
    assert.equal(anonMeta.authorSub, undefined, "the author is never exposed");
    const st = await fetch(base + `/api/stream?share=${meta.id}`);
    assert.equal(st.status, 200);
    const evs = await sseEvents(st, 2);
    assert.equal(evs[0]!.event, "hello");
    assert.equal((evs[0]!.data as { share: { id: string } }).share.id, meta.id);
    const create = (evs[1]!.data as Array<{ createSurface: { dataModel: { ui: Surface["ui"]; vacancies: unknown[] } } }>)[0]!.createSurface;
    assert.deepEqual(create.dataModel.ui.filters, { stack: ["Go"] });
    assert.equal(create.dataModel.ui.sort, "salary");
    assert.ok(Array.isArray(create.dataModel.vacancies) && create.dataModel.vacancies.length > 0, "live feed data");

    // Make it mine: the snapshot replaces the user's layout (and /undo brings the old one back).
    assert.equal((await fetch(base + `/api/shares/${meta.id}/copy`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: "{}" })).status, 401);
    assert.equal((await post(`/api/shares/${meta.id}/copy`)).status, 200);
    assert.deepEqual(surfaces.get("u:dev").ui.filters, { stack: ["Go"] });

    // /sharelink does the same as the button.
    const viaCmd = await edit("/sharelink");
    assert.equal(viaCmd.status, 200);
    assert.match(((await viaCmd.json()) as { message: string }).message, /\/s\/[A-Za-z0-9_-]{22}/);

    // My links.
    const mine = (await (await fetch(base + "/api/shares", { headers: { cookie } })).json()) as { shares: Array<{ id: string }> };
    assert.equal(mine.shares.length, 2);
    assert.equal((await fetch(base + "/api/shares")).status, 401);

    // A foreign user's share cannot be deleted.
    const foreign = await shares.create("someone-else", defaultSurface("main"));
    assert.equal(foreign.kind, "ok");
    if (foreign.kind !== "ok") return;
    assert.equal((await fetch(base + `/api/shares/${foreign.share.id}`, { method: "DELETE", headers: { origin: base, cookie } })).status, 403);
    assert.equal((await fetch(base + `/s/${foreign.share.id}`)).status, 200);

    // Delete: cross-origin refused, then the author removes it; the id is gone.
    assert.equal((await fetch(base + `/api/shares/${meta.id}`, { method: "DELETE", headers: { origin: "https://evil.example", cookie } })).status, 403);
    assert.equal((await fetch(base + `/api/shares/${meta.id}`, { method: "DELETE", headers: { cookie } })).status, 403, "no Origin is refused too");
    assert.equal((await fetch(base + `/api/shares/${meta.id}`, { method: "DELETE", headers: { origin: base, cookie } })).status, 200);
    const gone = await fetch(base + `/s/${meta.id}`);
    assert.equal(gone.status, 404);
    assert.match(await gone.text(), /does not exist or was removed/);
    const goneMeta = await fetch(base + `/api/shares/${meta.id}`);
    assert.equal(goneMeta.status, 404);
    assert.equal(((await goneMeta.json()) as { state: string }).state, "absent");
    assert.equal((await fetch(base + `/api/stream?share=${meta.id}`)).status, 404);

    // Unknown ids: a clear absent state, never the default dashboard silently.
    assert.equal((await fetch(base + "/s/AAAAAAAAAAAAAAAAAAAAAA")).status, 404);
    assert.equal((await fetch(base + "/s/nope")).status, 404);
  });
});

test("HTTP: a client that leaves while the share is read takes no stream slot", async () => {
  // A store whose reads wait until released, so the client can leave mid-read.
  class SlowStore extends ShareStore {
    gate: Promise<void> = Promise.resolve();
    override async get(id: string) {
      await this.gate;
      return super.get(id);
    }
  }
  const shares = new SlowStore(null);
  const r = await shares.create("alice", arranged());
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  await withApp(shares, async ({ base }) => {
    const streams = async () => ((await (await fetch(base + "/healthz")).json()) as { streams: number }).streams;
    assert.equal(await streams(), 0);
    let open!: () => void;
    shares.gate = new Promise<void>((res) => (open = res));
    const ac = new AbortController();
    const pending = fetch(base + `/api/stream?share=${r.share.id}`, { signal: ac.signal }).catch(() => null);
    await new Promise((res) => setTimeout(res, 50));
    ac.abort();
    await pending;
    await new Promise((res) => setTimeout(res, 50));
    open();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(await streams(), 0, "no slot leaked");
    // A reader who stays still gets the stream, and leaving releases it.
    shares.gate = Promise.resolve();
    const ac2 = new AbortController();
    const st = await fetch(base + `/api/stream?share=${r.share.id}`, { signal: ac2.signal });
    assert.equal(st.status, 200);
    assert.equal(await streams(), 1);
    ac2.abort();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(await streams(), 0);
  });
});

test("HTTP: an unreadable store answers 503 everywhere, never 404 or an empty list", async () => {
  const dir = await tempDir();
  try {
    await writeFile(join(dir, "shares"), "not a directory");
    const shares = new ShareStore(dir);
    await shares.load(quiet);
    const errors: string[] = [];
    const orig = console.error;
    console.error = (l: string) => errors.push(l);
    try {
      await withApp(shares, async ({ base, cookie }) => {
        const id = "AAAAAAAAAAAAAAAAAAAAAA";
        assert.equal((await fetch(base + `/s/${id}`)).status, 503);
        const meta = await fetch(base + `/api/shares/${id}`);
        assert.equal(meta.status, 503);
        assert.equal(((await meta.json()) as { state: string }).state, "error");
        assert.equal((await fetch(base + `/api/stream?share=${id}`)).status, 503);
        assert.equal((await fetch(base + "/api/shares", { headers: { cookie } })).status, 503);
        const created = await fetch(base + "/api/shares", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: "{}" });
        assert.equal(created.status, 503);
        assert.equal((await fetch(base + `/api/shares/${id}`, { method: "DELETE", headers: { origin: base, cookie } })).status, 503);
      });
    } finally {
      console.error = orig;
    }
    assert.ok(errors.length > 0, "the failures are logged");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a dangling share directory is unknown, never empty", async () => {
  const dir = await tempDir();
  await symlink("missing", join(dir, "shares"));
  const store = new ShareStore(dir);
  assert.equal(await store.load(quiet), null);
  assert.ok(store.error);
});

test("removing an indexed share requires its backing file", async () => {
  const dir = await tempDir();
  const store = new ShareStore(dir);
  await store.load(quiet);
  const r = await store.create("alice", arranged());
  assert.equal(r.kind, "ok");
  await rename(join(dir, "shares"), join(dir, "offline"));
  assert.equal((await store.delete(r.share.id, "alice")).kind, "error");
  assert.deepEqual(await readdir(dir), ["offline"]);
  await rename(join(dir, "offline"), join(dir, "shares"));
  assert.ok(store.error);
  assert.equal(await store.load(quiet), 1);
  assert.equal((await store.get(r.share.id)).kind, "ok");
});

test("a live share does not hide a corrupt deletion marker", async () => {
  const dir = await tempDir();
  const a = new ShareStore(dir);
  await a.load(quiet);
  const r = await a.create("alice", arranged());
  assert.equal(r.kind, "ok");
  await writeFile(join(dir, "shares", r.share.id + ".deleted"), "{}");
  const b = new ShareStore(dir);
  assert.equal(await b.load(quiet), null);
  assert.equal((await b.delete(r.share.id, "alice")).kind, "error");
  assert.equal(await readFile(join(dir, "shares", r.share.id + ".deleted"), "utf8"), "{}");
  assert.equal((await b.create("alice", arranged())).kind, "error");
  assert.equal((await b.get(r.share.id)).kind, "ok");
});

test("changing the root during enumeration invalidates the inventory", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "shares"));
  await writeFile(join(dir, "shares", "example.tmp"), "");
  const { storage } = await import("../src/state/storage.ts");
  const scan = storage(dir).listShares()[Symbol.asyncIterator]();
  assert.equal((await scan.next()).done, false);
  await rename(dir, dir + "-offline");
  await mkdir(dir);
  await mkdir(join(dir, "shares"));
  await assert.rejects(scan.next(), /directory changed/);
});

test("a truncated quota marker cannot be ignored", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "shares"));
  await writeFile(join(dir, "shares", "short.deleted"), JSON.stringify({ authorSub: "alice", createdAt: new Date().toISOString() }));
  const store = new ShareStore(dir);
  assert.equal(await store.load(quiet), null);
  assert.equal((await store.create("alice", arranged())).kind, "error");
});

test("an ambiguous write disables the index instead of refunding capacity", async () => {
  const dir = await tempDir();
  const { storage } = await import("../src/state/storage.ts");
  const files = storage(dir);
  const store = new ShareStore({ ...files, async write(name, text) {
    await files.write(name, text);
    throw new Error("uncertain");
  } });
  await store.load(quiet);
  assert.equal((await store.create("alice", arranged())).kind, "error");
  assert.ok(store.error);
  assert.throws(() => store.listBy("alice"));
  assert.equal((await store.create("alice", arranged())).kind, "error");
  assert.equal(await new ShareStore(dir).load(quiet), 1);
});

test("an interrupted delete accepts the same marker in another JSON format", async () => {
  const dir = await tempDir();
  const a = new ShareStore(dir);
  await a.load(quiet);
  const r = await a.create("alice", arranged());
  assert.equal(r.kind, "ok");
  const marker = { createdAt: r.share.createdAt, authorSub: "alice" };
  await writeFile(join(dir, "shares", r.share.id + ".deleted"), JSON.stringify(marker, null, 2));
  const b = new ShareStore(dir);
  assert.equal(await b.load(quiet), 1);
  assert.equal((await b.delete(r.share.id, "alice")).kind, "ok");
});

test("reserved capacity stays private until publication succeeds", async () => {
  const dir = await tempDir();
  const store = new ShareStore(dir);
  await store.load();
  const pending = store.create("alice", arranged());
  const during = store.listBy("alice");
  const result = await pending;
  assert.deepEqual(during, []);
  assert.equal(result.kind, "ok");
  assert.equal((await store.get(result.share.id)).kind, "ok");
  assert.equal(store.loadFailed, false);
});

test("concurrent deletes of different shares keep the store healthy", async () => {
  const dir = await tempDir();
  const store = new ShareStore(dir);
  await store.load();
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const result = await store.create("alice", arranged());
    assert.equal(result.kind, "ok");
    ids.push(result.share.id);
  }
  const results = await Promise.all(ids.map(id => store.delete(id, "alice")));
  assert.ok(results.every(r => r.kind === "ok"));
  assert.equal(store.loadFailed, false);
});

test("a read queued behind a successful delete sees absence", async () => {
  const store = new ShareStore(await tempDir());
  await store.load();
  const result = await store.create("alice", arranged());
  assert.equal(result.kind, "ok");
  const [removed, read] = await Promise.all([
    store.delete(result.share.id, "alice"),
    store.get(result.share.id),
  ]);
  assert.equal(removed.kind, "ok");
  assert.equal(read.kind, "absent");
  assert.equal(store.loadFailed, false);
});

test("a failed quota marker prune leaves inventory degraded", async () => {
  const { storage } = await import("../src/state/storage.ts");
  const files = storage(await tempDir());
  await files.write("shares/AAAAAAAAAAAAAAAAAAAAAA.deleted", JSON.stringify({ authorSub: "alice", createdAt: new Date(0).toISOString() }));
  const store = new ShareStore({ ...files, async remove() { throw new Error("offline"); } });
  assert.equal(await store.load(quiet), null);
  assert.equal(store.loadFailed, true);
  assert.equal((await store.create("alice", arranged())).kind, "error");
});

test("a restored share with a different owner cannot be retired by the indexed owner", async () => {
  const dir = await tempDir();
  const store = new ShareStore(dir);
  await store.load();
  const saved = await store.create("alice", arranged());
  assert.equal(saved.kind, "ok");
  const path = join(dir, "shares", saved.share.id + ".json");
  const changed = JSON.stringify({ ...saved.share, authorSub: "bob" });
  await writeFile(path, changed);
  assert.equal((await store.delete(saved.share.id, "alice")).kind, "error");
  assert.equal(await readFile(path, "utf8"), changed);
});

test("a failed create blocks queued mutations before touching storage", async () => {
  const { storage } = await import("../src/state/storage.ts");
  const files = storage(await tempDir());
  let writes = 0;
  const store = new ShareStore({ ...files, async write(name, text) {
    await files.write(name, text);
    if (++writes === 1) throw new Error("ambiguous");
  } });
  await store.load(quiet);
  const results = await Promise.all(["alice", "bob"].map(sub => store.create(sub, arranged())));
  assert.deepEqual(results.map(r => r.kind), ["error", "error"]);
  assert.equal(writes, 1);
});

test("a broken indexed read blocks queued creates", async () => {
  const { storage } = await import("../src/state/storage.ts");
  const files = storage(await tempDir());
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const store = new ShareStore({ ...files, async write(name, text) {
    if (++calls === 2) { started.resolve(); await gate.promise; }
    return files.write(name, text);
  } });
  await store.load();
  const initial = await store.create("alice", arranged());
  assert.equal(initial.kind, "ok");
  const first = store.create("alice", arranged());
  await started.promise;
  const second = store.create("alice", arranged());
  await files.write("shares/" + initial.share.id + ".json", "{}");
  assert.equal((await store.get(initial.share.id)).kind, "error");
  gate.resolve();
  await first;
  assert.equal((await second).kind, "error");
  assert.equal(calls, 2);
});
