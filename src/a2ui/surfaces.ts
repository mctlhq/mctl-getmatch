// In-memory surface store. Personal layouts are lost on restart (the page says
// so); the server also saves the published shared layout to disk (shared-file.ts).
//
// Keys: "shared" (what anonymous visitors see), "u:<google sub>" (a signed-in
// site user), "m:<random><mac>" (an MCP client's surface, 24 h). Every write is
// validated; an invalid surface is refused, never stored.
//
// MCP ids are minted without storing anything: an id only takes memory once
// someone edits through it, and only ids this process minted (MAC under a
// per-process key) are accepted, so random ids cannot create entries.
// Users and MCP dashboards are capped separately, least recently used first,
// so anonymous MCP traffic can never evict a signed-in user's layout.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { defaultSurface, validateSurface, type Surface } from "./catalog.ts";
import { canonicalPlace } from "../feed/places.ts";

interface Entry {
  surface: Surface;
  rev: number;
  undo: Surface[];
  touchedAt: number;
}

const UNDO_DEPTH = 20;
const MAX_MCP = 4000;
const MAX_USERS = 2000;
const MCP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TOMBSTONES = 20_000;
const MCP_KEY = /^m:([0-9a-f]{16})([0-9a-f]{16})$/;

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
  private readonly macKey = randomBytes(32);
  // Ids whose edits were evicted, so a returning client is told, not silently
  // reset. Bounded: oldest tombstones go first (ids are ~34 bytes).
  private readonly tombstones = new Set<string>();

  private bury(key: string): void {
    this.entries.delete(key);
    if (!key.startsWith("m:")) return;
    this.tombstones.add(key);
    if (this.tombstones.size > MAX_TOMBSTONES) this.tombstones.delete(this.tombstones.values().next().value!);
  }

  wasEvicted(id: string): boolean {
    return this.tombstones.has(id);
  }

  private mac(rand: string): string {
    return createHmac("sha256", this.macKey).update(rand).digest("hex").slice(0, 16);
  }

  /** Map order is recency order: move a key to the end when it is used. */
  private touch(key: string, e: Entry): void {
    e.touchedAt = Date.now();
    this.entries.delete(key);
    this.entries.set(key, e);
  }

  /** Changes whenever what `key` renders changes. */
  rev(key: string): number {
    return (key !== "shared" && this.entries.get(key)?.rev) || this.sharedRev;
  }

  /** The surface a key currently renders; falls back to the shared default. */
  get(key: string): Surface {
    if (key === "shared") return clone(this.shared);
    const e = this.entries.get(key);
    if (e) {
      this.touch(key, e);
      return clone(e.surface);
    }
    return clone(this.shared);
  }

  has(key: string): boolean {
    return key === "shared" || this.entries.has(key);
  }

  /** A fresh MCP dashboard id. Nothing is stored until the first edit. */
  newMcpKey(): string {
    const rand = randomBytes(8).toString("hex");
    return `m:${rand}${this.mac(rand)}`;
  }

  /** True only for ids this process minted. */
  isMcpKey(id: string): boolean {
    const m = MCP_KEY.exec(id);
    if (!m) return false;
    const want = Buffer.from(this.mac(m[1]!), "hex");
    const got = Buffer.from(m[2]!, "hex");
    return want.length === got.length && timingSafeEqual(want, got);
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
    // One spelling for a place, whoever typed the filter ("Cyprus", "Лимасол"): the data uses canonical names.
    const loc = stored.ui?.filters?.location;
    if (typeof loc === "string") stored.ui.filters!.location = canonicalPlace(loc) || loc;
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
      const e: Entry = { surface: stored, rev, undo, touchedAt: Date.now() };
      this.touch(key, e);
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
    this.touch(key, e);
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
      this.touch(key, e);
    } else if (key === "shared") {
      this.shared = base;
      this.sharedRev = ++this.counter;
    } else {
      this.touch(key, { surface: base, rev: ++this.counter, undo: [], touchedAt: Date.now() });
      this.evict();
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

  /** Entry counts per namespace, for tests and /healthz-style checks. */
  counts(): { mcp: number; users: number } {
    let mcp = 0;
    for (const k of this.entries.keys()) if (k.startsWith("m:")) mcp++;
    return { mcp, users: this.entries.size - mcp };
  }

  // Oldest first by Map order; each namespace is trimmed only against its own cap.
  private evict(): void {
    const now = Date.now();
    let { mcp, users } = this.counts();
    for (const [k, e] of this.entries) {
      if (mcp <= MAX_MCP && users <= MAX_USERS) break;
      const isMcp = k.startsWith("m:");
      if (isMcp && (mcp > MAX_MCP || now - e.touchedAt > MCP_TTL_MS)) {
        this.bury(k);
        mcp--;
      } else if (!isMcp && users > MAX_USERS) {
        this.bury(k);
        users--;
      }
    }
    for (const [k, e] of this.entries) {
      if (k.startsWith("m:") && now - e.touchedAt > MCP_TTL_MS) this.bury(k);
    }
  }
}
