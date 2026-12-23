import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, rename, realpath, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { defaultSurface } from "../src/a2ui/catalog.ts";
import { ShareStore } from "../src/a2ui/share-store.ts";
import { SharedLayoutFile } from "../src/a2ui/shared-file.ts";
import { EventsHub, EVENT_NAME } from "../src/events/hub.ts";
import { WorkerTokenKeeper } from "../src/feed/worker-token.ts";
import { PgState, runtimeState, stateKey } from "../src/state/postgres.ts";
import { exportState, inventory, validate } from "../src/state/transfer.ts";

test("Postgres requires deliberate selection, unambiguous storage and a valid key", async () => {
  const parent = await mkdtemp(join(tmpdir(), "gm-root-"));
  const link = join(parent, "state");
  await assert.rejects(runtimeState(link, {}), /STATE_DIR/);
  await symlink(parent, link);
  assert.equal((await runtimeState(link, {}))?.backend, "file");
  assert.equal(await runtimeState(null, {}), null);
  await assert.rejects(runtimeState(null, { STATE_BACKEND: "other" }));
  await assert.rejects(runtimeState("/data", { STATE_BACKEND: "postgres" }));
  await assert.rejects(runtimeState(null, { STATE_BACKEND: "postgres" }));
  await assert.rejects(runtimeState(null, { STATE_KEY_HEX: "00".repeat(32) }));
  await assert.rejects(PgState.open("postgres://localhost/db?sslmode=disable", randomBytes(32), () => assert.fail()), /configuration/);
  assert.throws(() => stateKey("ab".repeat(31)));
  assert.equal(stateKey("ab".repeat(32)).length, 32);
});

test("bad records fail offline validation before transfer", () => {
  for (const name of ["tg-worker-token", "shared-layout.json", "event-subscriptions.json", "shares/" + "a".repeat(22) + ".json",
      "shares/" + "b".repeat(22) + ".deleted", "shares/../unexpected", "extra.tmp"]) {
    assert.throws(() => validate(new Map([[name, "{}"]])));
  }
});

test("offline validation rejects a time this service could not have saved", () => {
  const marker = "shares/" + "c".repeat(22) + ".deleted";
  const surface = defaultSurface("main");
  const saved = "2026-11-29T10:00:00.000Z";
  assert.doesNotThrow(() => validate(new Map([[marker, JSON.stringify({ authorSub: "alice", createdAt: saved })]])));
  assert.doesNotThrow(() => validate(new Map([["shared-layout.json", JSON.stringify({ publishedAt: saved, surface })]])));
  for (const time of ["1", "2026", "2026-11-29T10:00:00Z", 1]) {
    assert.throws(() => validate(new Map([[marker, JSON.stringify({ authorSub: "alice", createdAt: time })]])), /deletion marker/, String(time));
    assert.throws(() => validate(new Map([["shared-layout.json", JSON.stringify({ publishedAt: time, surface })]])), /publishedAt/, String(time));
  }
});

test("an invalid UTF-8 author cannot silently become a different identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-marker-"));
  await mkdir(join(dir, "shares"));
  const bytes = Buffer.from(JSON.stringify({ authorSub: "bad", createdAt: new Date().toISOString() }));
  bytes[bytes.indexOf("bad")] = 255;
  await writeFile(join(dir, "shares", "a".repeat(22) + ".deleted"), bytes);
  await assert.rejects(inventory(dir));
});

test("lost+found must be verifiably empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-recovered-"));
  const recovered = join(dir, "lost+found");
  await mkdir(recovered);
  await writeFile(join(dir, "event-subscriptions.json"), '{"subscriptions":[],"seen":null}');
  assert.equal((await inventory(dir)).size, 1);
  await writeFile(join(recovered, "orphan"), "unknown");
  await assert.rejects(inventory(dir));
});

test("duplicate connection options cannot weaken the selected transport", async () => {
  for (const query of ["sslmode=verify-full&sslmode=disable", "host=/tmp&host=localhost"]) {
    await assert.rejects(PgState.open("postgres://localhost:1/db?" + query, randomBytes(32), () => {}), /configuration/);
  }
});

