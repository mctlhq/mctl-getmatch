// MCP Events for the job feed: one event, vacancy.posted, delivered by webhook.
//
// Spoken in two dialects that differ only in how they are advertised and in
// one error code (src/mcp/server.ts wires both):
//   - SEP-3415 (Final): capabilities.extensions["io.modelcontextprotocol/events"];
//   - OpenAI MCP Events (ChatGPT Work chats, dots): capabilities.events.
// ChatGPT supports webhook delivery only, so that is the only mode offered.
//
// What a subscription holds: the event filters (stack, location, salary floor,
// ...), never a resume; the callback URL and its signing secret. They live in
// STATE_DIR/event-subscriptions.json (0600) next to the other demo state.
//
// The server is anonymous, so a subscription is not tied to an account. What
// keeps it from being turned against third parties: every callback must echo a
// signed challenge before anything is delivered, only public HTTPS hosts are
// reached (src/events/webhook.ts), and subscriptions and deliveries are capped.

import { createHash } from "node:crypto";
import { savedTime, storage, type Location, type Storage } from "../state/storage.ts";
import type { Filters } from "../a2ui/catalog.ts";
import type { Vacancy } from "../feed/parse.ts";
import type { FeedSnapshot } from "../feed/store.ts";
import { matchesFilters, salaryEUR } from "../feed/suggest.ts";
import { listed } from "../feed/listing.ts";
import { salaryText, windowVacancies } from "../feed/whatsnew.ts";
import { CallbackUrlError, checkCallbackUrl, decodeSecret, headersFor, safePost, verifyCallback, withDeadline, type WebhookSender } from "./webhook.ts";

export const EVENT_NAME = "vacancy.posted";
export const SEP_EXTENSION = "io.modelcontextprotocol/events";
/** OpenAI MCP Events; SEP-3415 renumbered it to -32027. */
export const CALLBACK_ERROR_OPENAI = -32015;
export const CALLBACK_ERROR_SEP = -32027;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DEFAULT_TTL = 7 * DAY;
const MAX_TTL = 30 * DAY;
const MIN_TTL = HOUR;
/** Clock difference allowed between the writer of a state file and its reader. */
const CLOCK_SLACK = DAY;
/**
 * Earlier releases read the clock twice in subscribe(): once for the
 * expiry, then for createdAt. A subscription with the shortest TTL could be
 * saved a few milliseconds under createdAt + MIN_TTL. A minute covers it.
 */
const WRITE_GAP = 60_000;
const MAX_SUBSCRIPTIONS = 200;
const MAX_PER_HOST = 50;
const MAX_DELIVERIES_PER_HOUR = 60;
/** Roles counted as "already posted"; a role older than the window cannot come back as new. */
const SEEN_WINDOW_DAYS = 14;
/**
 * Failed verifications are what abuse looks like (a POST to a host that did not ask
 * for it), so only failures are counted: a domain whose callbacks keep failing is
 * refused for the hour, and past the global count only domains that have verified
 * before are still tried. A busy, legitimate receiver (all ChatGPT users share one
 * domain) never spends either budget.
 */
const FAILURES_PER_SITE_PER_HOUR = 10;
const FAILURES_PER_HOUR = 200;
/** Verifications in flight per domain: a slot is taken before the POST, so concurrency cannot get around the counts. */
const INFLIGHT_PER_SITE = 5;
/** A host that has verified before gets a higher failure cap, never none: trust is per exact host, so a shared suffix (vercel.app, co.uk) is not trusted as a whole. */
const FAILURES_PER_KNOWN_HOST_PER_HOUR = 100;
const MAX_TRUSTED_HOSTS = 2_000;
const RETRY_DELAYS = [30_000, 2 * 60_000, 10 * 60_000, HOUR];

export class EventsError extends Error {
  readonly code: number;
  readonly data?: Record<string, unknown>;
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export interface VacancyFilter {
  stack?: string[];
  location?: string;
  format?: "office" | "hybrid" | "remote";
  relocation?: boolean;
  minSalaryEUR?: number;
  query?: string;
}

export const ARGUMENTS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    stack: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 10, description: "Every one of these skills must be listed, e.g. [\"Go\", \"Kubernetes\"]." },
    location: { type: "string", maxLength: 60, description: "Country or city, in English or Russian, e.g. \"Cyprus\" or \"Белград\"." },
    format: { type: "string", enum: ["office", "hybrid", "remote"] },
    relocation: { type: "boolean", description: "true: only roles that offer relocation." },
    minSalaryEUR: { type: "number", minimum: 0, maximum: 100000, description: "Monthly floor in EUR (midpoint of the posted range at demo rates)." },
    query: { type: "string", maxLength: 60, description: "Words in the title, e.g. \"AI Infrastructure\"." },
  },
} as const;

