// Shareable layouts: a signed-in visitor snapshots their surface (components +
// the `ui` view state) and gets a link /s/<id> that anyone can open read-only
// over the live feed.
//
// What is stored per share: the id, the validated surface, the author's Google
// `sub` (never an email or a name) and createdAt. Nothing else.
//
// Persistence: one JSON file per share under STATE_DIR/shares/, written
// atomically (temp file + rename). Without STATE_DIR the store is in memory
// only and says so (`persistent: false`).
//
// The index (id -> author, createdAt) is loaded once at startup and is the
// authority on which ids exist. Reads keep "could not observe" apart from
// "absent" end to end:
// - an id that is not in the index is absent (404);
// - an id in the index whose file cannot be read, is not JSON or does not
//   validate is an error, never a 404;
// - a share directory that cannot be listed at startup makes the whole store
//   unavailable: reads, creates and deletes all answer with an error, never
//   with "no shares";
// - only ENOENT on the directory itself means "nothing was ever shared".
//
// Deleting a share leaves a small marker, <id>.deleted ({authorSub,
// createdAt}), for as long as the share still counts against its author's
// daily budget; load() drops markers older than a day. Without it a restart
// would forget deleted shares and refund the budget. A marker that cannot be
// read leaves the budget unknown, so new shares are refused (reads still work).

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateSurface, type Surface } from "./catalog.ts";

export const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;
export const MAX_SHARE_BYTES = 64 * 1024;
export const MAX_SHARES = 2000;
export const MAX_SHARES_PER_USER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ShareRecord {
  id: string;
  surface: Surface;
  authorSub: string;
  createdAt: string;
}

interface IndexEntry {
  authorSub: string | null; // null: the file is there but could not be read
  createdAt: string | null;
  /** Why the file could not be read; set only for broken entries. */
  broken?: string;
}

export type ShareRead =
  | { kind: "ok"; share: ShareRecord }
  | { kind: "absent" }
  | { kind: "error"; message: string };

export type ShareCreate =
  | { kind: "ok"; share: ShareRecord }
  | { kind: "invalid"; problems: string[] }
  | { kind: "too-large"; bytes: number }
  | { kind: "user-limit" }
  | { kind: "full" }
  | { kind: "error"; message: string };

export type ShareDelete = { kind: "ok" } | { kind: "absent" } | { kind: "forbidden" } | { kind: "error"; message: string };

export interface ShareStoreOptions {
  maxBytes?: number;
  maxTotal?: number;
  perUserDay?: number;
  now?: () => number;
}

/** A fresh unguessable id: 128 random bits, base64url (22 chars). */
export function newShareId(): string {
  return randomBytes(16).toString("base64url");
}

function parseRecord(id: string, text: string): ShareRecord | string {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return "not JSON";
  }
  const o = v as Partial<ShareRecord> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return "not an object";
  if (o.id !== id) return "id does not match the file name";
  if (typeof o.authorSub !== "string" || !o.authorSub) return "no author";
  if (typeof o.createdAt !== "string" || Number.isNaN(Date.parse(o.createdAt))) return "no createdAt";
  const problems = validateSurface(o.surface);
  if (problems.length) return `invalid layout: ${problems.slice(0, 3).join("; ")}`;
  return { id, surface: o.surface as Surface, authorSub: o.authorSub, createdAt: o.createdAt };
}

export class ShareStore {
  /** Directory holding one file per share; null keeps shares in memory only. */
  private readonly dir: string | null;
  private readonly maxBytes: number;
  private readonly maxTotal: number;
  private readonly perUserDay: number;
  private readonly now: () => number;
  private readonly index = new Map<string, IndexEntry>();
  /** In-memory mode only: the records themselves. */
  private readonly memory = new Map<string, ShareRecord>();
  /** Creation times per author, deleted shares included: deleting does not refund the daily budget. */
  private readonly created = new Map<string, number[]>();
  private readonly removedListeners = new Map<string, Set<() => void>>();
  /** Set when the share directory could not be listed: nothing about shares is known. */
  private unavailable: string | null = null;
  /** Set when a deletion marker could not be read: the daily budgets are unknown. */
  private budgetUnknown: string | null = null;
  /** A disk-backed store knows nothing until load() has listed the directory. */
  private loaded: boolean;

