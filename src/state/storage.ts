// Logical names match the portable on-disk format, including quota markers.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Storage {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
  listShares(): Promise<string[]>;
  retire(id: string, marker: string): Promise<void>;
}

export type Location = string | Storage;

export function storage(location: Location): Storage {
  if (typeof location !== "string") return location;
  const root = location;
  return {
    async read(name) {
      try {
        return await readFile(join(root, name), "utf8");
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
    async listShares() {
      try {
        return await readdir(join(root, "shares"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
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