export const PAYLOAD_SCHEMA = {
  type: "object",
  required: ["id", "title", "company", "postedAt", "location", "format", "relocation", "stack", "dashboardUrl"],
  properties: {
    id: { type: "integer", description: "Role id in the job feed." },
    title: { type: "string" },
    company: { type: "string" },
    postedAt: { type: "string", format: "date-time" },
    salary: { type: ["string", "null"], description: "As posted, e.g. \"5,000–7,000 EUR/month\"." },
    salaryEURMonthly: { type: ["number", "null"] },
    location: { type: "string" },
    countries: { type: "array", items: { type: "string" } },
    format: { type: "string" },
    relocation: { type: "boolean" },
    stack: { type: "array", items: { type: "string" } },
    english: { type: ["string", "null"] },
    deadline: { type: ["string", "null"] },
    vacancyUrl: { type: ["string", "null"], description: "The role's public page on getmatch.ru, when its post linked one." },
    dashboardUrl: { type: "string" },
    applyVia: { type: "string" },
  },
} as const;

export function eventsList() {
  return {
    resultType: "complete",
    events: [
      {
        name: EVENT_NAME,
        description:
          "A new role was posted to the public IT job feed and matches the subscription's filters (all optional: stack, location, format, relocation, minSalaryEUR, query). " +
          "Each delivery carries one role: title, company, salary, location, stack and short excerpts.",
        delivery: ["webhook"],
        inputSchema: ARGUMENTS_SCHEMA,
        payloadSchema: PAYLOAD_SCHEMA,
      },
    ],
    nextCursor: null,
  };
}

interface Subscription {
  id: string;
  name: string;
  args: VacancyFilter;
  url: string;
  secret: string;
  createdAt: string;
  refreshBefore: number;
  delivered: number;
}

interface StateFile {
  subscriptions: Subscription[];
  /** Role ids already announced or present at the first look; null until the first readable feed. */
  seen: number[] | null;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const invalid = (message: string) => new EventsError(-32602, message);

export function parseFilter(raw: unknown): VacancyFilter {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid("arguments must be an object");
  const a = raw as Record<string, unknown>;
  const out: VacancyFilter = {};
  for (const k of Object.keys(a)) if (!(k in ARGUMENTS_SCHEMA.properties)) throw invalid(`unknown argument ${k}`);
  const str = (k: string, max: number) => {
    const v = a[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || !v.trim() || v.length > max) throw invalid(`${k} must be a non-empty string up to ${max} characters`);
    return v.trim();
  };
  if (a.stack !== undefined) {
    if (!Array.isArray(a.stack) || a.stack.length > 10 || !a.stack.every((s) => typeof s === "string" && s.trim() && s.length <= 40)) {
      throw invalid("stack must be up to 10 skill names");
    }
    const stack = [...new Set((a.stack as string[]).map((s) => s.trim()))].sort((x, y) => x.localeCompare(y));
    if (stack.length) out.stack = stack;
  }
  const location = str("location", 60);
  if (location) out.location = location;
  const query = str("query", 60);
  if (query) out.query = query;
  if (a.format !== undefined) {
    if (a.format !== "office" && a.format !== "hybrid" && a.format !== "remote") throw invalid("format must be office, hybrid or remote");
    out.format = a.format;
  }
  if (a.relocation !== undefined) {
    if (typeof a.relocation !== "boolean") throw invalid("relocation must be a boolean");
    out.relocation = a.relocation;
  }
  if (a.minSalaryEUR !== undefined) {
    if (typeof a.minSalaryEUR !== "number" || !Number.isFinite(a.minSalaryEUR) || a.minSalaryEUR < 0 || a.minSalaryEUR > 100_000) {
      throw invalid("minSalaryEUR must be a number from 0 to 100000");
    }
    out.minSalaryEUR = a.minSalaryEUR;
  }
  return out;
}

export function payloadFor(v: Vacancy, publicUrl: string) {
  return {
    id: v.id,
    title: v.title,
    company: v.company,
    postedAt: v.date,
    salary: salaryText(v),
    salaryEURMonthly: (() => {
      const e = salaryEUR(v);
      return e === null ? null : Math.round(e);
    })(),
    location: v.location,
    countries: v.countries,
    format: v.format,
    relocation: v.relocation,
    stack: v.stack,
    english: v.english,
    deadline: v.deadline,
    vacancyUrl: v.url,
    dashboardUrl: publicUrl,
    applyVia: "the @g_jobbot bot in Telegram",
  };
}

interface Job {
  sub: string;
  registration: Subscription;
  eventId: string;
  body: string;
  attempt: number;
}

export interface EventsStatus {
  subscriptions: number | null;
  delivered: number;
  failed: number;
  dropped: number;
  /** The state file could not be read at start; subscriptions made before then are lost. */
  stateUnreadable: boolean;
}

export interface HubOptions {
  stateDir: Location | null;
  publicUrl: string;
  send?: WebhookSender;
  now?: () => number;
  /** Test hook: run retries now instead of on a timer. */
  schedule?: (fn: () => void, ms: number) => void;
}

export class EventsHub {
  private readonly committing = new WeakMap<Subscription, Promise<void>>();
  private subs = new Map<string, Subscription>();
  private seen: Set<number> | null = null;
  private readonly file: Storage | null;
  private readonly send: WebhookSender;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private readonly publicUrl: string;
  private readonly recent = new Map<string, number[]>();
  private saving: Promise<void> = Promise.resolve();
  private counters = { delivered: 0, failed: 0, dropped: 0 };
  private stateUnreadable = false;
  private readonly failures = new Map<string, number[]>();
  private globalFailures: number[] = [];
  private readonly inflight = new Map<string, number>();
  private globalInflight = 0;
  /** Exact hosts with at least one verified callback. */
  private readonly goodHosts = new Set<string>();

