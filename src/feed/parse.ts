// Turns raw Telegram posts from the job bot into structured vacancies.
//
// Only posts that look like a vacancy card ("Title @ Company" first line plus a
// stack line) are kept. Every other post (surveys, promos, product news, a
// personal NPS question addressed to the account owner) is reduced to a
// category counter and its text is dropped here, so it can never reach the
// public page, the MCP view or the LLM editor.

export interface PostLink {
  text: string;
  url: string;
}

export interface RawPost {
  id: number;
  date: string;
  text: string;
  /** Hyperlinks hidden behind words of the post (tg.mctl.ai `links`); absent from older reads. */
  links?: PostLink[];
}

export type Currency = "RUB" | "EUR" | "USD";
export type WorkFormat = "office" | "hybrid" | "remote" | "unknown";

export interface Vacancy {
  id: number;
  date: string;
  title: string;
  company: string;
  salaryMin: number | null;
  salaryMax: number | null;
  currency: Currency | null;
  location: string;
  /** Normalised places for grouping: city or country, no metro, no country suffix. */
  places: string[];
  /** Countries the location names, canonical Russian; what location charts group by. */
  countries: string[];
  format: WorkFormat;
  relocation: boolean;
  stack: string[];
  english: string | null;
  /** Always empty: the posted prose is not kept (see parseVacancy). */
  tasks: string;
  /** Always empty, like tasks. */
  about: string;
  /** Earlier posts of the same role (same title and company) folded into this one. */
  reposts: number;
  /** Date of the oldest post of this role; equals date when it was posted once. */
  firstPosted: string;
  /** Last day to apply, end of that day UTC, when a post names one ("заявки до 23 ноября"). */
  deadline: string | null;
  /** True for a hiring-campaign post ("Mayflower ищет Senior QA ...") rather than a vacancy card. */
  campaign: boolean;
  /** The role's public page on getmatch.ru, when the post links one; never a query or fragment. */
  url: string | null;
  /** Whether getmatch.ru still lists the role (feed/listing.ts); set by the store, absent = not asked. */
  listing?: "open" | "closed" | "unknown";
}

export type OtherCategory = "survey" | "promo" | "other";

export interface ParsedFeed {
  vacancies: Vacancy[];
  other: Record<OtherCategory, number>;
}

