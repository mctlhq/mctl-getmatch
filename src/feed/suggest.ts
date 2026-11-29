// Follow-up requests built from the feed as it is now, so a chat host offers
// "Only roles in Кипр (17)" rather than inventing "roles in Montenegro" that
// the feed does not have. Each one is a slash command the dashboard can run
// directly, or (command null) a question for the host model.

import { listed } from "./listing.ts";
import type { Filters } from "../a2ui/catalog.ts";
import { FX_EUR } from "./data.ts";
import { PLACE_ALIASES } from "./places.ts";
import type { Vacancy } from "./parse.ts";
import type { FeedSnapshot } from "./store.ts";

export interface Suggestion {
  /** Stable key: new | country | stack | salary | relocation. */
  id: string;
  en: string;
  ru: string;
  /** A slash command for jobfeed_edit_dashboard, or null for a question to the model. */
  command: string | null;
  /** Roles it leads to, counted over the dashboard's 12-month window. */
  count: number;
}

const DAY = 86_400_000;
/** A suggestion that leads to fewer roles than this is not worth offering. */
const MIN_ROLES = 3;
const MAX = 4;

/** Same rule as the renderer: midpoint of the posted range, in EUR at the demo rates. */
export function salaryEUR(v: Vacancy): number | null {
  if (!v.currency || (v.salaryMin === null && v.salaryMax === null)) return null;
  const mid = ((v.salaryMin ?? v.salaryMax)! + (v.salaryMax ?? v.salaryMin)!) / 2;
  const rate = FX_EUR[v.currency];
  return rate === undefined ? null : mid * rate;
}

const ci = (a: unknown, b: unknown) => String(a ?? "").toLowerCase().includes(String(b ?? "").toLowerCase());

/**
 * The renderer's filter rule (web/renderer.js applyFilters), so a count here is
 * the count the dashboard shows; a test runs both over the same roles.
 */
export function matchesFilters(v: Vacancy, f: Filters): boolean {
  if (f.stack?.length) {
    const have = v.stack.map((s) => s.toLowerCase());
    if (!f.stack.every((s) => have.includes(s.toLowerCase()))) return false;
  }
  if (f.location) {
    const raw = f.location.trim();
    const want = PLACE_ALIASES[raw.toLowerCase()] ?? raw;
    if (!ci(v.location, want) && !v.places.some((p) => ci(p, want)) && !v.countries.some((p) => ci(p, want))) return false;
  }
  if (f.company && !ci(v.company, f.company)) return false;
  if (f.format && v.format !== f.format) return false;
  if (f.currency && v.currency !== f.currency) return false;
  if (f.relocation === true && !v.relocation) return false;
  if (f.relocation === false && v.relocation) return false;
  if (typeof f.minSalaryEUR === "number") {
    const e = salaryEUR(v);
    if (e === null || e < f.minSalaryEUR) return false;
  }
  // Title only: the posted prose is not published, so it must not decide what matches
  // either (counts would differ from the page, and a query could probe the hidden text).
  if (f.query && !ci(v.title, f.query)) return false;
  return true;
}

function top(counts: Map<string, number>): [string, number] | null {
  let best: [string, number] | null = null;
  for (const e of counts) if (!best || e[1] > best[1] || (e[1] === best[1] && e[0] < best[0])) best = e;
  return best;
}

const fmt = (n: number) => n.toLocaleString("en-GB");

/**
 * Empty when the feed could not be read: no data, no claims about it.
 *
 * `/filter` merges into the saved filters, so every filter suggestion is counted
 * over the roles the saved filters already let through, and a key that is
 * already set is not offered again. With saved filters, "clear" comes first.
 */
export function suggestions(snap: FeedSnapshot, now = Date.now(), saved: Filters = {}): Suggestion[] {
  if (snap.status !== "ok" && snap.status !== "stale") return [];
  const open = (v: Vacancy) => listed(v) && !(v.deadline && Date.parse(v.deadline) < now);
  const all = snap.vacancies.filter((v) => now - Date.parse(v.date) <= 365 * DAY && open(v));
  const set = (k: keyof Filters) => saved[k] !== undefined && saved[k] !== null && saved[k] !== "" && !(Array.isArray(saved[k]) && !(saved[k] as unknown[]).length);
  const hasSaved = (Object.keys(saved) as Array<keyof Filters>).some(set);
  const market = hasSaved ? all.filter((v) => matchesFilters(v, saved)) : all;
  const out: Suggestion[] = [];

  if (hasSaved) {
    out.push({ id: "clear", en: `Clear the dashboard filter (${all.length})`, ru: `Сбросить фильтр дашборда (${all.length})`, command: "/filter clear", count: all.length });
  }

  // A question for the host model about the whole feed (jobfeed_whats_new ignores dashboard filters).
  const week = all.filter((v) => now - Date.parse(v.date) <= 7 * DAY).length;
  if (week > 0) out.push({ id: "new", en: `What's new this week? (${week})`, ru: `Что нового за неделю? (${week})`, command: null, count: week });

  const countries = new Map<string, number>();
  for (const v of market) for (const c of v.countries) countries.set(c, (countries.get(c) ?? 0) + 1);
  const c = top(countries);
  if (!set("location") && c && c[1] >= MIN_ROLES && c[1] < market.length) {
    out.push({ id: "country", en: `Only roles in ${c[0]} (${c[1]})`, ru: `Только вакансии: ${c[0]} (${c[1]})`, command: `/filter location:${c[0]}`, count: c[1] });
  }

  const stacks = new Map<string, number>();
  for (const v of market) for (const s of v.stack) stacks.set(s, (stacks.get(s) ?? 0) + 1);
  const s = top(stacks);
  if (!set("stack") && s && s[1] >= MIN_ROLES) out.push({ id: "stack", en: `Only ${s[0]} roles (${s[1]})`, ru: `Только ${s[0]} (${s[1]})`, command: `/filter stack:${s[0]}`, count: s[1] });

  const paid = market.map(salaryEUR).filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (!set("minSalaryEUR") && paid.length >= MIN_ROLES) {
    const floor = Math.floor(paid[Math.floor(paid.length / 2)]! / 500) * 500;
    const n = paid.filter((x) => x >= floor).length;
    if (floor > 0 && n >= MIN_ROLES) {
      out.push({ id: "salary", en: `Roles from €${fmt(floor)}/month (${n})`, ru: `От €${fmt(floor)} в месяц (${n})`, command: `/filter min:${floor}`, count: n });
    }
  }

  const reloc = market.filter((v) => v.relocation).length;
  if (!set("relocation") && reloc >= MIN_ROLES && reloc < market.length) {
    out.push({ id: "relocation", en: `Only roles with relocation (${reloc})`, ru: `Только с релокацией (${reloc})`, command: "/filter relocation:yes", count: reloc });
  }
  return out.slice(0, MAX);
}

/** For the tool's text: the host model reads this and offers these, not invented ones. */
export function suggestionsText(list: Suggestion[]): string {
  if (!list.length) return "";
  return (
    "Follow-ups the current data supports (offer these, not filters the feed has no roles for):\n" +
    list.map((x) => `- ${x.en}${x.command ? ` -> jobfeed_edit_dashboard command "${x.command}"` : " -> jobfeed_whats_new"}`).join("\n")
  );
}
