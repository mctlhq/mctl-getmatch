// "What is new since …": the roles posted after a moment, optionally scored
// against a profile. A pure function over a feed snapshot, shared by the MCP
// tool, the subscribable resource and the tests.
//
// "Could not read the feed" and "nothing new" are different answers and are
// never folded into each other: a snapshot with no data says so.

import { listed } from "./listing.ts";
import { scoreAll, type Match, type Profile } from "../match/rank.ts";
import type { Vacancy } from "./parse.ts";
import type { FeedSnapshot, FeedStatus } from "./store.ts";

export const WHATS_NEW_URI = "jobfeed://vacancies/new";
/** The subscribable resource covers this many days. */
export const RESOURCE_DAYS = 7;
export const DEFAULT_DAYS = 7;
export const MAX_DAYS = 90;
const MAX_ITEMS = 50;

export interface NewRole {
  id: number;
  title: string;
  company: string;
  /** Newest post of the role. */
  date: string;
  /** True when the role was first posted before `since` and came back as a repost. */
  repost: boolean;
  salary: string | null;
  location: string;
  format: string;
  relocation: boolean;
  stack: string[];
  deadline: string | null;
  /** The role's getmatch.ru page, when its post linked one. */
  url: string | null;
  /** Present when a profile was given: the role's score against it (0 = shares no skill). */
  score?: number;
  reasons?: string[];
}

export interface WhatsNew {
  /** Whether the feed could be read; "unknown" means nothing below says anything about the market. */
  state: "ok" | "stale" | "unknown";
  feed: { status: FeedStatus; fetchedAt: string | null };
  since: string;
  /** Roles posted after `since` (not past a deadline), before any profile filter. */
  newCount: number;
  roles: NewRole[];
  /** Only with a profile. */
  profile?: Profile;
  minScore?: number;
  /** Of newCount, how many reach minScore. */
  matching?: number;
  /** With a profile: of newCount, those stating no stack, so never scored. */
  unranked?: number;
  truncated: boolean;
}

export class WhatsNewError extends Error {}

/** `since` as given (ISO date or date-time) or `days` back from now; bounded to MAX_DAYS. */
export function resolveSince(opts: { since?: string; days?: number }, now: number): number {
  const floor = now - MAX_DAYS * 86_400_000;
  if (opts.since !== undefined) {
    const t = Date.parse(opts.since);
    if (Number.isNaN(t)) throw new WhatsNewError(`since is not a date: ${opts.since.slice(0, 40)}`);
    if (t > now) throw new WhatsNewError("since is in the future");
    return Math.max(t, floor);
  }
  const days = opts.days ?? DEFAULT_DAYS;
  return now - Math.min(Math.max(days, 0), MAX_DAYS) * 86_400_000;
}

export function salaryText(v: Vacancy): string | null {
  if (!v.currency || (v.salaryMin === null && v.salaryMax === null)) return null;
  const f = (n: number) => n.toLocaleString("en-GB");
  const range = v.salaryMin !== null && v.salaryMax !== null ? `${f(v.salaryMin)}–${f(v.salaryMax)}` : v.salaryMin !== null ? `from ${f(v.salaryMin)}` : `up to ${f(v.salaryMax!)}`;
  return `${range} ${v.currency}/month`;
}

/**
 * Roles posted after sinceMs and not past a stated deadline, newest first; uncapped.
 * Whatever getmatch.ru says about them: "already seen" bookkeeping uses this, so a
 * role that is archived, then unknown again (a restart, a 404 that passes), is not
 * mistaken for a new one.
 */
export function windowVacancies(all: Vacancy[], sinceMs: number, now: number): Vacancy[] {
  return all
    .filter((v) => Date.parse(v.date) > sinceMs && !(v.deadline && Date.parse(v.deadline) < now))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
}

/** The roles of windowVacancies that are not archived on getmatch.ru: what is shown and announced. */
export function freshVacancies(all: Vacancy[], sinceMs: number, now: number): Vacancy[] {
  return windowVacancies(all, sinceMs, now).filter(listed);
}

