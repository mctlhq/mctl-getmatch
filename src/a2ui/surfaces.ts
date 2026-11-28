// In-memory surface store (demo: lost on restart, the page says so).
//
// Keys: "shared" (what anonymous visitors see), "u:<google sub>" (a signed-in
// site user), "m:<random>" (an MCP client's surface, 24 h). Every write is
// validated; an invalid surface is refused, never stored.

import { randomBytes } from "node:crypto";
import { defaultSurface, validateSurface, type Surface } from "./catalog.ts";

interface Entry {
  surface: Surface;
  rev: number;
  undo: Surface[];
  touchedAt: number;
}

const UNDO_DEPTH = 20;
const MAX_ENTRIES = 5000;
const MCP_TTL_MS = 24 * 60 * 60 * 1000;

export class SurfaceError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.slice(0, 5).join("; "));
    this.problems = problems;
  }
}

const clone = <T>(v: T): T => structuredClone(v);

export class SurfaceStore {
  private entries = new Map<string, Entry>();
  private listeners = new Map<string, Set<(s: Surface) => void>>();
  private shared: Surface = defaultSurface("main");
  private sharedRev = 1;
  private counter = 1;

  /** Changes whenever what `key` renders changes. */
  rev(key: string): number {
    return (key !== "shared" && this.entries.get(key)?.rev) || this.sharedRev;
  }

  /** The surface a key currently renders; falls back to the shared default. */
  get(key: string): Surface {
    if (key === "shared") return clone(this.shared);
    const e = this.entries.get(key);
    if (e) {
      e.touchedAt = Date.now();
      return clone(e.surface);
    }
    return clone(this.shared);
  }

  has(key: string): boolean {
    return key === "shared" || this.entries.has(key);
  }

  newMcpKey(): string {
    const key = "m:" + randomBytes(12).toString("hex");
    this.write(key, clone(this.shared), false);
    return key;
  }

  /** Validates and stores; returns the stored copy. Throws SurfaceError on invalid input. */
  set(key: string, next: Surface): Surface {
    return this.write(key, next, true);
  }

  private write(key: string, next: Surface, keepUndo: boolean): Surface {
    const problems = validateSurface(next);
    if (problems.length) throw new SurfaceError(problems);
    const stored = clone(next);
    stored.surfaceId = "main";
    const rev = ++this.counter;
    if (key === "shared") {
      this.shared = stored;
      this.sharedRev = rev;
    } else {
      const prev = this.entries.get(key);
      const undo = prev ? prev.undo : [];
      if (keepUndo) {
        undo.push(prev ? prev.surface : clone(this.shared));
        if (undo.length > UNDO_DEPTH) undo.shift();
      }
      this.entries.set(key, { surface: stored, rev, undo, touchedAt: Date.now() });
      this.evict();
    }
    this.emit(key, stored);
    return clone(stored);
  }

  undo(key: string): Surface | null {
    const e = this.entries.get(key);
    const prev = e?.undo.pop();
    if (!e || !prev) return null;
    e.surface = prev;
    e.rev = ++this.counter;
    e.touchedAt = Date.now();
    this.emit(key, prev);
    return clone(prev);
  }

  reset(key: string): Surface {
    const e = this.entries.get(key);
    const base = defaultSurface("main");
    if (e) {
      e.undo.push(e.surface);
      if (e.undo.length > UNDO_DEPTH) e.undo.shift();
      e.surface = base;
      e.rev = ++this.counter;
      e.touchedAt = Date.now();
    } else if (key === "shared") {
      this.shared = base;
      this.sharedRev = ++this.counter;
    } else {
      this.entries.set(key, { surface: base, rev: ++this.counter, undo: [], touchedAt: Date.now() });
    }
    this.emit(key, base);
    return clone(base);
  }

  subscribe(key: string, fn: (s: Surface) => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(key);
    };
  }

  private emit(key: string, s: Surface): void {
    for (const fn of this.listeners.get(key) ?? []) fn(clone(s));
    if (key === "shared") {
      // Anonymous views and users who never edited follow the shared default.
      for (const [k, set] of this.listeners) {
        if (k !== "shared" && !this.entries.has(k)) for (const fn of set) fn(clone(s));
      }
    }
  }

  private evict(): void {
    const now = Date.now();
    for (const [k, e] of this.entries) {
      if (k.startsWith("m:") && now - e.touchedAt > MCP_TTL_MS) this.entries.delete(k);
    }
    if (this.entries.size <= MAX_ENTRIES) return;
    const oldest = [...this.entries.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
    for (const [k] of oldest.slice(0, this.entries.size - MAX_ENTRIES)) this.entries.delete(k);
  }
}
