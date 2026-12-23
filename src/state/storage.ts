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
  // Only an absent directory entry means empty. A missing mount, dangling
  // link or an entry disappearing after inspection is a failed observation.
  async function exists(path: string, directory = false): Promise<boolean> {
    let entry;
    try {
      entry = await lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (!(await lstat(dirname(path))).isDirectory()) throw new Error("missing state directory");
      return false;
    }
    if (directory ? !entry.isDirectory() : !entry.isFile()) throw new Error("unexpected state entry");
    return true;
  }
  return {
    async read(name) {
      const path = join(root, name);
      return await exists(path) ? readText(path) : null;
    },
    async write(name, text) {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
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
      await rm(join(root, name), { force: true });
    },
    async *listShares() {
      const path = join(root, "shares");
      if (await exists(path, true)) {
        for (const name of await readdir(path)) yield { name };
      }
    },
    async retire(id, marker) {
      // A failed unlink must never refund a share creation.
      const path = join(root, "shares", id + ".json");
      if (!await exists(dirname(path), true) || !await exists(path)) throw new Error("missing indexed share");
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
