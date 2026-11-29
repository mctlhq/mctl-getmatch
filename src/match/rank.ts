// Ranks vacancies against a candidate profile (pasted resume or a list of
// skills). Deterministic and explainable on purpose: no LLM sees the profile,
// nothing is stored or logged, and every score comes with its reasons.
//
// score = 0.70 * skill coverage + 0.15 * seniority fit + 0.15 * conditions
//   skill coverage: IDF-weighted share of the vacancy's stack the profile has,
//                   so a rare skill (Rust) counts more than a common one (Git);
//   seniority fit:  grade read from the title vs the grade read from the profile;
//   conditions:     salary expectation, remote / relocation wishes, English.

import { listed } from "../feed/listing.ts";
import { FX_EUR } from "../feed/data.ts";
import { canonStack, type Vacancy } from "../feed/parse.ts";

export type Grade = "Junior" | "Middle" | "Senior" | "Lead+";
const GRADES: Grade[] = ["Junior", "Middle", "Senior", "Lead+"];
const FORMAT_RU: Record<string, string> = { office: "офис", hybrid: "гибрид", remote: "удалёнка", unknown: "н/д" };
const CEFR = ["A1", "A2", "B1", "B2", "C1", "C2"];

export interface Profile {
  skills: string[];
  grade: Grade | null;
  years: number | null;
  /** Monthly expectation in EUR. */
  salaryEur: number | null;
  remote: boolean;
  relocation: boolean;
  english: string | null;
}

export interface Reason {
  kind: "skill" | "missing" | "grade" | "salary" | "format" | "relocation" | "english" | "deadline";
  ok: boolean;
  /** The post neither confirms nor rules the condition out (e.g. only a lower salary bound). */
  unsure?: boolean;
  text: string;
  /** The same reason in Russian, for the bilingual page. */
  textRu: string;
}

export interface Match {
  id: number;
  title: string;
  company: string;
  /** Newest post of the role, so the page can say how fresh a match is. */
  date: string;
  deadline: string | null;
  /** The role's getmatch.ru page, when its post linked one. */
  url: string | null;
  score: number;
  matched: string[];
  missing: string[];
  reasons: Reason[];
  /**
   * The profile's stated conditions (salary, remote, relocation, English) this role does
   * not meet. Empty: the role passes all of them. Skills and grade are fit, not conditions.
   */
  unmet: Condition[];
  /**
   * Stated conditions the post says nothing about (no salary, no format, no English level).
   * Not a miss, and not a pass either: such a role is never "meets your conditions".
   */
  unstated: Condition[];
  /** Score under WEAK_SCORE: shares little with the profile. One threshold, set here. */
  weak: boolean;
}

export type Condition = "salary" | "format" | "relocation" | "english";

/** Below this a match shares little with the profile: the page labels it weak. */
export const WEAK_SCORE = 40;
const CONDITION_KINDS = new Set(["salary", "format", "relocation", "english"]);

export interface MatchResult {
  profile: Profile;
  matches: Match[];
  /** Vacancies in the feed snapshot; 0 means the feed could not be read, not "no fit". */
  considered: number;
  /** Of those, the ones ranked: posted within windowDays and not past a deadline. 0 with considered > 0 is a read feed with nothing open. */
  open: number;
  /** Only roles posted within this many days, and not past their deadline, are ranked. */
  windowDays?: number;
  /** Which feed snapshot was ranked, so a stale one can be said out loud. */
  feed?: { status: string; fetchedAt: string | null };
}