const socket = process.env.GETMATCH_TEST_SOCKET;
test("offline round trip, encrypted records, exclusion, restart, budgets and rollback", { skip: !socket }, async t => {
  assert.match(socket!, /^\/tmp\/getmatch-pg\.[a-zA-Z0-9]+$/);
  const url = "postgresql://tester@localhost/postgres?host=" + encodeURIComponent(socket!);
  const admin = new Client({ connectionString: url });
  await admin.connect();
  t.after(() => admin.end());
  assert.equal((await admin.query("SHOW unix_socket_directories")).rows[0].unix_socket_directories, socket);
  const dir = join(socket!, "input");
  await mkdir(dir);
  const surface = defaultSurface("main");
  const layout = { surface, publishedAt: new Date().toISOString() };
  await new SharedLayoutFile(dir).save(layout);
  const files = new ShareStore(dir);
  await files.load();
  const one = await files.create("synthetic", surface);
  const two = await files.create("synthetic", surface);
  assert.equal(one.kind, "ok");
  assert.equal(two.kind, "ok");
  assert.equal((await files.delete(one.share.id, "synthetic")).kind, "ok");
  const token = "fake." + Buffer.from(JSON.stringify({ exp: 2000000000 })).toString("base64url") + ".example";
  await writeFile(join(dir, "tg-worker-token"), token);
  const callback = "https://example.org/callback";
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const sub = { name: EVENT_NAME, id: EventsHub.idFor({}, callback), args: {}, url: callback, secret,
    createdAt: new Date().toISOString(), refreshBefore: Date.now() + 86400000, delivered: 0 };
  await writeFile(join(dir, "event-subscriptions.json"), JSON.stringify({ subscriptions: [sub], seen: [42] }));
  const initial = await inventory(dir);
  assert.equal(initial.size, 5);
  const key = randomBytes(32);
  const lost = () => assert.fail("unexpected lost session");
  await assert.rejects(PgState.open(url, key, lost), /schema/);
  const db = await PgState.open(url, key, lost, initial);
  t.after(() => db.close());
  await assert.rejects(PgState.open(url, key, lost), /lock/);
  assert.deepEqual(await db.snapshot(), initial);
  const raw = await admin.query("SELECT id, sealed FROM public.getmatch_state_v1");
  assert.equal(raw.rowCount, 6);
  for (const row of raw.rows) {
    for (const sensitive of [token, secret, two.share.id, "synthetic"]) {
      assert.equal(row.sealed.includes(sensitive) || row.id.includes(sensitive), false);
    }
  }
  const shares = new ShareStore(db, { perUserDay: 2 });
  const read = db.read;
  db.read = async () => assert.fail("startup should consume the scan directly");
  assert.equal(await shares.load(), 1);
  assert.equal(shares.loadFailed, false);
  db.read = read;
  assert.equal((await shares.get(two.share.id)).kind, "ok");
  assert.equal((await shares.create("synthetic", surface)).kind, "user-limit");
  assert.equal((await shares.delete(two.share.id, "someone-else")).kind, "forbidden");
  let notifications = 0;
  shares.onRemoved(two.share.id, () => notifications++);
  const removing = shares.delete(two.share.id, "synthetic");
  const denied = shares.delete(two.share.id, "someone-else");
  const repeated = shares.delete(two.share.id, "synthetic");
  assert.deepEqual((await Promise.all([removing, denied, repeated])).map(r => r.kind), ["ok", "forbidden", "ok"]);
  assert.equal(notifications, 1);
  const added = await shares.create("new", surface);
  assert.equal(added.kind, "ok");
  assert.deepEqual(await new SharedLayoutFile(db).load(), layout);
  await new SharedLayoutFile(db).clear();
  const keeper = new WorkerTokenKeeper({ seed: null, stateDir: db, mcpUrl: "https://example.org" });
  await keeper.load();
  assert.equal(keeper.token(), token);
  const events = new EventsHub({ stateDir: db, publicUrl: "https://example.org" });
  await events.load();
  assert.equal(events.status().subscriptions, 1);
  await events.unsubscribe({ name: EVENT_NAME, delivery: { mode: "webhook", url: callback } });
  await db.close();
  await assert.rejects(PgState.open(url, randomBytes(32), lost), /key or integrity/);
  await assert.rejects(PgState.open(url, key, lost, initial));
  const again = await PgState.open(url, key, lost);
  t.after(() => again.close());
  const restored = new ShareStore(again, { perUserDay: 2 });
  assert.equal(await restored.load(), 1);
  assert.equal((await restored.get(added.share.id)).kind, "ok");
  assert.equal((await restored.create("synthetic", surface)).kind, "user-limit");
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open.bind(fs);
  const failSync = t.mock.method(fs, "open", async (path, flags) => {
    const handle = await open(path, flags);
    if ((await handle.stat()).isDirectory()) handle.sync = async () => { throw new Error("sync failed"); };
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(exportState(again, socket!), /sync failed/);
  } finally {
    failSync.mock.restore();
    syncBuiltinESMExports();
  }
  const currentName = "shares/" + added.share.id + ".json";
  const original = await again.read(currentName);
  assert.ok(original);
  const replacement = JSON.stringify({ ...JSON.parse(original), authorSub: "restored-owner" });
  await again.write(currentName, replacement);
  assert.equal((await restored.delete(added.share.id, "new")).kind, "error");
  assert.equal(await again.read(currentName), replacement);
  await again.write(currentName, original);
  const output = await exportState(again, socket!);
  const copy = await inventory(output);
  assert.deepEqual(await inventory(dir), initial);
  assert.equal(copy.has("shared-layout.json"), false);
  assert.equal(copy.has("shares/" + two.share.id + ".deleted"), true);
  assert.deepEqual(JSON.parse(copy.get("event-subscriptions.json")!), { subscriptions: [], seen: [42] });
  assert.equal((await stat(join(output, "tg-worker-token"))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(output, "tg-worker-token"), "utf8"), token);
  await symlink(join(dir, "tg-worker-token"), join(dir, "unexpected"));
  await assert.rejects(inventory(dir));
  await admin.query("UPDATE public.getmatch_state_v1 SET sealed = set_byte(sealed,0,get_byte(sealed,0) # 1)");
  await assert.rejects(again.snapshot());
  await admin.query("UPDATE public.getmatch_state_v1 SET sealed = set_byte(sealed,0,get_byte(sealed,0) # 1)");
  await again.snapshot();
  await admin.query("INSERT INTO public.getmatch_state_v1 SELECT '',sealed FROM public.getmatch_state_v1 LIMIT 1");
  await assert.rejects(again.snapshot());
  assert.equal(await new ShareStore(again).load(() => {}), null);
});

test("all file consumers use the mount pinned at startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-root-"));
  const state = await runtimeState(dir, {});
  const keeper = new WorkerTokenKeeper({ seed: null, stateDir: state, mcpUrl: "https://example.org" });
  await keeper.load();
  await rename(dir, dir + "-offline");
  await mkdir(dir);
  const hub = new EventsHub({ stateDir: state, publicUrl: "https://example.org" });
  await hub.load();
  assert.equal(hub.status().stateUnreadable, true);
});

