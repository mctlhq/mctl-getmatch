// Turns raw Telegram posts from the job bot into structured vacancies.
//
// Only posts that look like a vacancy card ("Title @ Company" first line plus a
// stack line) are kept. Every other post (surveys, promos, product news, a
// personal NPS question addressed to the account owner) is reduced to a
// category counter and its text is dropped here, so it can never reach the
// public page, the MCP view or the LLM editor.

export interface RawPost {
  id: number;
  date: string;
  text: string;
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
  format: WorkFormat;
  relocation: boolean;
  stack: string[];
  english: string | null;
  tasks: string;
  about: string;
  reposts: number;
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

// Spelling variants seen in the feed, mapped to one form. web/renderer.js applies
// the same map to location filters: change both together.
const SPELLING: Array<[RegExp, string]> = [
  [/Лимасол/gi, "Лимассол"],
  [/Объедин[её]нные Арабские Эмираты/gi, "ОАЭ"],
];

export function fixSpelling(s: string): string {
  return SPELLING.reduce((acc, [re, to]) => acc.replace(re, to), s).replace(/\s+/g, " ").trim();
}

/**
 * "Москва (м. Парк культуры), Лимассол (Кипр), Сербия" -> ["Москва", "Лимассол", "Сербия"].
 * Metro stations and country suffixes are dropped so one city counts once.
 */
export function normalizePlaces(location: string): string[] {
  const out: string[] = [];
  // Drop parentheticals first: "Москва (м. Белорусская, Маяковская)" has a
  // comma inside them that must not split the place.
  const flat = fixSpelling(location).replace(/\([^()]*\)/g, " ").replace(/[()]/g, " ");
  for (const part of flat.split(/[,;]/)) {
    const place = part.replace(/\s+/g, " ").trim();
    if (!place) continue;
    const canon = place.charAt(0).toUpperCase() + place.slice(1);
    if (!out.some((p) => p.toLowerCase() === canon.toLowerCase())) out.push(canon);
  }
  return out;
}

const TITLE_LINE = /^(.{2,160}?)\s+@\s+(.{1,80})$/;
const STACK_LINE = /^(?:Стек|Stack)\s*:\s*(.+)$/i;
const SALARY_LINE = /^(от|from)?\s*([\d\s  ]+)(?:\s*[—–-]\s*([\d\s  ]+))?\s*(₽|€|\$|руб|EUR|USD|RUB)/i;
const ENGLISH_LINE = /^(?:Уровень английского|English level)\s*:\s*(?:минимум|at least)?\s*([ABC][12]\+?)/i;
const TASKS_LINE = /^(?:Что делать|What to do)\s*:\s*(.+)$/i;
const ABOUT_LINE = /^(?:О компании|About the company)\s*:\s*(.+)$/i;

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
    format: "unknown",
    relocation: /\[relocat/i.test(first),
    stack: [],
    english: null,
    tasks: "",
    about: "",
    reposts: 0,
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
    const tasks = TASKS_LINE.exec(line);
    if (tasks) {
      v.tasks = tasks[1]!.slice(0, 600);
      continue;
    }
    const about = ABOUT_LINE.exec(line);
    if (about) {
      v.about = about[1]!.slice(0, 600);
    }
  }
  return v;
}

export function classifyOther(text: string): OtherCategory {
  const t = stripWrapper(text).toLowerCase();
  if (/опрос|исследован|survey/.test(t)) return "survey";
  if (/ищет|ищем|подавайте|заявк|hiring|apply/.test(t)) return "promo";
  return "other";
}

/**
 * Parses a page of posts. Reposts of the same vacancy (same title, company and
 * salary) collapse into the newest one with a repost counter.
 */
export function parseFeed(posts: RawPost[]): ParsedFeed {
  const other: Record<OtherCategory, number> = { survey: 0, promo: 0, other: 0 };
  const byKey = new Map<string, Vacancy>();
  const sorted = [...posts].sort((a, b) => b.id - a.id);
  for (const post of sorted) {
    if (typeof post.text !== "string" || post.text.trim() === "") continue;
    const v = parseVacancy(post);
    if (!v) {
      other[classifyOther(post.text)] += 1;
      continue;
    }
    const key = [v.title, v.company, v.salaryMin, v.salaryMax, v.currency].join("|").toLowerCase();
    const existing = byKey.get(key);
    if (existing) existing.reposts += 1;
    else byKey.set(key, v);
  }
  return { vacancies: [...byKey.values()], other };
}