// Spellings people use in resumes that the feed writes differently.
const ALIASES: Record<string, string> = {
  golang: "Go", k8s: "Kubernetes", postgres: "PostgreSQL", psql: "PostgreSQL", pg: "PostgreSQL",
  js: "JavaScript", ts: "TypeScript", py: "Python", "node.js": "Node.js", nodejs: "Node.js",
  react: "React", reactjs: "React", "react.js": "React", vue: "Vue", "vue.js": "Vue",
  mongo: "MongoDB", gcp: "GCP", "google cloud": "GCP", aws: "AWS", "ci/cd": "CI/CD", cicd: "CI/CD",
  "machine learning": "ML", "ml": "ML", pytorch: "PyTorch", "c plus plus": "C++",
};

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-token match that also works for C++, C#, CI/CD and Node.js. */
function mentions(text: string, token: string): boolean {
  const t = escapeRe(token);
  if (!CASE_SENSITIVE.has(token)) return new RegExp(`(^|[^\\p{L}\\p{N}+#])${t}(?=$|[^\\p{L}\\p{N}+#])`, "iu").test(text);
  // In its own casing anywhere; lowercase only as a list item ("python, go, rust").
  if (new RegExp(`(^|[^\\p{L}\\p{N}+#])${t}(?=$|[^\\p{L}\\p{N}+#])`, "u").test(text)) return true;
  return new RegExp(`(?:^|[,;/|•·\\n])[ \\t]*${t}[ \\t]*(?=$|[,;/|•·.\\n])`, "imu").test(text);
}

// Cyrillic stems are anchored at a word start (\b is ASCII-only in JS), and
// "стаж" alone is not a grade: "Стаж работы 7 лет" is how a Russian resume
// states experience, while an intern is "стажёр".
const W = "(?<![\\p{L}\\p{N}])";
const GRADE_RE: Array<[Grade, RegExp]> = [
  ["Lead+", new RegExp(`${W}(?:head|lead|principal|staff|architect|cto|director|vp)(?![\\p{L}\\p{N}])|${W}(?:руководител|тимлид|техлид|лид(?!\\p{L}))`, "iu")],
  ["Senior", new RegExp(`${W}(?:senior|sr)(?![\\p{L}\\p{N}])|${W}(?:старш|сеньор|синьор)`, "iu")],
  ["Middle", new RegExp(`${W}(?:middle|mid)(?![\\p{L}\\p{N}]|-\\d)|${W}мидл`, "iu")],
  ["Junior", new RegExp(`${W}(?:junior|jr|intern)(?![\\p{L}\\p{N}])|${W}(?:джун|стаж[её]р)`, "iu")],
];

export function gradeOfTitle(title: string): Grade | null {
  for (const [grade, re] of GRADE_RE) if (re.test(title)) return grade;
  return null;
}

// English words that are also skill names: matched only in their own casing,
// so "ready to go remote" is not Go.
const CASE_SENSITIVE = new Set(["Go", "Rust", "Swift", "Dart", "Ruby", "Elixir", "Spring", "Express", "Spark", "Helm", "Temporal"]);

// Skills read from a profile even when no open role asks for them: with a handful
// of open roles, their stacks alone would drop most of an engineer's resume from
// "Profile read as". Curated, because feed stacks also hold words like "Make" or
// "Design" that ordinary prose would match. Scores depend only on role stacks.
const BASE_SKILLS = [
  "Airflow", "Ansible", "Argo CD", "AWS", "Azure", "C#", "C++", "CI/CD", "Celery", "ClickHouse", "CUDA", "Django",
  "Docker", "Elasticsearch", "FastAPI", "Flask", "GCP", "Git", "GitLab", "Go", "GPU", "Grafana", "gRPC", "Helm",
  "Java", "JavaScript", "Jenkins", "Kafka", "Kotlin", "Kubernetes", "LangChain", "Linux", "LLM", "MLOps",
  "MongoDB", "MySQL", "Nginx", "Node.js", "NumPy", "ONNX", "OpenTelemetry", "Pandas", "PostgreSQL", "Prometheus",
  "Python", "PyTorch", "RabbitMQ", "React", "Redis", "Ruby", "Rust", "Scala", "Spark", "SQL", "Swift", "Temporal",
  "TensorFlow", "TensorRT", "Terraform", "Triton", "TypeScript",
];