// Attribute values may contain ">" (peer="user:<id>"), so match quoted values
// as units instead of stopping at the first ">".
const WRAPPER = /<\/?telegram-content(?:\s+[\w:-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*\s*\/?>/g;

export function stripWrapper(text: string): string {
  return text.replace(WRAPPER, "").trim();
}

// Place names live in places.ts; re-exported for callers and tests.
export { canonicalPlace, fixSpelling, normalizeCountries, normalizePlaces } from "./places.ts";
import { fixSpelling, normalizeCountries, normalizePlaces } from "./places.ts";

const TITLE_LINE = /^(.{2,160}?)\s+@\s+(.{1,80})$/;
const STACK_LINE = /^(?:Стек|Stack)\s*:\s*(.+)$/i;
const SALARY_LINE = /^(от|from)?\s*([\d\s  ]+)(?:\s*[—–-]\s*([\d\s  ]+))?\s*(₽|€|\$|руб|EUR|USD|RUB)/i;
const ENGLISH_LINE = /^(?:Уровень английского|English level)\s*:\s*(?:минимум|at least)?\s*([ABC][12]\+?)/i;

function toNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits) return null;
  const value = Number(digits);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function currencyOf(symbol: string): Currency {
  const s = symbol.toUpperCase();
  if (s === "€" || s === "EUR") return "EUR";
  if (s === "$" || s === "USD") return "USD";
  return "RUB";
}

function formatOf(line: string): WorkFormat | null {
  const l = line.toLowerCase();
  if (/гибрид|hybrid/.test(l)) return "hybrid";
  if (/удал[её]н|remote/.test(l)) return "remote";
  if (/офис|office/.test(l)) return "office";
  return null;
}

/** Canonical stack token: trims, keeps known casing for common tools. */
const CANON: Record<string, string> = {
  sql: "SQL", "ci/cd": "CI/CD", gitlab: "GitLab", postgresql: "PostgreSQL", mongodb: "MongoDB",
  fastapi: "FastAPI", grpc: "gRPC", drf: "DRF", k8s: "Kubernetes", kubernetes: "Kubernetes",
  javascript: "JavaScript", typescript: "TypeScript", "c++": "C++", "c#": "C#", golang: "Go",
  "apache kafka": "Kafka", kafka: "Kafka", rabbitmq: "RabbitMQ", redis: "Redis",
};

export function canonStack(token: string): string {
  const t = token.trim().replace(/\.$/, "");
  const key = t.toLowerCase();
  const known = CANON[key];
  if (known) return known;
  return t.charAt(0).toUpperCase() + t.slice(1);
}

const VACANCY_PATH = /^\/vacancies\/\d+(?:-[a-z0-9-]{1,200})?\/?$/;

/**
 * The first link of a post that is a getmatch.ru vacancy page, reduced to
 * scheme, host and path. Anything else a post links (company pages, surveys,
 * other sites) is ignored: only this one shape ever reaches the page.
 */
export function vacancyUrl(links: PostLink[] | undefined): string | null {
  for (const l of links ?? []) {
    if (!l || typeof l.url !== "string" || l.url.length > 2048) continue;
    let u: URL;
    try {
      u = new URL(l.url);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || u.hostname !== "getmatch.ru" || u.port || u.username || u.password) continue;
    if (!VACANCY_PATH.test(u.pathname)) continue;
    return `https://getmatch.ru${u.pathname}`;
  }
  return null;
}

export function parseVacancy(post: RawPost): Vacancy | null {
  const text = stripWrapper(post.text);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0];
  if (!first) return null;
  const title = TITLE_LINE.exec(first);
  if (!title) return null;
  const stackLine = lines.map((l) => STACK_LINE.exec(l)).find(Boolean);
  if (!stackLine) return null;

  const v: Vacancy = {
    id: post.id,
    date: post.date,
    title: title[1]!.replace(/\s*\[[^\]]*\]\s*/g, " ").trim(),
    company: title[2]!.trim(),
    salaryMin: null,
    salaryMax: null,
    currency: null,
    location: "",
    places: [],
    countries: [],
    format: "unknown",
    relocation: /\[relocat/i.test(first),
    url: vacancyUrl(post.links),
    stack: [],
    english: null,
    tasks: "",
    about: "",
    reposts: 0,
    firstPosted: post.date,
    deadline: deadlineOf(text, post.date),
    campaign: false,
  };

  const seen = new Set<string>();
  for (const token of stackLine[1]!.split(",")) {
    const c = canonStack(token);
    if (c && !seen.has(c.toLowerCase())) {
      seen.add(c.toLowerCase());
      v.stack.push(c);
    }
  }

  for (const line of lines.slice(1)) {
    const salary = SALARY_LINE.exec(line);
    if (salary && v.currency === null) {
      const a = toNumber(salary[2]);
      const b = toNumber(salary[3]);
      if (salary[1]) {
        v.salaryMin = a;
      } else {
        v.salaryMin = a;
        v.salaryMax = b ?? a;
      }
      v.currency = currencyOf(salary[4]!);
      continue;
    }
    if (line.startsWith("📍")) {
      v.location = fixSpelling(line.replace("📍", "").trim());
      v.places = normalizePlaces(v.location);
      v.countries = normalizeCountries(v.location);
      continue;
    }
    if (line.startsWith("🏢")) {
      v.format = formatOf(line) ?? "unknown";
      continue;
    }
    if (line.startsWith("✈️") || /релокац|переезд|relocat/i.test(line) && line.length < 80) {
      v.relocation = true;
      continue;
    }
    const english = ENGLISH_LINE.exec(line);
    if (english) {
      v.english = english[1]!.toUpperCase();
      continue;
    }
    // "Что делать" and "О компании" are getmatch's prose (their terms, 3.2): not kept,
    // not even server-side. tasks and about stay in the model, empty, for saved layouts.
  }
  return v;
}

const MONTHS: Array<[RegExp, number]> = [
  [/^январ/, 0], [/^феврал/, 1], [/^март/, 2], [/^апрел/, 3], [/^ма[йя]/, 4], [/^июн/, 5],
  [/^июл/, 6], [/^август/, 7], [/^сентябр/, 8], [/^октябр/, 9], [/^ноябр/, 10], [/^декабр/, 11],
];
const DEADLINE = /(?:заявк\S*|отклик\S*|подавайте|подать|приём|прием|принимаются)[^\n]{0,40}?(?:^|\s)до\s+(\d{1,2})\s+([а-яё]+)/i;

/**
 * "Заявки принимаются до 23 ноября" -> the end of 23 November UTC. The year is
 * the post's, or the next one when that date is more than two months behind
 * the post (a December post naming January).
 */
