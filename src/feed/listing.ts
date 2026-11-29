// Whether a role is still open on getmatch.ru.
//
// A post that links its getmatch.ru page lets us read that public page (its
// robots.txt allows /vacancies/ and disallows /api/, so the page is what we
// read). The page carries the offer's data with `is_active`; only that flag is
// read and nothing else is kept. "closed" needs the provider to say so:
// `is_active: false` for this offer. A timeout, an error status, a redirect or a
// page without the flag (a missing offer is served as a 200 page without it, so
// is a changed layout) is a failed read: a role never answered for stays
// "unknown" and is shown like an open one (a read we could not make is never a
// role we hide); a role answered for before keeps that last answer, like a stale
// feed keeps its data, and is asked again after the retry delay.

export type Listing = "open" | "closed" | "unknown";

const PAGE_BASE = "https://getmatch.ru/vacancies/";
/** Vacancy pages are about 450 KB; anything far past that is not one. */
const MAX_PAGE_BYTES = 3_000_000;
const PAGE = /^https:\/\/getmatch\.ru\/vacancies\/(\d{1,9})(?:-[a-z0-9-]{1,200})?\/?$/;

/** The getmatch offer id of a vacancy page URL, or null for anything else. */
export function offerId(url: string | null | undefined): number | null {
  const m = typeof url === "string" ? PAGE.exec(url) : null;
  return m ? Number(m[1]) : null;
}

/** False only when getmatch.ru said the role is closed; an unknown role counts as listed. */
export function listed(v: { listing?: Listing }): boolean {
  return v.listing !== "closed";
}

export type ListingFetch = (id: number) => Promise<Listing>;

/**
 * The `is_active` flag of offer `id` in its page's embedded data, or null when
 * the page does not state it. The data is JSON inside a script string, so quotes
 * are backslash-escaped; text a vacancy's author wrote is escaped once more and
 * cannot match. Only flat keys may precede the flag, so it is the offer's own.
 */
export function pageListing(html: string, id: number): Listing | null {
  const re = new RegExp(
    String.raw`\\"vacancySlug\\":\\"${id}(?:-[a-z0-9-]*)?\\",\\"initialVacancy\\":\{[^{}\[\]]*?\\"is_active\\":(true|false)`,
  );
  const m = re.exec(html);
  return m ? (m[1] === "true" ? "open" : "closed") : null;
}

async function readCapped(res: Response, max: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body ?? []) {
    size += c.byteLength;
    if (size > max) throw new Error("page too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads the offer's page once. Throws on anything that is not a clear answer. */
export async function fetchListing(id: number, fetchImpl: typeof fetch = fetch): Promise<Listing> {
  const res = await fetchImpl(PAGE_BASE + id, {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: { accept: "text/html", "user-agent": "mctl-jobfeed/1 (+https://gm.mctl.ai)" },
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`getmatch vacancy ${id}: HTTP ${res.status}`);
  }
  const listing = pageListing(await readCapped(res, MAX_PAGE_BYTES), id);
  if (!listing) throw new Error(`getmatch vacancy ${id}: no is_active flag`);
  return listing;
}

export interface ListingOptions {
  /** Re-ask about an open role after this long; roles close all the time. */
  openTtlMs?: number;
  /** Re-ask about a closed one after this long; reopening is rare. */
  closedTtlMs?: number;
  /** Retry a failed read after this long. */
  retryMs?: number;
  /** Most requests one sweep sends, newest roles first. */
  perSweep?: number;
}

interface Entry {
  listing: Listing;
  checkedAt: number;
  /** Set when the last read failed; the entry is then due again after the retry delay. */
  failedAt?: number;
}

/** Cache of answers plus a polite, bounded sweep over the ids the feed links. */
export class ListingChecker {
  private readonly entries = new Map<number, Entry>();
  private readonly ask: ListingFetch;
  private readonly openTtl: number;
  private readonly closedTtl: number;
  private readonly retry: number;
  private readonly perSweep: number;
  private running: Promise<boolean> | null = null;

  constructor(ask: ListingFetch = (id) => fetchListing(id), o: ListingOptions = {}) {
    this.ask = ask;
    this.openTtl = o.openTtlMs ?? 6 * 3600_000;
    this.closedTtl = o.closedTtlMs ?? 24 * 3600_000;
    this.retry = o.retryMs ?? 30 * 60_000;
    this.perSweep = o.perSweep ?? 20;
  }

  /** The last answer for an id; "unknown" when never asked or the last read failed. */
  get(id: number | null): Listing {
    return id === null ? "unknown" : (this.entries.get(id)?.listing ?? "unknown");
  }

  private due(id: number, now: number): boolean {
    const e = this.entries.get(id);
    if (!e) return true;
    if (e.failedAt !== undefined) return now - e.failedAt >= this.retry;
    const ttl = e.listing === "open" ? this.openTtl : e.listing === "closed" ? this.closedTtl : this.retry;
    return now - e.checkedAt >= ttl;
  }

  /**
   * Asks about the ids that are due (in the given order, at most perSweep of them, one
   * at a time). Resolves true when any answer changed. Concurrent callers share a sweep.
   */
  sweep(ids: number[], now = Date.now()): Promise<boolean> {
    this.running ??= this.doSweep(ids, now).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doSweep(ids: number[], now: number): Promise<boolean> {
    const todo = [...new Set(ids)].filter((id) => this.due(id, now)).slice(0, this.perSweep);
    let changed = false;
    for (const id of todo) {
      const prev = this.entries.get(id);
      try {
        const listing = await this.ask(id);
        this.entries.set(id, { listing, checkedAt: now });
        if (listing !== (prev?.listing ?? "unknown")) changed = true;
      } catch (err) {
        console.error(JSON.stringify({ level: "warn", msg: "listing check failed", id, error: (err as Error).message }));
        this.entries.set(id, { listing: prev?.listing ?? "unknown", checkedAt: prev?.checkedAt ?? now, failedAt: now });
      }
    }
    return changed;
  }
}