  constructor(opts: HubOptions) {
    this.file = opts.stateDir ? storage(opts.stateDir) : null;
    this.send = opts.send ?? safePost;
    this.now = opts.now ?? Date.now;
    this.schedule = opts.schedule ?? ((fn, ms) => void setTimeout(fn, ms).unref());
    this.publicUrl = opts.publicUrl;
  }

  static validateState(text: string, now = Date.now()): void {
    const s = JSON.parse(text) as StateFile;
    if (!Array.isArray(s.subscriptions) || s.subscriptions.length > MAX_SUBSCRIPTIONS ||
        !(s.seen === null || (Array.isArray(s.seen) && s.seen.every(Number.isSafeInteger)))) throw new Error("invalid event state");
    const ids = new Set<string>();
    for (const sub of s.subscriptions) {
      const created = savedTime(sub.createdAt);
      // subscribe() sets the expiry to its clock plus a TTL between MIN_TTL
      // and MAX_TTL. A number outside that window is damage, not an expiry:
      // load() would drop the subscription as expired, or keep it for good.
      // The window is as wide as any release could save, WRITE_GAP included.
      const lapses = created !== null && typeof sub.refreshBefore === "number" &&
        sub.refreshBefore >= created + MIN_TTL - WRITE_GAP && sub.refreshBefore <= now + MAX_TTL + CLOCK_SLACK;
      if (sub.name !== EVENT_NAME || typeof sub.secret !== "string" || !decodeSecret(sub.secret) ||
          typeof sub.url !== "string" || checkCallbackUrl(sub.url).href !== sub.url ||
          !lapses || !Number.isSafeInteger(sub.delivered) || sub.delivered < 0 ||
          !sub.args || sub.id !== EventsHub.idFor(parseFilter(sub.args), sub.url) || ids.has(sub.id)) {
        throw new Error("invalid subscription");
      }
      ids.add(sub.id);
    }
  }

  async load(): Promise<void> {
    if (!this.file) return;
    let text: string;
    try {
      const saved = await this.file.read("event-subscriptions.json");
      if (saved === null) return;
      text = saved;
    } catch (err) {
      this.stateUnreadable = true;
      log("error", "events state unreadable; events disabled", {});
      return;
    }
    try {
      const now = this.now();
      EventsHub.validateState(text, now);
      const s = JSON.parse(text) as StateFile;
      for (const sub of s.subscriptions ?? []) {
        if (sub.refreshBefore <= now) continue;
        this.subs.set(sub.id, sub);
        this.trustHost(new URL(sub.url).host);
      }
      this.seen = Array.isArray(s.seen) ? new Set(s.seen) : null;
    } catch (err) {
      this.stateUnreadable = true;
      log("error", "events state unreadable; events disabled", {});
    }
  }

