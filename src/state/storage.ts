// Logical names match the portable on-disk format, including quota markers.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, opendir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface Storage {
  readonly backend: "file" | "postgres";
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  listShares(): AsyncIterable<{ name: string; text?: string }>;
  retire(id: string, marker: string): Promise<void>;
}

export type Location = string | Storage;

// Preserve a leading BOM as data and never replace malformed bytes on import.
export async function readText(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("expected a regular file");
    const data = await file.readFile();
    const after = await lstat(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) {
      throw new Error("changed state entry");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } finally {
    await file.close();
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export function storage(location: Location, initial?: { dev: bigint; ino: bigint }): Storage {
  if (typeof location !== "string") return location;
  const root = location;
  const directories = new Map<string, string>();
  if (initial) directories.set(root, initial.dev + ":" + initial.ino);
  async function version(path: string) {
    const s = await lstat(path, { bigint: true });
    return [s.dev, s.ino, s.ctimeNs, s.mtimeNs].join(":");
  }
  // Hold the parent open across the lookup. If a containing directory is
  // renamed and restored, a second path lookup alone can miss the old entry.
  async function probe(path: string, allowMissing: boolean) {
    if (!allowMissing) return lstat(path, { bigint: true });
    const parent = dirname(path);
    const before = await version(parent);
    const listing = await opendir(parent);
    try {
      await verifyParent(path);
      try {
        return await lstat(path, { bigint: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const name = basename(path);
      if ((await readdir(parent)).includes(name)) throw new Error("inconsistent state inventory");
      for (let entry = await listing.read(); entry; entry = await listing.read()) {
        if (entry.name === name) throw new Error("inconsistent pinned inventory");
      }
      await pinned(path, async target => {
        const names = await readdir(dirname(target));
        if (names.includes(name)) throw new Error("inconsistent descriptor inventory");
      });
      if (before !== await version(parent)) throw new Error("parent changed during lookup");
      return null;
    } finally {
      await listing.close();
    }
  }
  async function directory(path: string, allowMissing = false): Promise<boolean> {
    const info = await probe(path, allowMissing && !directories.has(path));
    if (!info) return false;
    const identity = info.dev + ":" + info.ino;
    if (!info.isDirectory() || (directories.has(path) && directories.get(path) !== identity)) {
      throw new Error("state directory changed");
    }
    directories.set(path, identity);
    return true;
  }
  async function verifyParent(path: string): Promise<void> {
    if (dirname(path) !== root) await directory(dirname(path));
    await directory(root);
  }
  // Only an absent directory entry means empty. A missing mount, dangling
  // link or an entry disappearing after inspection is a failed observation.
  async function exists(path: string): Promise<boolean> {
    const entry = await probe(path, true);
    if (!entry) return false;
    if (!entry.isFile()) throw new Error("unexpected state entry");
    return true;
  }
  // Linux containers have procfs. Resolve the basename under a held
  // directory descriptor, even when an ancestor is renamed mid-operation.
  // On development hosts without procfs require an exclusive, stable tree.
  async function pinned<T>(path: string, operation: (target: string, handle: FileHandle) => Promise<T>): Promise<T> {
    await verifyParent(path);
    const parent = dirname(path);
    const handle = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const s = await handle.stat({ bigint: true });
      if (directories.get(parent) !== s.dev + ":" + s.ino) throw new Error("unexpected directory");
      const target = process.platform === "linux" ? join("/proc/self/fd", String(handle.fd), basename(path)) : path;
      const result = await operation(target, handle);
      await verifyParent(path);
      return result;
    } finally {
      await handle.close();
    }
  }
  async function checkInterrupted(path: string) {
    if (basename(path) !== "shared-layout.json") return;
    await pinned(path, async target => {
      if ((await readdir(dirname(target))).some(n => n.startsWith("shared-layout.json.") && n.endsWith(".retiring"))) {
        throw new Error("interrupted layout removal; manual recovery required");
      }
    });
  }
  async function removeChecked(path: string, target: string, expected?: string) {
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (expected !== undefined && before.dev + ":" + before.ino + ":" + before.ctimeNs + ":" + before.mtimeNs !== expected) throw new Error("share changed during retirement");
      if (!before.isFile() || before.nlink !== 1n) throw new Error("unexpected file identity");
      const content = await file.readFile();
      await verifyParent(path);
      // Move the entry out of the public name first. Preserve a mismatched
      // entry for recovery instead of unlinking a concurrently restored file.
      const retired = target + "." + randomBytes(16).toString("hex") + ".retiring";
      await rename(target, retired);
      const moved = await lstat(retired, { bigint: true });
      if (moved.dev !== before.dev || moved.ino !== before.ino) throw new Error("retirement identity mismatch");
      if (moved.mtimeNs !== before.mtimeNs || !content.equals(await readFile(retired))) {
        throw new Error("retired content changed");
      }
      await unlink(retired);
      const after = await file.stat({ bigint: true });
      if (after.nlink !== 0n || after.mtimeNs !== before.mtimeNs || after.size !== before.size) {
        throw new Error("removal outcome unknown");
      }
    } finally {
      await file.close();
    }
  }
  const files: Storage = {
    backend: "file",
    async read(name) {
      await directory(root);
      const path = join(root, name);
      await checkInterrupted(path);
      await verifyParent(path);
      const before = await version(dirname(path));
      if (!await exists(path)) return null;
      const record = await version(path);
      const text = await pinned(path, async target => {
        if (await version(target) !== record) throw new Error("record changed before read");
        const result = await readText(target);
        if (await version(target) !== record) throw new Error("record changed during read");
        return result;
      });
      if (before !== await version(dirname(path))) throw new Error("state changed during read");
      return text;
    },
    async write(name, text) {
      const path = join(root, name);
      await directory(root);
      await checkInterrupted(path);
      const parent = dirname(path);
      if (parent !== root && !directories.has(parent)) {
        await pinned(parent, async (target, handle) => {
          try {
            await mkdir(target, { mode: 0o700 });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          }
          await handle.sync();
        });
      }
      await verifyParent(path);
      await pinned(path, async (target, handle) => {
        const tmp = target + "." + randomBytes(6).toString("hex") + ".tmp";
        try {
          await writeFile(tmp, text, { mode: 0o600, flag: "wx", flush: true });
          await verifyParent(path);
          await rename(tmp, target);
          await handle.sync();
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") await rm(tmp, { force: true }).catch(() => undefined);
          throw err;
        }
      });
    },
    async remove(name) {
      await directory(root);
      const path = join(root, name);
      if (dirname(path) !== root) await directory(dirname(path));
      await checkInterrupted(path);
      const present = await exists(path);
      await pinned(path, async (target, handle) => {
        if (present) await removeChecked(path, target);
        await handle.sync();
      });
      await verifyParent(path);
      if (await exists(path)) throw new Error("removal not confirmed");
    },
    async *listShares() {
      const path = join(root, "shares");
      await directory(root);
      if (await directory(path, true)) {
        const before = await lstat(path, { bigint: true });
        const inventory = () => pinned(join(path, ".inventory"), async target =>
          (await readdir(dirname(target))).sort());
        const names = await inventory();
        for (const name of names) yield { name };
        await directory(path);
        const after = await inventory();
        if (before.ctimeNs !== (await lstat(path, { bigint: true })).ctimeNs ||
            names.length !== after.length || names.some((name, i) => name !== after[i])) {
          throw new Error("share inventory changed during enumeration");
        }
      }
      await directory(root);
    },
    async retire(id, marker) {
      // A failed unlink must never refund a share creation.
      const path = join(root, "shares", id + ".json");
      await directory(root);
      await directory(dirname(path));
      if (!await exists(path)) throw new Error("missing indexed share");
      const expected = await version(path);
      const share = JSON.parse(await required(this, "shares/" + id + ".json"));
      const owner = JSON.parse(marker);
      if (share.id !== id || share.authorSub !== owner.authorSub || share.createdAt !== owner.createdAt ||
          await version(path) !== expected) throw new Error("share identity changed");
      const markerName = "shares/" + id + ".deleted";
      const prior = await this.read(markerName);
      if (prior === null) {
        await this.write(markerName, marker);
      } else {
        const a = JSON.parse(prior);
        const b = JSON.parse(marker);
        if (a.authorSub !== b.authorSub || a.createdAt !== b.createdAt) throw new Error("conflicting deletion marker");
      }
      await verifyParent(path);
      await pinned(path, async (target, handle) => {
        await removeChecked(path, target, expected);
        await handle.sync();
      });
      await verifyParent(path);
      if (await exists(path)) throw new Error("removal not confirmed");
    },
  };
  // Directory generations cover sibling entries. Serialize file operations
  // so our own writes never invalidate another request's observation.
  // listShares runs only during startup, before requests are accepted.
  let pending = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = pending.then(fn);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }
  return {
    ...files,
    read: name => serial(() => files.read(name)),
    write: (name, text) => serial(() => files.write(name, text)),
    remove: name => serial(() => files.remove(name)),
    retire: (id, marker) => serial(() => files.retire(id, marker)),
  };
}

/**
 * A time this service saved, in milliseconds, or null. Every writer uses
 * toISOString(), so only that exact form is read back. Date.parse() alone also
 * takes "1" or "2026", and a damaged value would then pass for an old date.
 */
export function savedTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value ? at : null;
}

export async function required(store: Storage, name: string): Promise<string> {
  const text = await store.read(name);
  if (text === null) throw new Error("indexed state record missing");
  return text;
}
