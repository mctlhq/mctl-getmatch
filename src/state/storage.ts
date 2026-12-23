// Logical names match the portable on-disk format, including quota markers.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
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
  return {
    async read(name) {
      try {
        return await readText(join(root, name));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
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
      try {
        for (const name of await readdir(join(root, "shares"))) yield { name };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
    },
    async retire(id, marker) {
      // A failed unlink must never refund a share creation.
      await this.write("shares/" + id + ".deleted", marker);
      await this.remove("shares/" + id + ".json");
    },
  };
}

export async function required(store: Storage, name: string): Promise<string> {
  const text = await store.read(name);
  if (text === null) throw new Error("indexed state record missing");
  return text;
}