  status(): EventsStatus {
    this.expire();
    return { subscriptions: this.stateUnreadable ? null : this.subs.size, ...this.counters, stateUnreadable: this.stateUnreadable };
  }

  private expire(): void {
    const now = this.now();
    for (const [id, s] of this.subs) if (s.refreshBefore <= now) this.subs.delete(id);
  }

  private persist(): Promise<void> {
    if (!this.file) return Promise.resolve();
    const file = this.file;
    const state: StateFile = { subscriptions: [...this.subs.values()], seen: this.seen ? [...this.seen] : null };
    const text = JSON.stringify(state);
    const run = async () => {
      try {
        if (this.stateUnreadable) return;
        await file.write("event-subscriptions.json", text);
      } catch {
        // Memory can no longer be assumed to match disk. Freeze requests,
        // snapshots and pending deliveries until a restart reloads the file.
        this.stateUnreadable = true;
        log("error", "events state not saved; events disabled", {});
      }
    };
    this.saving = this.saving.then(run, run);
    return this.saving;
  }

  private parseDelivery(params: Record<string, unknown>, needSecret: boolean): { url: URL; secret: string; key: Buffer | null } {
    const d = params.delivery as Record<string, unknown> | undefined;
    if (!d || typeof d !== "object") throw invalid("delivery is required");
    if (d.mode !== "webhook") throw new EventsError(-32602, "only webhook delivery is supported", { supported: ["webhook"] });
    if (typeof d.url !== "string") throw invalid("delivery.url is required");
    let url: URL;
    try {
      url = checkCallbackUrl(d.url);
    } catch (err) {
      throw invalid((err as CallbackUrlError).message);
    }
    if (!needSecret) return { url, secret: "", key: null };
    const key = typeof d.secret === "string" ? decodeSecret(d.secret) : null;
    if (!key) throw invalid("delivery.secret must be whsec_<base64> of 24 to 64 bytes");
    return { url, secret: d.secret as string, key };
  }

  private requireState(): void {
    if (this.stateUnreadable) throw new EventsError(-32000, "event state unavailable");
  }

  private checkName(params: Record<string, unknown>): void {
    this.requireState();
    if (params.name !== EVENT_NAME) throw new EventsError(-32602, `unknown event ${String(params.name)}`, { events: [EVENT_NAME] });
  }

  static idFor(args: VacancyFilter, url: string): string {
    return "sub_" + createHash("sha256").update(`anonymous|${EVENT_NAME}|${canonical(args)}|${url}`).digest("hex").slice(0, 32);
  }

  async subscribe(params: Record<string, unknown>, dialect: "sep" | "openai" = "openai") {
    this.checkName(params);
    const args = parseFilter(params.arguments);
    const { url, secret, key } = this.parseDelivery(params, true);
    const id = EventsHub.idFor(args, url.href);
    this.expire();
    const existing = this.subs.get(id);
    if (!existing) this.checkCaps(url);
    // A new subscription, or a new secret, proves again that the callback wants these deliveries.
    if (!existing || existing.secret !== secret) {
      const site = siteOf(url.hostname);
      if (!this.reserve(site, url.host)) throw new EventsError(-32000, "too many failed subscription attempts; try again later");
      let failure: Awaited<ReturnType<typeof verifyCallback>>;
      try {
        failure = await verifyCallback(this.send, url.href, key!, id);
      } finally {
        this.release(site);
      }
      if (failure) {
        this.recordFailure(site, url.host);
        log("info", "events: callback verification failed", { host: url.host, reason: failure });
        throw new EventsError(dialect === "sep" ? CALLBACK_ERROR_SEP : CALLBACK_ERROR_OPENAI, "callback verification failed", { reason: failure });
      }
    }
    this.requireState();
    if (!existing || existing.secret !== secret) this.trustHost(url.host);
    // Read again: other subscribes, this one's twin included, may have
    // completed while this one was verifying.
    this.expire();
    const current = this.subs.get(id);
    if (!current) this.checkCaps(url);
    const ttlRaw = params.ttlMs;
    const ttl = typeof ttlRaw === "number" && Number.isFinite(ttlRaw) ? Math.min(Math.max(ttlRaw, MIN_TTL), MAX_TTL) : ttlRaw === null ? MAX_TTL : DEFAULT_TTL;
    // One clock reading for both times, so that what is saved here always
    // has refreshBefore >= createdAt + MIN_TTL and passes validateState().
    const now = this.now();
    const refreshBefore = now + ttl;
    const made = new Date(now).toISOString();
    // Keep outstanding deliveries tied to the same registration on a
    // simple TTL refresh. Rotation or unsubscribe starts a new lifetime.
    const registration: Subscription = current && current.secret === secret ? current : {
      id,
      name: EVENT_NAME,
      args,
      url: url.href,
      secret,
      createdAt: current?.createdAt ?? made,
      refreshBefore,
      delivered: current?.delivered ?? 0,
    };
    // A clock that stepped back since the first subscribe would leave
    // createdAt ahead of this refresh: pull it back so the state still loads.
    const created = savedTime(registration.createdAt);
    if (created === null || created > now) registration.createdAt = made;
    registration.refreshBefore = refreshBefore;
    this.subs.set(id, registration);
    const committed = this.persist();
    this.committing.set(registration, committed);
    await committed;
    if (this.committing.get(registration) === committed) this.committing.delete(registration);
    this.requireState();
    log("info", current ? "events: subscription refreshed" : "events: subscribed", { id, host: url.host, filters: Object.keys(args) });
    // No replay: a subscription hears about roles posted after it starts.
    return { resultType: "complete", id, refreshBefore: new Date(refreshBefore).toISOString(), cursor: null, truncated: false };
  }