/** Reads a profile from free text, against the skills the feed actually uses. */
export function readProfile(text: string, vocabulary: Iterable<string>): Profile {
  const t = text.slice(0, 8000);
  // One entry per skill whatever its casing; the base list's spelling wins.
  const found = new Map<string, string>();
  const add = (skill: string) => { if (!found.has(skill.toLowerCase())) found.set(skill.toLowerCase(), skill); };
  for (const skill of [...BASE_SKILLS, ...vocabulary]) if (skill.length > 1 && mentions(t, skill)) add(skill);
  for (const [alias, skill] of Object.entries(ALIASES)) if (mentions(t, alias)) add(canonStack(skill));

  // Years count only next to an experience word: the first "29 лет" in an
  // hh.ru export is the age, and "3 years at Acme" is one job's tenure.
  // \b is ASCII-only in JS, so Cyrillic words get explicit letter lookarounds.
  const N = "(?<!\\d)(\\d{1,2})\\+?\\s*(?:years?|yrs?|лет|года?)(?!\\p{L})";
  const yearsM =
    new RegExp(`(?:опыт\\p{L}*|стаж(?!\\p{L}*[её]р)\\p{L}*|experience)[^\\d\\n]{0,25}${N}`, "iu").exec(t) ??
    new RegExp(`${N}[^\\d\\n.]{0,15}(?:experience|опыт\\p{L}*|стаж\\p{L}*)`, "iu").exec(t);
  const years = yearsM ? Number(yearsM[1]) : null;
  // A grade stated in the headline (the first two lines) wins; the body is
  // full of other people's grades ("mentored junior developers") and dates
  // ("since mid-2021"), so there experience years decide. Capped, so a
  // resume pasted as one line does not make the whole text a headline.
  const headline = t.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join("\n").slice(0, 160);
  const grade: Grade | null =
    gradeOfTitle(headline) ?? (years !== null ? (years >= 8 ? "Lead+" : years >= 5 ? "Senior" : years >= 2 ? "Middle" : "Junior") : null);

  // "от 5000 €", "6 000 EUR", "300k ₽", "350 000 руб", "$7000"
  let salaryEur: number | null = null;
  const sal = /(?:(\$|€|₽)\s*)?(\d{2,4}\s*[kк](?!\p{L})|\d[\d\s  ]{2,9})\s*(€|eur|евро|\$|usd|₽|руб\w*|rub)?/giu;
  for (const m of t.matchAll(sal)) {
    const cur = (m[1] ?? m[3] ?? "").toLowerCase();
    if (!cur) continue;
    let n = Number(m[2]!.replace(/[^\d]/g, ""));
    if (/[kк]/i.test(m[2]!)) n *= 1000;
    const code = cur === "€" || cur.startsWith("eur") || cur === "евро" ? "EUR" : cur === "$" || cur === "usd" ? "USD" : "RUB";
    const eur = n * FX_EUR[code]!;
    if (eur >= 300 && eur <= 60000) { salaryEur = Math.round(eur); break; }
  }
  const eng = /(?<!\p{L})(?:english|английск\p{L}*)[^.\n]{0,20}?(?<!\p{L})([ABC][12])(?!\p{L}|\d)|(?<!\p{L})([ABC][12])(?!\p{L}|\d)[^.\n]{0,12}(?:english|английск)/iu.exec(t);
  return {
    skills: [...found.values()].sort(),
    grade,
    years,
    salaryEur,
    remote: /(?<!\p{L})(?:remote|удал[её]н\p{L}*)/iu.test(t),
    relocation: /(?<!\p{L})(?:relocat|релокац|переезд)\p{L}*/iu.test(t),
    english: eng ? (eng[1] ?? eng[2])!.toUpperCase() : null,
  };
}

function maxEur(v: Vacancy): number | null {
  const top = v.salaryMax ?? v.salaryMin;
  return top !== null && v.currency ? top * FX_EUR[v.currency]! : null;
}

/** A match from two years ago is not something to apply to: rank the last year only. */
export const RANK_WINDOW_DAYS = 365;

/** Posted within the window, not past its deadline, and not closed on getmatch.ru. */
export function isOpen(v: Pick<Vacancy, "date" | "deadline" | "listing">, now: number, days = RANK_WINDOW_DAYS): boolean {
  if (!listed(v)) return false;
  const posted = Date.parse(v.date);
  if (Number.isNaN(posted) || now - posted > days * 86_400_000) return false;
  return !(v.deadline && Date.parse(v.deadline) < now);
}

export function rank(all: Vacancy[], text: string, limit = 10, now = Date.now()): MatchResult {
  const r = scoreAll(all, text, now);
  return { ...r, matches: r.matches.slice(0, Math.max(1, Math.min(limit, 25))) };
}