export function deadlineOf(text: string, postDate: string): string | null {
  const m = DEADLINE.exec(text);
  if (!m) return null;
  const day = Number(m[1]);
  const month = MONTHS.find(([re]) => re.test(m[2]!.toLowerCase()))?.[1];
  const posted = Date.parse(postDate);
  if (month === undefined || day < 1 || day > 31 || Number.isNaN(posted)) return null;
  let year = new Date(posted).getUTCFullYear();
  // "до 5 января" posted in December is next January; "до 23 ноября" reposted on
  // 25 November is a deadline that has passed, not one a year away.
  if (Date.UTC(year, month, day, 23, 59, 59) < posted - 60 * 86_400_000) year += 1;
  const end = new Date(Date.UTC(year, month, day, 23, 59, 59));
  if (end.getUTCDate() !== day) return null; // "31 февраля"
  return end.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// "Mayflower ищет Senior QA Full-stack: ..." / "... с опытом от 4 лет".
const CAMPAIGN = /(?:^|[\n.!?]\s*)(\p{Lu}[\p{L}\p{N}.&'’-]*(?:\s\p{Lu}[\p{L}\p{N}.&'’-]*){0,2})\s+ищет\s+([^\n:;,.!?]{3,80}?)(?=\s*(?:[:;,.!?\n]|\s+с\s+опытом|\s+для\s|\s+в\s+команд|$))/u;
const ROLE_WORD = /[A-Za-z]{2,}|разработчик|инженер|аналитик|тестировщик|руководител|архитектор|дизайнер|менеджер/i;
const ENGLISH_ANY = /английск\S*\s+(?:от|не ниже|минимум)?\s*([ABC][12]\+?)/i;

/**
 * A hiring-campaign post names a role and a company in prose instead of the
 * vacancy card format. Only the role, company, deadline and the yes/no facts
 * are kept; the prose itself is dropped like every other non-card post.
 */
export function parseCampaign(post: RawPost): Vacancy | null {
  const text = stripWrapper(post.text);
  const m = CAMPAIGN.exec(text);
  if (!m) return null;
  const company = m[1]!.trim();
  const title = m[2]!.replace(/\s+/g, " ").trim();
  if (!ROLE_WORD.test(title) || /^(?:вас|тебя|вы|ты|людей|специалист\S*)$/i.test(title)) return null;
  const english = ENGLISH_ANY.exec(text);
  return {
    id: post.id,
    date: post.date,
    title,
    company,
    salaryMin: null,
    salaryMax: null,
    currency: null,
    location: "",
    places: [],
    countries: [],
    format: "unknown",
    relocation: /релокац|переезд/i.test(text),
    stack: [],
    english: english ? english[1]!.toUpperCase() : null,
    tasks: "",
    about: "",
    reposts: 0,
    firstPosted: post.date,
    deadline: deadlineOf(text, post.date),
    campaign: true,
    url: vacancyUrl(post.links),
  };
}

export function classifyOther(text: string): OtherCategory {
  const t = stripWrapper(text).toLowerCase();
  if (/опрос|исследован|survey/.test(t)) return "survey";
  if (/ищет|ищем|подавайте|заявк|hiring|apply/.test(t)) return "promo";
  return "other";
}

/** One role at one company: what the bot reposts. */
export function roleKey(v: Pick<Vacancy, "title" | "company">): string {
  return [v.title, v.company].map((x) => x.toLowerCase().replace(/\s+/g, " ").trim()).join("|");
}

/**
 * Folds an older post of the same role into the newer one kept on screen. The
 * newer post's terms win; a campaign post borrows the card's details, which it
 * never states itself. An older deadline only carries over if it was still
 * ahead when the newer post went out.
 */
function fold(keep: Vacancy, older: Vacancy): void {
  keep.reposts += 1 + older.reposts;
  if (older.firstPosted < keep.firstPosted) keep.firstPosted = older.firstPosted;
  if (keep.deadline === null && older.deadline !== null && older.deadline >= keep.date) keep.deadline = older.deadline;
  if (keep.campaign && !older.campaign) {
    const { id, date, reposts, firstPosted, deadline, url } = keep;
    Object.assign(keep, older, { id, date, reposts, firstPosted, deadline, campaign: false, url: url ?? older.url });
  } else if (keep.url === null) {
    keep.url = older.url;
  }
}

/**
 * Parses a page of posts. Every post of one role (same title and company)
 * collapses into the newest, with a repost counter and the first post date.
 */
export function parseFeed(posts: RawPost[]): ParsedFeed {
  const other: Record<OtherCategory, number> = { survey: 0, promo: 0, other: 0 };
  const byKey = new Map<string, Vacancy>();
  const sorted = [...posts].sort((a, b) => b.id - a.id);
  for (const post of sorted) {
    if (typeof post.text !== "string" || post.text.trim() === "") continue;
    const v = parseVacancy(post) ?? parseCampaign(post);
    if (!v) {
      other[classifyOther(post.text)] += 1;
      continue;
    }
    const key = roleKey(v);
    const existing = byKey.get(key);
    if (existing) fold(existing, v);
    else byKey.set(key, v);
  }
  return { vacancies: [...byKey.values()], other };
}
