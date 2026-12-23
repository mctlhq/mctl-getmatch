// Logical names match the portable on-disk format, including quota markers.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Storage {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  listShares(): AsyncIterable<{ name: string; text?: string }>;
  retire(id: string, marker: string): Promise<void>;
}

export type Location = string | Storage;

// Preserve a leading BOM as data and never replace malformed bytes on import.
export async function readText(path: string): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
}

export function storage(location: Location): Storage {
  if (typeof location !== "string") return location;
  const root = location;
  const directories = new Map<string, string>();
  async function directory(path: string, allowMissing = false): Promise<boolean> {
    let info;
    try {
      info = await lstat(path, { bigint: true });
    } catch (err) {
      if (allowMissing && !directories.has(path) && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    const identity = info.dev + ":" + info.ino;
    if (!info.isDirectory() || (directories.has(path) && directories.get(path) !== identity)) {
      throw new Error("state directory changed");
    }
    directories.set(path, identity);
    return true;
  }
  // Only an absent directory entry means empty. A missing mount, dangling
  // link or an entry disappearing after inspection is a failed observation.
  async function exists(path: string): Promise<boolean> {
    let entry;
    try {
      entry = await lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (!(await lstat(dirname(path))).isDirectory()) throw new Error("missing state directory");
      return false;
    }
    if (!entry.isFile()) throw new Error("unexpected state entry");
    return true;
  }
  return {
    async read(name) {
      await directory(root);
      const path = join(root, name);
      if (dirname(path) !== root) await directory(dirname(path));
      return await exists(path) ? readText(path) : null;
    },
    async write(name, text) {
      const path = join(root, name);
      await directory(root);
      const parent = dirname(path);
      if (parent !== root && !await directory(parent, true)) {
        try {
          await mkdir(parent, { mode: 0o700 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
        await directory(parent);
      }
      const tmp = path + "." + randomBytes(6).toString("hex") + ".tmp";
      try {
        await writeFile(tmp, text, { mode: 0o600 });
        await rename(tmp, path);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
    },
    async remove(name) {
      await directory(root);
      const path = join(root, name);
      if (dirname(path) !== root) await directory(dirname(path));
      if (await exists(path)) await unlink(path);
    },
    async *listShares() {
      const path = join(root, "shares");
      await directory(root);
      if (await directory(path, true)) {
        for (const name of await readdir(path)) yield { name };
      }
    },
    async retire(id, marker) {
      // A failed unlink must never refund a share creation.
      const path = join(root, "shares", id + ".json");
      await directory(root);
      await directory(dirname(path));
      if (!await exists(path)) throw new Error("missing indexed share");
      await this.write("shares/" + id + ".deleted", marker);
      await unlink(path);
    },
  };
}

export async function required(store: Storage, name: string): Promise<string> {
  const text = await store.read(name);
  if (text === null) throw new Error("indexed state record missing");
  return text;
}