  /**
   * Takes a verification slot synchronously, before any await, so concurrency
   * cannot get around the counts. Per domain (last two labels): at most 5 in
   * flight. An unknown host is bounded by failures plus attempts in flight: 10 per
   * domain and 200 in total. A host that has verified before is bounded only by
   * its own failures (100 an hour), so junk elsewhere cannot lock it out, and
   * failures others provoke against it need ten times the effort.
   */
  private reserve(site: string, host: string): boolean {
    const now = this.now();
    const live = (k: string) => {
      const v = (this.failures.get(k) ?? []).filter((t) => now - t < HOUR);
      this.failures.set(k, v);
      return v.length;
    };
    this.globalFailures = this.globalFailures.filter((t) => now - t < HOUR);
    const inflight = this.inflight.get(site) ?? 0;
    if (inflight >= INFLIGHT_PER_SITE) return false;
    if (this.goodHosts.has(host)) {
      if (live("host:" + host) + inflight >= FAILURES_PER_KNOWN_HOST_PER_HOUR) return false;
    } else {
      if (live("site:" + site) + inflight >= FAILURES_PER_SITE_PER_HOUR) return false;
      if (this.globalFailures.length + this.globalInflight >= FAILURES_PER_HOUR) return false;
    }
    this.inflight.set(site, inflight + 1);
    this.globalInflight++;
    return true;
  }

  /** Bounded: the oldest trusted host goes first (Set keeps insertion order). */
  private trustHost(host: string): void {
    this.goodHosts.delete(host);
    this.goodHosts.add(host);
    if (this.goodHosts.size > MAX_TRUSTED_HOSTS) this.goodHosts.delete(this.goodHosts.values().next().value!);
  }

  private release(site: string): void {
    const n = (this.inflight.get(site) ?? 1) - 1;
    if (n > 0) this.inflight.set(site, n);
    else this.inflight.delete(site);
    this.globalInflight--;
  }

  private recordFailure(site: string, host: string): void {
    const now = this.now();
    for (const k of ["site:" + site, "host:" + host]) this.failures.set(k, [...(this.failures.get(k) ?? []), now]);
    this.globalFailures.push(now);
    if (this.failures.size > 5_000) for (const [k, v] of this.failures) if (!v.some((t) => now - t < HOUR)) this.failures.delete(k);
  }

  private checkCaps(url: URL): void {
    if (this.subs.size >= MAX_SUBSCRIPTIONS) throw new EventsError(-32000, "subscription limit reached on this server");
    const sameHost = [...this.subs.values()].filter((s) => new URL(s.url).host === url.host).length;
    if (sameHost >= MAX_PER_HOST) throw new EventsError(-32000, "subscription limit reached for this callback host");
  }

  async unsubscribe(params: Record<string, unknown>) {
    this.checkName(params);
    const args = parseFilter(params.arguments);
    const { url } = this.parseDelivery(params, false);
    const id = EventsHub.idFor(args, url.href);
    if (this.subs.delete(id)) {
      await this.persist();
      this.requireState();
      log("info", "events: unsubscribed", { id, host: url.host });
    } else {
      await this.saving;
      this.requireState();
    }
    return { resultType: "complete" };
  }

