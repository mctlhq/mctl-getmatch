// Feed cache: backfills history once, then polls the newest page.
//
// A failed read never turns into "zero vacancies": the last good data stays,
// and status says whether it is fresh ("ok"), old ("stale"), or whether there
// has never been a successful read ("loading" / "unavailable").

import { readFile } from "node:fs/promises";
import { offerId, type ListingChecker } from "./listing.ts";
import { parseFeed, type OtherCategory, type RawPost, type Vacancy } from "./parse.ts";
import type { MessagesPage, TgFeedSource } from "./tgclient.ts";

export type FeedStatus = "loading" | "ok" | "stale" | "unavailable";

export interface FeedSnapshot {
  status: FeedStatus;
  source: string;
  fetchedAt: string | null;
  lastAttemptAt: string | null;
  vacancies: Vacancy[];
  otherPosts: Record<OtherCategory, number>;
}

const MAX_POSTS = 3000;

export class FeedStore {
  private posts = new Map<number, RawPost>();
  private snapshot: FeedSnapshot;
  private listeners = new Set<(s: FeedSnapshot) => void>();
  private backfilled = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<boolean> | null = null;
  private readonly src: TgFeedSource;
  private readonly peer: string;
  private readonly backfillPages: number;
  private readonly listings: ListingChecker | null;

  constructor(src: TgFeedSource, peer: string, backfillPages = 5, listings: ListingChecker | null = null) {
    this.src = src;
    this.peer = peer;
    this.backfillPages = backfillPages;
    this.listings = listings;
    this.snapshot = {
      status: "loading",
      source: peer,
      fetchedAt: null,
      lastAttemptAt: null,
      vacancies: [],
      otherPosts: { survey: 0, promo: 0, other: 0 },
    };
  }

  get(): FeedSnapshot {
    return this.snapshot;
  }

  onChange(fn: (s: FeedSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private publish(next: FeedSnapshot): void {
    this.snapshot = next;
    for (const fn of this.listeners) fn(next);
  }

  /** One refresh cycle; concurrent callers share it. Returns true when the read succeeded. */
  refresh(): Promise<boolean> {
    this.inFlight ??= this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<boolean> {
    const attempt = new Date().toISOString();
    try {
      if (!this.backfilled) {
        let before: number | undefined;
        for (let i = 0; i < this.backfillPages; i++) {
          const page: MessagesPage = await this.src.getMessages(this.peer, 200, before);
          for (const p of page.posts) this.posts.set(p.id, p);
          if (page.nextBeforeId === null) break;
          before = page.nextBeforeId;
        }
        this.backfilled = true;
      } else {
        const page = await this.src.getMessages(this.peer, 50);
        for (const p of page.posts) this.posts.set(p.id, p);
      }
    } catch (err) {
      const hasData = this.snapshot.fetchedAt !== null;
      console.error(JSON.stringify({ level: "warn", msg: "feed read failed", error: (err as Error).message }));
      this.publish({ ...this.snapshot, status: hasData ? "stale" : "unavailable", lastAttemptAt: attempt });
      return false;
    }
    if (this.posts.size > MAX_POSTS) {
      const keep = [...this.posts.keys()].sort((a, b) => b - a).slice(0, MAX_POSTS);
      const kept = new Map<number, RawPost>();
      for (const id of keep) kept.set(id, this.posts.get(id)!);
      this.posts = kept;
    }
    const parsed = parseFeed([...this.posts.values()]);
    this.publish({
      status: "ok",
      source: this.peer,
      fetchedAt: attempt,
      lastAttemptAt: attempt,
      vacancies: this.withListings(parsed.vacancies),
      otherPosts: parsed.other,
    });
    void this.checkListings();
    return true;
  }

  private withListings(vacancies: Vacancy[]): Vacancy[] {
    const l = this.listings;
    return l ? vacancies.map((v) => ({ ...v, listing: l.get(offerId(v.url)) })) : vacancies;
  }

  /**
   * Asks getmatch.ru about the linked roles that are due, newest first, and republishes
   * the snapshot when an answer changed. Resolves when the sweep is done (tests await it).
   */
  async checkListings(): Promise<void> {
    if (!this.listings) return;
    const ids = [...this.snapshot.vacancies]
      .sort((a, b) => (a.date < b.date ? 1 : -1))
      .map((v) => offerId(v.url))
      .filter((id): id is number => id !== null);
    if (!ids.length) return;
    if (await this.listings.sweep(ids)) this.publish({ ...this.snapshot, vacancies: this.withListings(this.snapshot.vacancies) });
  }

  start(intervalMs: number): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

/** Dev/test source: serves a JSON file shaped like a get_messages payload. */
export class FixtureSource implements TgFeedSource {
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  async getMessages(): Promise<MessagesPage> {
    const raw = JSON.parse(await readFile(this.path, "utf8")) as { messages: RawPost[] };
    return { posts: raw.messages, nextBeforeId: null };
  }
}