test("offline inventory fails if the source is replaced before enumeration", async (t) => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "gm-transfer-")));
  const list = fs.readdir.bind(fs);
  const hook = t.mock.method(fs, "readdir", async (path, opts) => {
    if (path === dir) {
      await rename(dir, dir + "-offline");
      await mkdir(dir);
    }
    return list(path, opts);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(inventory(dir), /source changed/);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a state reader never follows a final symbolic link", async () => {
  const { readText } = await import("../src/state/storage.ts");
  const dir = await mkdtemp(join(tmpdir(), "gm-link-"));
  await writeFile(join(dir, "valid"), "{}");
  await symlink("valid", join(dir, "alias"));
  await assert.rejects(readText(join(dir, "alias")));
});

test("transient false absence cannot reset a file or a directory listing", async (t) => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const { storage } = await import("../src/state/storage.ts");
  const dir = await mkdtemp(join(tmpdir(), "gm-swap-"));
  const state = storage(dir);
  await state.write("event-subscriptions.json", "saved");
  await state.write("shares/example", "saved");
  const stat = fs.lstat.bind(fs);
  const list = fs.readdir.bind(fs);
  let first = true;
  const missing = t.mock.method(fs, "lstat", async (path, opts) => {
    if (first && path === join(dir, "event-subscriptions.json")) {
      first = false;
      throw Object.assign(new Error("transient"), { code: "ENOENT" });
    }
    return stat(path, opts);
  });
  let hidden = true;
  const empty = t.mock.method(fs, "readdir", async (path, opts) => {
    if (hidden && (path === join(dir, "shares") || String(path).startsWith("/proc/self/fd/"))) {
      hidden = false;
      return [];
    }
    return list(path, opts);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(state.read("event-subscriptions.json"));
    await assert.rejects(Array.fromAsync(state.listShares()));
  } finally {
    missing.mock.restore();
    empty.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a directory restored after a false empty listing cannot establish absence", async (t) => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const { storage } = await import("../src/state/storage.ts");
  for (const target of ["event-subscriptions.json", "shares"]) {
    const parent = await mkdtemp(join(tmpdir(), "gm-ancestor-"));
    const dir = join(parent, "state");
    await mkdir(dir);
    const state = storage(dir);
    await state.write("event-subscriptions.json", "{}");
    await state.write("shares/example", "{}");
    const stat = fs.lstat.bind(fs);
    const list = fs.readdir.bind(fs);
    let swapped = false;
    const missing = t.mock.method(fs, "lstat", async (path, opts) => {
      if (!swapped && path === join(dir, target)) {
        await rename(parent, parent + "-offline");
        await mkdir(dir, { recursive: true });
        swapped = true;
      }
      return stat(path, opts);
    });
    const empty = t.mock.method(fs, "readdir", async (path, opts) => {
      const names = await list(path, opts);
      if (swapped && path === dir) {
        await rename(parent, parent + "-empty");
        await rename(parent + "-offline", parent);
        swapped = false;
      }
      return names;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(target === "shares" ? Array.fromAsync(state.listShares()) : state.read(target));
    } finally {
      missing.mock.restore();
      empty.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("concurrent writers initialize one shares directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gm-create-"));
  const store = new ShareStore(dir);
  await store.load();
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.create(String(i), defaultSurface("main"))));
  assert.ok(results.every(r => r.kind === "ok"));
  assert.equal(await new ShareStore(dir).load(), 8);
});

test("a transient replacement cannot supply a read or acknowledge a clear", async (t) => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const { storage } = await import("../src/state/storage.ts");
  for (const operation of ["read", "remove"]) {
    const dir = await mkdtemp(join(tmpdir(), "gm-switch-"));
    const state = storage(dir);
    const name = "shared-layout.json";
    await state.write(name, "original");
    await mkdir(dir + "-other");
    await writeFile(join(dir + "-other", name), "other");
    const swap = async () => {
      await rename(dir, dir + "-original");
      await rename(dir + "-other", dir);
    };
    const restore = async () => {
      await rename(dir, dir + "-other");
      await rename(dir + "-original", dir);
    };
    const open = fs.open.bind(fs);
    const stat = fs.lstat.bind(fs);
    const unlink = fs.unlink.bind(fs);
    let switched = false;
    const hooks = [
      t.mock.method(fs, "open", async (path, flags) => {
        if (operation === "read" && String(path).endsWith("/" + name)) { await swap(); switched = true; }
        return open(path, flags);
      }),
      t.mock.method(fs, "lstat", async (path, opts) => {
        const info = await stat(path, opts);
        if (switched && String(path).endsWith("/" + name)) { await restore(); switched = false; }
        return info;
      }),
      t.mock.method(fs, "unlink", async path => {
        await swap();
        await unlink(path);
        await restore();
      }),
    ];
    syncBuiltinESMExports();
    try {
      if (process.platform === "linux" && operation === "remove") {
        await state.remove(name);
        assert.equal(await readFile(join(dir + "-other", name), "utf8"), "other");
        assert.equal(await state.read(name), null);
      } else {
        await assert.rejects(state[operation](name));
      }
    } finally {
      for (const hook of hooks) hook.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("removal preserves a replacement that appears after the identity check", async (t) => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const { storage } = await import("../src/state/storage.ts");
  const dir = await mkdtemp(join(tmpdir(), "gm-retire-"));
  const store = storage(dir);
  await store.write("shared-layout.json", "original");
  await writeFile(join(dir, "new"), "replacement");
  const move = fs.rename.bind(fs);
  const hook = t.mock.method(fs, "rename", async (from, to) => {
    await move(join(dir, "new"), from);
    await move(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.remove("shared-layout.json"), /identity mismatch/);
    const [retired] = await fs.readdir(dir);
    assert.equal(await readFile(join(dir, retired), "utf8"), "replacement");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});