  /**
   * Called on every feed refresh. Roles not seen before are announced to the
   * subscriptions they match. An unreadable feed says nothing and changes nothing;
   * the first readable one only records what is already there.
   */
  onSnapshot(snap: FeedSnapshot): void {
    if (this.stateUnreadable) return;
    if (snap.status !== "ok" && snap.status !== "stale") return;
    const now = this.now();
    // Seen bookkeeping covers archived roles as well; only the announcement skips them,
    // so one archived and then unknown again (the listing cache is not persisted) stays seen.
    const window = windowVacancies(snap.vacancies, now - SEEN_WINDOW_DAYS * DAY, now);
    const first = this.seen === null;
    const seen = this.seen ?? new Set<number>();
    const unseen = first ? [] : window.filter((v) => !seen.has(v.id));
    const fresh = unseen.filter(listed);
    // Keep only ids still in the window, so the set does not grow without bound.
    const next = new Set(window.map((v) => v.id));
    const changed = first || unseen.length > 0 || next.size !== seen.size;
    this.seen = next;
    if (changed) void this.persist();
    if (!fresh.length) return;
    this.expire();
    for (const v of fresh.reverse()) {
      const body = payloadFor(v, this.publicUrl);
      for (const sub of this.subs.values()) {
        if (!matchesFilters(v, sub.args as Filters)) continue;
        const eventId = "evt_" + createHash("sha256").update(`${sub.id}|${v.id}`).digest("hex").slice(0, 32);
        const msg = JSON.stringify({ eventId, name: EVENT_NAME, timestamp: new Date(now).toISOString(), data: body, cursor: null });
        void this.deliver({ sub: sub.id, registration: sub, eventId, body: msg, attempt: 0 });
      }
    }
  }

  private allowDelivery(subId: string): boolean {
    const now = this.now();
    const times = (this.recent.get(subId) ?? []).filter((t) => now - t < HOUR);
    if (times.length >= MAX_DELIVERIES_PER_HOUR) {
      this.recent.set(subId, times);
      return false;
    }
    times.push(now);
    this.recent.set(subId, times);
    return true;
  }

  private async deliver(job: Job): Promise<void> {
    while (this.committing.has(job.registration)) {
      await this.committing.get(job.registration);
    }
    if (this.stateUnreadable) return;
    const sub = this.subs.get(job.sub);
    if (sub !== job.registration) return;
    if (!sub || sub.refreshBefore <= this.now()) return;
    if (job.attempt === 0 && !this.allowDelivery(sub.id)) {
      this.counters.dropped++;
      log("warn", "events: delivery rate cap reached, event dropped", { id: sub.id, eventId: job.eventId });
      return;
    }
    const key = decodeSecret(sub.secret)!;
    let status = 0;
    let error: string | null = null;
    try {
      // Same eventId on every attempt; timestamp and signature are fresh.
      status = (await withDeadline(this.send(sub.url, headersFor(key, job.eventId, sub.id, job.body, this.now()), job.body), 11_000)).status;
    } catch (err) {
      error = (err as Error).message;
    }
    if (status >= 200 && status < 300) {
      this.counters.delivered++;
      sub.delivered++;
      log("info", "events: delivered", { id: sub.id, eventId: job.eventId, attempt: job.attempt });
      return;
    }
    if (status === 410 && this.subs.get(sub.id) === sub && !this.stateUnreadable) {
      // The receiver says the subscription is gone: stop for good.
      this.subs.delete(sub.id);
      void this.persist();
      this.counters.failed++;
      log("info", "events: callback answered 410, subscription removed", { id: sub.id });
      return;
    }
    const retry = status !== 413 && !(status >= 300 && status < 400) && job.attempt < RETRY_DELAYS.length;
    log("warn", "events: delivery failed", { id: sub.id, eventId: job.eventId, attempt: job.attempt, status, error, retry });
    if (retry) {
      this.schedule(() => void this.deliver({ ...job, attempt: job.attempt + 1 }), RETRY_DELAYS[job.attempt]!);
      return;
    }
    this.counters.failed++;
  }

  /** Finish queued state writes before closing the database. */
  async flush(): Promise<void> {
    await this.saving;
  }
}

/** "a1.evil.example" -> "evil.example". Not the public suffix list: a cheap bound, not an identity. */
export function siteOf(hostname: string): string {
  return hostname.toLowerCase().split(".").slice(-2).join(".");
}

function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown>): void {
  (level === "info" ? console.log : console.error)(JSON.stringify({ level, msg, ...fields }));
}