export function whatsNew(
  snap: FeedSnapshot,
  opts: { since?: string; days?: number; profile?: string; minScore?: number; limit?: number },
  now = Date.now(),
): WhatsNew {
  const sinceMs = resolveSince(opts, now);
  const since = new Date(sinceMs).toISOString();
  const feed = { status: snap.status, fetchedAt: snap.fetchedAt };
  const known = snap.status === "ok" || snap.status === "stale";
  if (!known) return { state: "unknown", feed, since, newCount: 0, roles: [], truncated: false };

  const fresh = freshVacancies(snap.vacancies, sinceMs, now);

  const toRole = (v: Vacancy): NewRole => ({
    id: v.id,
    title: v.title,
    company: v.company,
    date: v.date,
    repost: Date.parse(v.firstPosted) <= sinceMs,
    salary: salaryText(v),
    location: v.location,
    format: v.format,
    relocation: v.relocation,
    stack: v.stack,
    deadline: v.deadline,
    url: v.url,
  });
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), MAX_ITEMS);
  const base = { state: snap.status === "stale" ? ("stale" as const) : ("ok" as const), feed, since, newCount: fresh.length };

  if (opts.profile === undefined) {
    return { ...base, roles: fresh.slice(0, limit).map(toRole), truncated: fresh.length > limit };
  }
  // Scored against every open role, so a score here means what it means in jobfeed_match_vacancies.
  const scored = scoreAll(snap.vacancies, opts.profile, now);
  const byId = new Map<number, Match>(scored.matches.map((m) => [m.id, m]));
  const minScore = Math.min(Math.max(opts.minScore ?? 0, 0), 100);
  const hits = fresh
    .map((v) => ({ v, m: byId.get(v.id) }))
    .filter((x) => (x.m?.score ?? 0) >= minScore && (minScore > 0 || x.m))
    .sort((a, b) => (b.m?.score ?? 0) - (a.m?.score ?? 0) || (a.v.date < b.v.date ? 1 : -1));
  return {
    ...base,
    profile: scored.profile,
    minScore,
    matching: hits.length,
    unranked: fresh.filter((v) => !v.stack.length).length,
    roles: hits.slice(0, limit).map(({ v, m }) => ({ ...toRole(v), score: m?.score ?? 0, reasons: m?.reasons.map((r) => r.text) ?? [] })),
    truncated: hits.length > limit,
  };
}

const day = (iso: string) => iso.slice(0, 10);

/** Plain text for chat hosts: says which of "could not read", "nothing new" and "N new" it is. */
export function whatsNewText(r: WhatsNew, publicUrl: string): string {
  if (r.state === "unknown") {
    return "The job feed could not be read right now, so this says nothing about new roles. It is not the same as nothing new; ask again later.";
  }
  const lines: string[] = [];
  if (r.state === "stale") lines.push(`The last feed refresh failed; this is the feed as of ${r.feed.fetchedAt}.`);
  if (!r.newCount) {
    lines.push(`No new roles since ${day(r.since)}.`);
  } else if (r.profile) {
    const p = r.profile;
    const read = [p.skills.join(", ") || "no known skills", p.grade, p.salaryEur ? `~€${p.salaryEur}/mo` : null].filter(Boolean).join(" · ");
    lines.push(
      r.matching
        ? `${r.newCount} new role(s) since ${day(r.since)}; ${r.matching} score ${r.minScore || 1}+ for the profile (read as: ${read}):`
        : `${r.newCount} new role(s) since ${day(r.since)}, none scoring ${r.minScore || 1}+ for the profile (read as: ${read}).`,
    );
  } else {
    lines.push(`${r.newCount} new role(s) since ${day(r.since)}:`);
  }
  for (const v of r.roles) {
    const bits = [v.salary, v.location, v.format !== "unknown" ? v.format : null, v.relocation ? "relocation" : null].filter(Boolean).join(", ");
    const score = v.score !== undefined ? `[${v.score}/100] ` : "";
    lines.push(`- ${score}${v.title} @ ${v.company} (${day(v.date)}${v.repost ? ", reposted" : ""})${bits ? ": " + bits : ""}${v.deadline ? `; apply by ${day(v.deadline)}` : ""}${v.url ? ` ${v.url}` : ""}`);
  }
  if (r.unranked) lines.push(`${r.unranked} of the new role(s) state no stack and were not scored.`);
  if (r.truncated) lines.push(`(more not shown; narrow with min_score or a later since)`);
  lines.push(`Apply on the role's getmatch.ru page where a link is given. Dashboard: ${publicUrl}`);
  return lines.join("\n");
}

/** Ids of the roles the subscribable resource lists; a new id is what a subscriber is told about. */
export function resourceIds(snap: FeedSnapshot, now = Date.now()): Set<number> | null {
  if (snap.status !== "ok" && snap.status !== "stale") return null;
  // Every role in the window, not the capped list: a role leaving the top 50 must not look like a new one.
  // Archived ones too: one coming back as unknown is not a new role either.
  return new Set(windowVacancies(snap.vacancies, now - RESOURCE_DAYS * 86_400_000, now).map((v) => v.id));
}
