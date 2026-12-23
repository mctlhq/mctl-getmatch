// The layout the owner published with /share, kept on disk so it survives a
// restart or a deploy. One small JSON file, written atomically (temp file +
// rename). Only the shared layout is kept: personal layouts stay in memory.
//
// A file that exists but cannot be read or does not validate is an error the
// caller logs, never "nothing was published": the page then falls back to the
// default layout, says so in the log and in the owner's status, and the next
// /share overwrites it.

import { savedTime, storage, type Location, type Storage } from "../state/storage.ts";
import { validateSurface, type Surface } from "./catalog.ts";
import type { SurfaceStore } from "./surfaces.ts";

export interface SharedLayout {
  surface: Surface;
  publishedAt: string;
}

export class SharedLayoutError extends Error {}

export class SharedLayoutFile {
  private readonly store: Storage;
  private readonly path = "shared-layout.json";
  // save and clear run one at a time, in call order: the server updates memory
  // synchronously before queueing the write, so the last write on disk is the
  // last layout in memory even when two clicks overlap.
  private queue: Promise<unknown> = Promise.resolve();
  constructor(dir: Location) {
    this.store = storage(dir);
  }

  /** null only when no file exists; a broken file throws SharedLayoutError. */
  async load(): Promise<SharedLayout | null> {
    let text: string;
    try {
      const saved = await this.store.read(this.path);
      if (saved === null) return null;
      text = saved;
    } catch (err) {
      throw new SharedLayoutError(`cannot read ${this.path}: ${(err as Error).message}`);
    }
    return parseLayout(text);
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  save(layout: SharedLayout): Promise<void> {
    return this.serial(() => this.store.write(this.path, JSON.stringify(layout)));
  }

  clear(): Promise<void> {
    return this.serial(() => this.store.remove(this.path));
  }
}

export function parseLayout(text: string): SharedLayout {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new SharedLayoutError(`shared-layout.json is not JSON`);
  }
  const o = v as Partial<SharedLayout> | null;
  if (!o || typeof o !== "object" || typeof o.publishedAt !== "string" || savedTime(o.publishedAt) === null) throw new SharedLayoutError(`shared-layout.json has invalid publishedAt`);
  const problems = validateSurface(o.surface);
  if (problems.length) throw new SharedLayoutError(`shared-layout.json holds an invalid layout: ${problems.slice(0, 3).join("; ")}`);
  return { surface: o.surface as Surface, publishedAt: o.publishedAt };
}

/** What the startup restore found. `unreadable` is a file that exists but could not be used. */
export interface SharedRestore {
  publishedAt: string | null;
  unreadable: boolean;
}

/**
 * Startup: put the saved layout back into the store. A broken file is logged
 * at error level and reported as `unreadable`, so the owner's status says the
 * published layout could not be read instead of "visitors see the default":
 * it is never read as "nothing was published" silently.
 */
export async function restoreShared(file: SharedLayoutFile, surfaces: SurfaceStore, log: (line: string) => void = console.error): Promise<SharedRestore> {
  let saved: SharedLayout | null;
  try {
    saved = await file.load();
  } catch (err) {
    log(JSON.stringify({ level: "error", msg: "shared layout NOT restored, serving the default", error: (err as Error).message }));
    return { publishedAt: null, unreadable: true };
  }
  if (!saved) return { publishedAt: null, unreadable: false };
  surfaces.set("shared", saved.surface);
  return { publishedAt: saved.publishedAt, unreadable: false };
}
