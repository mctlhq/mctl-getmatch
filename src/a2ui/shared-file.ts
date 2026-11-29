// The layout the owner published with /share, kept on disk so it survives a
// restart or a deploy. One small JSON file, written atomically (temp file +
// rename). Only the shared layout is kept: personal layouts stay in memory.
//
// A file that exists but cannot be read or does not validate is an error the
// caller logs, never "nothing was published": the page then falls back to the
// default layout and says so in the log, and the next /share overwrites it.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateSurface, type Surface } from "./catalog.ts";

export interface SharedLayout {
  surface: Surface;
  publishedAt: string;
}

export class SharedLayoutError extends Error {}

export class SharedLayoutFile {
  private readonly path: string;
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    this.path = join(dir, "shared-layout.json");
  }

  /** null only when no file exists; a broken file throws SharedLayoutError. */
  async load(): Promise<SharedLayout | null> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new SharedLayoutError(`cannot read ${this.path}: ${(err as Error).message}`);
    }
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new SharedLayoutError(`${this.path} is not JSON`);
    }
    const o = v as Partial<SharedLayout> | null;
    if (!o || typeof o !== "object" || typeof o.publishedAt !== "string") throw new SharedLayoutError(`${this.path} has no publishedAt`);
    const problems = validateSurface(o.surface);
    if (problems.length) throw new SharedLayoutError(`${this.path} holds an invalid layout: ${problems.slice(0, 3).join("; ")}`);
    return { surface: o.surface as Surface, publishedAt: o.publishedAt };
  }

  async save(layout: SharedLayout): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(layout), { mode: 0o600 });
    await rename(tmp, this.path);
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
}