/** Every open role that shares a skill with the profile, best first. Scores are relative to all open roles. */
export function scoreAll(all: Vacancy[], text: string, now = Date.now()): MatchResult {
  const vacancies = all.filter((v) => isOpen(v, now));
  const df = new Map<string, number>();
  for (const v of vacancies) for (const s of new Set(v.stack.map((x) => x.toLowerCase()))) df.set(s, (df.get(s) ?? 0) + 1);
  const vocab = new Set<string>();
  for (const v of vacancies) for (const s of v.stack) vocab.add(s);
  const profile = readProfile(text, vocab);
  const have = new Set(profile.skills.map((s) => s.toLowerCase()));
  const n = Math.max(1, vacancies.length);
  const idf = (s: string) => Math.log(1 + n / (df.get(s.toLowerCase()) ?? 1));

  const matches: Match[] = [];
  for (const v of vacancies) {
    if (!v.stack.length) continue;
    const reasons: Reason[] = [];
    const matched = v.stack.filter((s) => have.has(s.toLowerCase()));
    const missing = v.stack.filter((s) => !have.has(s.toLowerCase())).sort((a, b) => idf(b) - idf(a));
    const total = v.stack.reduce((a, s) => a + idf(s), 0);
    const skill = total ? matched.reduce((a, s) => a + idf(s), 0) / total : 0;
    if (!matched.length) continue; // nothing in common: not a match, however good the conditions

    let grade = 0.5;
    const vg = gradeOfTitle(v.title);
    if (vg && profile.grade) {
      const d = GRADES.indexOf(vg) - GRADES.indexOf(profile.grade);
      grade = d === 0 ? 1 : Math.abs(d) === 1 ? 0.5 : 0;
      reasons.push({ kind: "grade", ok: d === 0, text: d === 0 ? `grade fits: ${vg}` : `grade: role is ${vg}, profile reads ${profile.grade}`, textRu: d === 0 ? `грейд подходит: ${vg}` : `грейд: роль ${vg}, в профиле ${profile.grade}` });
    }

    const parts: number[] = [];
    const unstated: Condition[] = [];
    const top = maxEur(v);
    if (profile.salaryEur !== null && top === null) unstated.push("salary");
    if (profile.remote && v.format === "unknown") unstated.push("format");
    if (profile.english && !v.english) unstated.push("english");
    if (profile.salaryEur !== null && top !== null) {
      const eur = `€${Math.round(top)}`;
      const want = `€${profile.salaryEur}`;
      if (v.salaryMax === null && top < profile.salaryEur) {
        // "From €5,500" with no upper bound may or may not reach the expectation: that is not
        // a miss, it is a condition the post does not confirm. Half credit, like a near miss.
        parts.push(0.5);
        unstated.push("salary");
        reasons.push({ kind: "salary", ok: false, unsure: true, text: `from ${eur}; no upper bound stated, your ${want} is not confirmed`, textRu: `от ${eur}; верхняя граница не указана, ваш ориентир ${want} не подтверждён` });
      } else {
        const ok = top >= profile.salaryEur;
        parts.push(ok ? 1 : top >= profile.salaryEur * 0.85 ? 0.5 : 0);
        const pay = v.salaryMax === null ? `pays from ${eur}` : `pays up to ${eur}`;
        const payRu = v.salaryMax === null ? `платят от ${eur}` : `платят до ${eur}`;
        reasons.push({ kind: "salary", ok, text: ok ? `${pay}, expectation ${want}` : `range tops out at ${eur}, below your ${want}`, textRu: ok ? `${payRu}, ожидание ${want}` : `вилка до ${eur}, ниже вашего ориентира ${want}` });
      }
    }
    // A post that does not state the format is not "not remote": leave it out.
    if (profile.remote && v.format !== "unknown") {
      const ok = v.format === "remote";
      parts.push(ok ? 1 : v.format === "hybrid" ? 0.5 : 0);
      reasons.push({ kind: "format", ok, text: ok ? "remote" : `format: ${v.format}`, textRu: ok ? "удалёнка" : `формат: ${FORMAT_RU[v.format]}` });
    }
    if (profile.relocation) {
      parts.push(v.relocation ? 1 : 0);
      reasons.push({ kind: "relocation", ok: v.relocation, text: v.relocation ? "relocation offered" : "no relocation", textRu: v.relocation ? "есть релокация" : "без релокации" });
    }
    if (v.english && profile.english) {
      const ok = CEFR.indexOf(profile.english) >= CEFR.indexOf(v.english.replace("+", ""));
      parts.push(ok ? 1 : 0);
      reasons.push({ kind: "english", ok, text: ok ? `English ${v.english} covered` : `needs English ${v.english}`, textRu: ok ? `английский ${v.english} есть` : `нужен английский ${v.english}` });
    }
    const cond = parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : 0.5;

    if (v.deadline) {
      const left = Math.ceil((Date.parse(v.deadline) - now) / 86_400_000);
      if (left <= 7) reasons.push({ kind: "deadline", ok: true, text: `apply within ${left} d`, textRu: `откликнуться в течение ${left} дн` });
    }
    const score = Math.round((0.7 * skill + 0.15 * grade + 0.15 * cond) * 100);
    reasons.unshift({ kind: "skill", ok: true, text: `has ${matched.join(", ")}`, textRu: `есть ${matched.join(", ")}` });
    if (missing.length) reasons.splice(1, 0, { kind: "missing", ok: false, text: `missing ${missing.slice(0, 3).join(", ")}`, textRu: `не хватает ${missing.slice(0, 3).join(", ")}` });
    matches.push({
      id: v.id,
      title: v.title,
      company: v.company,
      date: v.date,
      deadline: v.deadline,
      url: v.url,
      score,
      weak: score < WEAK_SCORE,
      matched,
      missing,
      reasons,
      unmet: reasons.filter((r) => !r.ok && !r.unsure && CONDITION_KINDS.has(r.kind)).map((r) => r.kind as Condition),
      unstated,
    });
  }
  matches.sort((a, b) => b.score - a.score || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) || b.id - a.id);
  return { profile, matches, considered: all.length, open: vacancies.length, windowDays: RANK_WINDOW_DAYS };
}

