import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSurface } from "../src/a2ui/catalog.ts";
import { restoreShared, SharedLayoutError, SharedLayoutFile } from "../src/a2ui/shared-file.ts";
import { SurfaceStore } from "../src/a2ui/surfaces.ts";
import { loadConfig } from "../src/config.ts";
import { FeedStore } from "../src/feed/store.ts";
import { createApp } from "../src/server.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const tempDir = () => mkdtemp(join(tmpdir(), "gm-shared-"));

test("SharedLayoutFile: absent is null, saved round-trips, broken is an error", async () => {
  const dir = await tempDir();
  try {
    const f = new SharedLayoutFile(dir);
    assert.equal(await f.load(), null);
    const surface = defaultSurface("main");
    surface.ui.filters = { stack: ["Go"] };
    await f.save({ surface, publishedAt: "2026-11-29T10:00:00.000Z" });
    const back = await f.load();
    assert.deepEqual(back?.surface.ui.filters, { stack: ["Go"] });
    assert.equal(back?.publishedAt, "2026-11-29T10:00:00.000Z");
    await writeFile(join(dir, "shared-layout.json"), JSON.stringify({ publishedAt: "", surface }));
    await assert.rejects(f.load(), SharedLayoutError);
    await f.clear();
    assert.equal(await f.load(), null);
    // A file that is there but broken must not read as "nothing published".
    await writeFile(join(dir, "shared-layout.json"), "{not json");
    await assert.rejects(f.load(), SharedLayoutError);
    await writeFile(join(dir, "shared-layout.json"), JSON.stringify({ publishedAt: "x", surface: { components: "<script>" } }));
    await assert.rejects(f.load(), SharedLayoutError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/share writes the published layout to disk, /unshare removes it; visitors follow", async () => {
  const dir = await tempDir();
  const keys = ["SESSION_SECRET", "DEV_LOGIN", "ADMIN_GOOGLE_SUB", "PUBLIC_URL"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const server = createServer();
  try {
    Object.assign(process.env, { SESSION_SECRET: "test-secret-test-secret-test-secret-00", DEV_LOGIN: "1", ADMIN_GOOGLE_SUB: "dev" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.PUBLIC_URL = base;
    const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
    const surfaces = new SurfaceStore();
    const sharedFile = new SharedLayoutFile(dir);
    server.on("request", createApp({ config: loadConfig(), feed, surfaces, editor: null, sharedFile }));

    const login = await fetch(base + "/auth/dev-login", { redirect: "manual" });
    const cookie = (login.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
    const edit = (input: string) =>
      fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ input }) });

    assert.equal((await edit("/filter stack:Go")).status, 200);
    const shared = await edit("/share");
    assert.equal(shared.status, 200);
    assert.match(((await shared.json()) as { message: string }).message, /survives restarts/);
    const onDisk = JSON.parse(await readFile(join(dir, "shared-layout.json"), "utf8"));
    assert.deepEqual(onDisk.surface.ui.filters, { stack: ["Go"] });
    assert.deepEqual(surfaces.get("shared").ui.filters, { stack: ["Go"] });

    const me = (await (await fetch(base + "/api/me", { headers: { cookie } })).json()) as { shared?: { publishedAt: string | null; persistent: boolean } };
    assert.equal(me.shared?.persistent, true);
    assert.ok(me.shared?.publishedAt);
    const anon = (await (await fetch(base + "/api/me")).json()) as { shared?: unknown };
    assert.equal(anon.shared, undefined, "visitors do not see the publishing state");

    // A restart reads the file back: a fresh store restored from it renders the same filters.
    const restored = await new SharedLayoutFile(dir).load();
    assert.deepEqual(restored?.surface.ui.filters, { stack: ["Go"] });

    assert.equal((await edit("/unshare")).status, 200);
    assert.equal(await sharedFile.load(), null);
    assert.deepEqual(surfaces.get("shared").ui.filters, defaultSurface("main").ui.filters);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("restoreShared: saved layout comes back; a broken file is logged and the default served", async () => {
  const dir = await tempDir();
  try {
    const f = new SharedLayoutFile(dir);
    const logs: string[] = [];
    assert.deepEqual(await restoreShared(f, new SurfaceStore(), (l) => logs.push(l)), { publishedAt: null, unreadable: false });
    assert.equal(logs.length, 0, "no file is not an error");
    const surface = defaultSurface("main");
    surface.ui.filters = { stack: ["Rust"] };
    await f.save({ surface, publishedAt: "2026-11-29T11:00:00.000Z" });
    const store = new SurfaceStore();
    assert.deepEqual(await restoreShared(f, store, (l) => logs.push(l)), { publishedAt: "2026-11-29T11:00:00.000Z", unreadable: false });
    assert.deepEqual(store.get("shared").ui.filters, { stack: ["Rust"] });
    await writeFile(join(dir, "shared-layout.json"), "{broken");
    const fresh = new SurfaceStore();
    assert.deepEqual(await restoreShared(f, fresh, (l) => logs.push(l)), { publishedAt: null, unreadable: true }, "a broken file is not \"nothing published\"");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /NOT restored/);
    assert.deepEqual(fresh.get("shared").ui.filters, defaultSurface("main").ui.filters);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable saved layout is reported to the owner, not shown as 'the default', until /share replaces it", async () => {
  const dir = await tempDir();
  const keys = ["SESSION_SECRET", "DEV_LOGIN", "ADMIN_GOOGLE_SUB", "PUBLIC_URL"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const server = createServer();
  try {
    Object.assign(process.env, { SESSION_SECRET: "test-secret-test-secret-test-secret-00", DEV_LOGIN: "1", ADMIN_GOOGLE_SUB: "dev" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.PUBLIC_URL = base;
    await writeFile(join(dir, "shared-layout.json"), "{broken");
    const sharedFile = new SharedLayoutFile(dir);
    const surfaces = new SurfaceStore();
    const restored = await restoreShared(sharedFile, surfaces, () => {});
    const feed = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
    server.on("request", createApp({ config: loadConfig(), feed, surfaces, editor: null, sharedFile, sharedPublishedAt: restored.publishedAt, sharedUnreadable: restored.unreadable }));

    const login = await fetch(base + "/auth/dev-login", { redirect: "manual" });
    const cookie = (login.headers.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; ");
    type Me = { shared?: { publishedAt: string | null; persistent: boolean; unreadable: boolean } };
    const me = async () => ((await (await fetch(base + "/api/me", { headers: { cookie } })).json()) as Me).shared;
    assert.deepEqual(await me(), { publishedAt: null, persistent: true, unreadable: true });

    const share = await fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ input: "/share" }) });
    assert.equal(share.status, 200);
    const after = await me();
    assert.equal(after?.unreadable, false);
    assert.ok(after?.publishedAt);
    assert.ok(await sharedFile.load(), "the broken file was replaced by a readable one");

    // /unshare clears the flag too: a fresh app over a broken file, then /unshare.
    await writeFile(join(dir, "shared-layout.json"), "{broken");
    const again = await restoreShared(sharedFile, new SurfaceStore(), () => {});
    server.removeAllListeners("request");
    server.on("request", createApp({ config: loadConfig(), feed, surfaces: new SurfaceStore(), editor: null, sharedFile, sharedPublishedAt: again.publishedAt, sharedUnreadable: again.unreadable }));
    assert.equal((await me())?.unreadable, true);
    const unshare = await fetch(base + "/api/edit", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie }, body: JSON.stringify({ input: "/unshare" }) });
    assert.equal(unshare.status, 200);
    assert.deepEqual(await me(), { publishedAt: null, persistent: true, unreadable: false });
    assert.equal(await sharedFile.load(), null, "the broken file is gone");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("overlapping saves and clears land in call order, with no failed rename", async () => {
  const dir = await tempDir();
  try {
    const f = new SharedLayoutFile(dir);
    const mk = (stack: string) => {
      const s = defaultSurface("main");
      s.ui.filters = { stack: [stack] };
      return { surface: s, publishedAt: "2026-11-29T11:00:00.000Z" };
    };
    await Promise.all([f.save(mk("A")), f.save(mk("B")), f.clear(), f.save(mk("C"))]);
    assert.deepEqual((await f.load())?.surface.ui.filters, { stack: ["C"] });
    await Promise.all([f.save(mk("D")), f.clear()]);
    assert.equal(await f.load(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an interrupted layout retirement cannot masquerade as absence", async () => {
  const dir = await tempDir();
  await writeFile(join(dir, "shared-layout.json." + "a".repeat(32) + ".retiring"), "{}");
  await assert.rejects(new SharedLayoutFile(dir).load(), SharedLayoutError);
});
