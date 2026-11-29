// Turns a feed snapshot into the A2UI data model the renderers bind to.

import type { FeedData } from "../a2ui/catalog.ts";
import { PLACE_ALIASES } from "./places.ts";
import type { FeedSnapshot } from "./store.ts";

/** Fixed demo conversion rates (EUR per unit). The page labels them as approximate. */
export const FX_EUR: Record<string, number> = { EUR: 1, USD: 0.86, RUB: 0.011 };

const MAX_VACANCIES = 400;

export function feedData(s: FeedSnapshot): FeedData {
  const vacancies = [...s.vacancies]
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, MAX_VACANCIES)
    // The posted prose ("Что делать", "О компании") never leaves the server: getmatch's
    // terms (3.2) forbid reproducing their content. Facts and a link to the role's page do.
    // The fields stay, empty, so saved layouts that name them still validate.
    .map((v) => ({ ...v, tasks: "", about: "" }));
  return {
    feed: { source: s.source, status: s.status, fetchedAt: s.fetchedAt, otherPosts: { ...s.otherPosts } },
    vacancies,
    fx: FX_EUR,
    placeAliases: PLACE_ALIASES,
  };
}

/** A short text summary for model context and text-only MCP hosts. */
export function feedSummary(s: FeedSnapshot): string {
  if (s.status === "loading") return "The feed is still loading.";
  if (s.status === "unavailable") return "The feed could not be read yet, so there is no data (this is not the same as zero vacancies).";
  const n = s.vacancies.length;
  const stacks = new Map<string, number>();
  for (const v of s.vacancies) for (const t of v.stack) stacks.set(t, (stacks.get(t) ?? 0) + 1);
  const top = [...stacks.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, c]) => `${k} (${c})`);
  const eur = s.vacancies
    .map((v) => (v.currency && (v.salaryMin ?? v.salaryMax) !== null ? ((v.salaryMin ?? v.salaryMax)! + (v.salaryMax ?? v.salaryMin)!) / 2 * (FX_EUR[v.currency] ?? 0) : null))
    .filter((x): x is number => x !== null && x > 0)
    .sort((a, b) => a - b);
  const median = eur.length ? Math.round(eur[Math.floor(eur.length / 2)]!) : null;
  const stale = s.status === "stale" ? " The last refresh failed; figures are from " + s.fetchedAt + "." : "";
  const now = Date.now();
  const age = (v: { date: string }) => (now - Date.parse(v.date)) / 86_400_000;
  const open = (v: { deadline: string | null }) => !(v.deadline && Date.parse(v.deadline) < now);
  const fresh = s.vacancies.filter((v) => age(v) <= 30 && open(v)).length;
  const week = s.vacancies.filter((v) => age(v) <= 7 && open(v)).length;
  return `${n} vacancies from ${s.source}; ${fresh} posted in the last 30 days, ${week} in the last 7. Top stack: ${top.join(", ") || "n/a"}. Median salary ≈ ${median ?? "n/a"} EUR/month (fixed demo FX).${stale}`;
}