/** Plain-text answer for chat hosts and logs-free API callers. */
export function matchText(r: MatchResult): string {
  if (!r.considered) return "The job feed could not be read right now, so there is nothing to rank against. This is not the same as no matches.";
  const staleNote = r.feed && r.feed.status !== "ok" ? `Note: the feed is ${r.feed.status}; ranked against the snapshot from ${r.feed.fetchedAt ?? "an unknown time"}.` : null;
  const p = r.profile;
  const head = [
    `Profile read as: ${p.skills.length ? p.skills.join(", ") : "no known skills"}` +
      (p.grade ? `; grade ${p.grade}` : "") + (p.salaryEur ? `; expects ~€${p.salaryEur}/month` : "") +
      (p.remote ? "; wants remote" : "") + (p.relocation ? "; wants relocation" : "") + (p.english ? `; English ${p.english}` : ""),
  ];
  if (staleNote) head.push(staleNote);
  if (!r.open) return head.concat(`The feed was read (${r.considered} vacancies), but none was posted in the last 12 months and is still open, so there is nothing current to rank.`).join("\n");
  // Same rule as the page's grouping: with no stated condition there is nothing to meet.
  const stated = !!(p.salaryEur || p.remote || p.relocation || p.english);
  if (!r.matches.length) return head.concat(`No vacancy posted in the last 12 months (${r.open}) shares a skill with this profile.`).join("\n");
  return head
    .concat(r.matches.map((m, i) => `${i + 1}. ${m.score}/100 ${m.title} @ ${m.company} (posted ${m.date.slice(0, 10)}${m.deadline ? `, apply by ${m.deadline.slice(0, 10)}` : ""})` +
      ` [${!stated ? "no conditions stated" : m.unmet.length ? `close option, misses: ${m.unmet.join(", ")}` : m.unstated.length ? `close option, the post does not state: ${m.unstated.join(", ")}` : "meets the stated conditions"}${m.weak ? "; weak match" : ""}]` +
      `${m.url ? ` ${m.url}` : ""}: ${m.reasons.map((x) => (x.ok ? "+ " : x.unsure ? "? " : "- ") + x.text).join("; ")}`))
    .join("\n");
}