  constructor(stateDir: string | null, opts: ShareStoreOptions = {}) {
    this.dir = stateDir ? join(stateDir, "shares") : null;
    this.maxBytes = opts.maxBytes ?? MAX_SHARE_BYTES;
    this.maxTotal = opts.maxTotal ?? MAX_SHARES;
    this.perUserDay = opts.perUserDay ?? MAX_SHARES_PER_USER_DAY;
    this.now = opts.now ?? Date.now;
    this.loaded = this.dir === null;
  }

  get persistent(): boolean {
    return this.dir !== null;
  }

  /** Why the store cannot answer, or null when it can. */
  get error(): string | null {
    if (!this.loaded) return "the share store is not loaded yet";
    return this.unavailable;
  }

  /**
   * Startup: build the index from disk. Returns the number of shares found.
   * Never throws: a directory that cannot be listed marks the store
   * unavailable, and an unreadable file becomes a broken entry.
   */
  async load(log: (line: string) => void = console.error): Promise<number> {
    this.index.clear();
    this.created.clear();
    this.unavailable = null;
    this.budgetUnknown = null;
    this.loaded = true;
    if (!this.dir) return 0;
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      this.unavailable = `cannot list ${this.dir}: ${(err as Error).message}`;
      log(JSON.stringify({ level: "error", msg: "share store unavailable", error: this.unavailable }));
      return 0;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue; // temp files of an interrupted write
      const id = name.slice(0, -".json".length);
      if (!SHARE_ID.test(id)) continue;
      let parsed: ShareRecord | string;
      try {
        parsed = parseRecord(id, await readFile(join(this.dir, name), "utf8"));
      } catch (err) {
        parsed = `cannot read: ${(err as Error).message}`;
      }
      if (typeof parsed === "string") {
        // Kept in the index: the id exists, its content is unknown. It counts
        // against the total and reads as an error, never as "no such link".
        this.index.set(id, { authorSub: null, createdAt: null, broken: parsed });
        log(JSON.stringify({ level: "error", msg: "shared layout unreadable", id, error: parsed }));
        continue;
      }
      this.index.set(id, { authorSub: parsed.authorSub, createdAt: parsed.createdAt });
      this.noteCreated(parsed.authorSub, Date.parse(parsed.createdAt));
    }
    // Second pass, so a marker next to a share that is still there (a delete
    // that wrote the marker but failed to remove the file) is not counted twice.
    const since = this.now() - DAY_MS;
    for (const name of names) {
      if (!name.endsWith(".deleted")) continue;
      const id = name.slice(0, -".deleted".length);
      if (!SHARE_ID.test(id) || this.index.has(id)) continue;
      let m: { authorSub?: unknown; createdAt?: unknown };
      try {
        m = JSON.parse(await readFile(join(this.dir, name), "utf8")) as typeof m;
        if (!m || typeof m.authorSub !== "string" || typeof m.createdAt !== "string" || Number.isNaN(Date.parse(m.createdAt))) throw new Error("malformed");
      } catch (err) {
        this.budgetUnknown = `deletion marker ${name} is unreadable: ${(err as Error).message}`;
        log(JSON.stringify({ level: "error", msg: "share budgets unknown, new shares refused", error: this.budgetUnknown }));
        continue;
      }
      const at = Date.parse(m.createdAt);
      if (at > since) this.noteCreated(m.authorSub, at);
      else await rm(join(this.dir, name), { force: true }).catch(() => undefined);
    }
    return this.index.size;
  }

  private file(id: string): string {
    return join(this.dir!, `${id}.json`);
  }

  private noteCreated(sub: string, at: number): void {
    const list = this.created.get(sub) ?? [];
    list.push(at);
    this.created.set(sub, list);
  }

  private recentBy(sub: string): number {
    const since = this.now() - DAY_MS;
    const list = (this.created.get(sub) ?? []).filter((t) => t > since);
    if (list.length) this.created.set(sub, list);
    else this.created.delete(sub);
    return list.length;
  }

  /** Snapshots a surface for an author. The surface is validated and size-capped. */
  async create(authorSub: string, surface: Surface): Promise<ShareCreate> {
    const err = this.error ?? this.budgetUnknown;
    if (err) return { kind: "error", message: err };
    const problems = validateSurface(surface);
    if (problems.length) return { kind: "invalid", problems };
    const id = newShareId();
    const share: ShareRecord = {
      id,
      surface: { ...structuredClone(surface), surfaceId: "main" },
      authorSub,
      createdAt: new Date(this.now()).toISOString(),
    };
    const text = JSON.stringify(share);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.maxBytes) return { kind: "too-large", bytes };
    if (this.recentBy(authorSub) >= this.perUserDay) return { kind: "user-limit" };
    if (this.index.size >= this.maxTotal) return { kind: "full" };
    // Reserve the slot before the first await so overlapping requests cannot
    // both pass the caps; released again if the write fails.
    const at = this.now();
    this.index.set(id, { authorSub, createdAt: share.createdAt });
    this.noteCreated(authorSub, at);
    if (!this.dir) {
      this.memory.set(id, structuredClone(share));
      return { kind: "ok", share: structuredClone(share) };
    }
    const tmp = `${this.file(id)}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, this.file(id));
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      this.index.delete(id);
      const list = this.created.get(authorSub);
      const i = list?.lastIndexOf(at) ?? -1;
      if (list && i >= 0) list.splice(i, 1);
      return { kind: "error", message: `not saved: ${(e as Error).message}` };
    }
    return { kind: "ok", share: structuredClone(share) };
  }

  /** Reads one share. A malformed id is absent; an indexed id that cannot be read is an error. */
  async get(id: string): Promise<ShareRead> {
    const err = this.error;
    if (err) return { kind: "error", message: err };
    if (!SHARE_ID.test(id)) return { kind: "absent" };
    const entry = this.index.get(id);
    if (!entry) return { kind: "absent" };
    if (entry.broken) return { kind: "error", message: `shared layout ${id} is unreadable: ${entry.broken}` };
    if (!this.dir) {
      const rec = this.memory.get(id);
      if (!rec) return { kind: "error", message: `shared layout ${id} is indexed but missing from memory` };
      return { kind: "ok", share: structuredClone(rec) };
    }
    let text: string;
    try {
      text = await readFile(this.file(id), "utf8");
    } catch (e) {
      // The index says it exists, so even ENOENT here is "could not observe".
      return { kind: "error", message: `cannot read shared layout ${id}: ${(e as Error).message}` };
    }
    const parsed = parseRecord(id, text);
    if (typeof parsed === "string") return { kind: "error", message: `shared layout ${id} is unreadable: ${parsed}` };
    return { kind: "ok", share: parsed };
  }

  /** The caller's own shares, newest first. Throws when the store cannot answer. */
  listBy(authorSub: string): Array<{ id: string; createdAt: string }> {
    const err = this.error;
    if (err) throw new Error(err);
    const out: Array<{ id: string; createdAt: string }> = [];
    for (const [id, e] of this.index) if (e.authorSub === authorSub && e.createdAt) out.push({ id, createdAt: e.createdAt });
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Deletes a share; only its author may. */
  async delete(id: string, authorSub: string): Promise<ShareDelete> {
    const err = this.error;
    if (err) return { kind: "error", message: err };
    if (!SHARE_ID.test(id)) return { kind: "absent" };
    const entry = this.index.get(id);
    if (!entry) return { kind: "absent" };
    // A broken entry has no known author, so nobody can prove ownership.
    if (entry.broken || entry.authorSub === null) return { kind: "error", message: `shared layout ${id} is unreadable; its author cannot be verified` };
    if (entry.authorSub !== authorSub) return { kind: "forbidden" };
    if (this.dir) {
      // The marker first: if it cannot be written, the share stays and the
      // delete reports an error, rather than refunding the budget on restart.
      const marker = join(this.dir, `${id}.deleted`);
      const tmp = `${marker}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify({ authorSub: entry.authorSub, createdAt: entry.createdAt }), { mode: 0o600 });
        await rename(tmp, marker);
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => undefined);
        return { kind: "error", message: `not removed: ${(e as Error).message}` };
      }
      try {
        await rm(this.file(id));
      } catch (e) {
        // ENOENT: the file is already gone, which is the state we wanted.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "error", message: `not removed: ${(e as Error).message}` };
      }
    }
    this.index.delete(id);
    this.memory.delete(id);
    for (const fn of this.removedListeners.get(id) ?? []) fn();
    this.removedListeners.delete(id);
    return { kind: "ok" };
  }

  /** Called once if the share is deleted (open read-only views close on it). */
  onRemoved(id: string, fn: () => void): () => void {
    let set = this.removedListeners.get(id);
    if (!set) {
      set = new Set();
      this.removedListeners.set(id, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.removedListeners.delete(id);
    };
  }

  /** For tests and logs. */
  size(): number {
    return this.index.size;
  }
}
