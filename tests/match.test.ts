import { test } from "node:test";
import assert from "node:assert/strict";
import type { Vacancy } from "../src/feed/parse.ts";
import { matchText, rank, readProfile } from "../src/match/rank.ts";

// Relative to the clock: rank() only considers the last 12 months.
const RECENT = new Date(Date.now() - 86_400_000).toISOString();

function vac(id: number, title: string, stack: string[], extra: Partial<Vacancy> = {}): Vacancy {
  return {
    id, date: RECENT, title, company: `Co${id}`, salaryMin: null, salaryMax: null, currency: null,
    location: "", places: [], countries: [], format: "unknown", relocation: false, stack, english: null, tasks: "", about: "", reposts: 0, firstPosted: "2026-11-01T00:00:00Z", deadline: null, campaign: false, ...extra,
  };
}

const FEED: Vacancy[] = [
  vac(1, "Senior Go Developer", ["Go", "Kubernetes", "Kafka", "PostgreSQL"], { salaryMax: 7000, currency: "EUR", format: "remote" }),
  vac(2, "Senior Python Developer", ["Python", "Django", "PostgreSQL", "Git"], { salaryMax: 4000, currency: "EUR", format: "office" }),
  vac(3, "Junior Go Developer", ["Go", "Git"], { salaryMax: 2000, currency: "EUR" }),
  vac(4, "Senior Rust Engineer", ["Rust", "Git"], { relocation: true }),
  vac(5, "Frontend Lead", ["React", "TypeScript"]),
];

test("profile reading: aliases, grade from years, salary in any currency, wishes", () => {
  const p = readProfile("Golang + k8s, Kafka. 7 лет опыта. Удалённо, от 600k ₽. English C1. Founded in 2016 года.", ["Go", "Kubernetes", "Kafka"]);
  assert.deepEqual(p.skills, ["Go", "Kafka", "Kubernetes"]);
  assert.equal(p.years, 7);
  assert.equal(p.grade, "Senior");
  assert.equal(p.salaryEur, Math.round(600_000 * 0.011));
  assert.equal(p.remote, true);
  assert.equal(p.english, "C1");
  assert.deepEqual(readProfile("C++ and C# and CI/CD", ["C++", "C#", "CI/CD", "C"]).skills, ["C#", "C++", "CI/CD"]);
});

test("profile skills are read even when no open role asks for them, and change no score", () => {
  const text = "AI Infrastructure engineer, senior. Python, Kubernetes, GPU, MLOps, Terraform, AWS.";
  assert.deepEqual(readProfile(text, ["Python"]).skills, ["AWS", "GPU", "Kubernetes", "MLOps", "Python", "Terraform"]);
  // The same skill in two casings is one skill.
  assert.deepEqual(readProfile("clickhouse", ["Clickhouse"]).skills, ["ClickHouse"]);
  // Ordinary words are not skills.
  assert.deepEqual(readProfile("I spark ideas, take the helm and make designs for temporal data.", []).skills, []);
  const open = [vac(1, "Senior Python Developer", ["Python", "Django"])];
  assert.equal(rank(open, text).matches[0]!.score, rank(open, "senior. Python.").matches[0]!.score);
});

test("grade in a resume: headline grade, then experience years; Cyrillic stems do not misfire, 'go' the verb is not Go", () => {
  // "Стаж" is experience, not an intern; "валидация" is not "лид".
  assert.equal(readProfile("Стаж работы 7 лет. Валидация данных, Python.", ["Python"]).grade, "Senior");
  assert.equal(readProfile("Валидация данных, Python.", ["Python"]).grade, null);
  assert.equal(readProfile("Стажёр, Python.", ["Python"]).grade, "Junior");
  assert.equal(readProfile("Тимлид, Python.", ["Python"]).grade, "Lead+");
  assert.equal(readProfile("Senior Python developer", ["Python"]).grade, "Senior");
  assert.deepEqual(readProfile("Python dev, ready to go remote", ["Go", "Python"]).skills, ["Python"]);
  assert.deepEqual(readProfile("Go and Python", ["Go", "Python"]).skills, ["Go", "Python"]);
  assert.deepEqual(readProfile("python, go, rust, kubernetes", ["Go", "Python", "Rust", "Kubernetes"]).skills, ["Go", "Kubernetes", "Python", "Rust"]);
  // Age is not experience; a stated grade beats one job's tenure.
  assert.equal(readProfile("Мужчина, 29 лет, родился 1997. Junior Python-разработчик.", ["Python"]).grade, "Junior");
  assert.equal(readProfile("Мужчина, 29 лет. Опыт работы 6 лет. Python.", ["Python"]).grade, "Senior");
  assert.equal(readProfile("Senior engineer, 3 years at Acme. Python.", ["Python"]).grade, "Senior");
  assert.equal(readProfile("6 years of experience with Python", ["Python"]).years, 6);
  // Grade words in the body are about other people or dates.
  assert.equal(readProfile("Python developer\nAcme, since mid-2021\nMentored junior developers\n7 years of experience", ["Python"]).grade, "Senior");
  assert.equal(readProfile("Python developer\nAcme\nWorked with the team lead daily", ["Python"]).grade, null);
  const oneLine = "Python developer at Acme, building payment services, settlement reports and internal tooling for the risk and compliance teams since 2019, " +
    "owning the reconciliation pipeline end to end. Mentored junior developers. 7 years of experience.";
  assert.equal(readProfile(oneLine, ["Python"]).grade, "Senior");
});

test("ranking: skills dominate, grade and conditions break ties, reasons explain", () => {
  const r = rank(FEED, "Senior Go engineer: Go, Kubernetes, Kafka, PostgreSQL. Remote, from 6000 EUR.");
  assert.equal(r.matches[0]!.id, 1);
  assert.deepEqual(r.matches[0]!.missing, []);
  assert.ok(r.matches[0]!.reasons.some((x) => x.kind === "salary" && x.ok));
  // The junior role shares Go but loses on grade and salary.
  const junior = r.matches.find((m) => m.id === 3)!;
  assert.ok(junior.score < r.matches[0]!.score);
  assert.ok(junior.reasons.some((x) => x.kind === "grade" && !x.ok));
  // No shared skill, no match: the frontend role is not listed at all.
  assert.ok(!r.matches.some((m) => m.id === 5));
});

test("a rare skill outweighs a common one", () => {
  const r = rank(FEED, "Rust");
  const g = rank(FEED, "Git");
  const rustScore = r.matches.find((m) => m.id === 4)!.score;
  const gitScore = g.matches.find((m) => m.id === 4)!.score;
  assert.ok(rustScore > gitScore, `${rustScore} > ${gitScore}`);
});

test("an empty feed is reported as unread, not as no matches", () => {
  const r = rank([], "Go");
  assert.equal(r.considered, 0);
  assert.equal(r.matches.length, 0);
});

test("rank: only the last 12 months and open roles are ranked", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const feed = [
    vac(1, "Go developer", ["Go"], { date: "2026-11-20T00:00:00Z" }),
    vac(2, "Go developer", ["Go"], { date: "2024-02-01T00:00:00Z" }),
    vac(3, "Go developer", ["Go"], { date: "2026-11-10T00:00:00Z", deadline: "2026-11-23T23:59:59Z" }),
  ];
  const r = rank(feed, "Go", 10, now);
  assert.deepEqual(r.matches.map((m) => m.id), [1]);
  assert.equal(r.open, 1);
  assert.equal(r.considered, 3, "the feed size, not the window");
  assert.equal(r.matches[0]!.date, "2026-11-20T00:00:00Z");
});

test("rank: an unstated format is not scored as 'not remote'", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const r = rank([vac(1, "Go developer", ["Go"], { date: "2026-11-20T00:00:00Z", format: "unknown" })], "Go, remote", 10, now);
  assert.ok(!r.matches[0]!.reasons.some((x) => x.kind === "format"));
});

test("a read feed with nothing open is not reported as unreadable", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const r = rank([vac(1, "Go developer", ["Go"], { date: "2024-02-01T00:00:00Z" })], "Go", 10, now);
  assert.deepEqual([r.considered, r.open, r.matches.length], [1, 0, 0]);
  const t = matchText(r);
  assert.ok(!t.includes("could not be read"), t);
  assert.match(t, /was read \(1 vacancies\)/);
  assert.match(matchText(rank([], "Go", 10, now)), /could not be read/);
});

test("a role that misses a stated condition is a close option, named by what it misses", () => {
  const feed = [
    vac(901, "Senior Go Engineer", ["Go", "Kafka"], { salaryMin: 5000, salaryMax: 7000, currency: "EUR", relocation: true }),
    vac(902, "Senior Go Engineer", ["Go", "Kafka"], { salaryMin: 3000, salaryMax: 4000, currency: "EUR", relocation: false }),
  ];
  const r = rank(feed, "Go, Kafka, relocation, from 6000 EUR");
  const meets = r.matches.find((m) => m.id === 901)!;
  const close = r.matches.find((m) => m.id === 902)!;
  assert.deepEqual(meets.unmet, []);
  assert.deepEqual(close.unmet.sort(), ["relocation", "salary"]);
  const text = matchText(r);
  assert.match(text, /Senior Go Engineer[^\n]*\[meets the stated conditions\]/);
  assert.match(text, /\[close option, misses: (salary, relocation|relocation, salary)\]/);
});

test("skills and grade are fit, not conditions: a missing skill leaves unmet empty", () => {
  const r = rank([vac(903, "Senior Go Engineer", ["Go", "Rust", "Kafka", "Postgres"])], "Go");
  assert.equal(r.matches.length, 1);
  assert.deepEqual(r.matches[0]!.unmet, []);
  assert.match(matchText(r), /weak match/, "one skill of four scores under the weak line");
});

test("a condition the post does not state is not a pass: the role is a close option", () => {
  const r = rank([vac(904, "Senior Go Engineer", ["Go", "Kafka"], { relocation: true })], "Go, Kafka, relocation, from 6000 EUR, English B2");
  const m = r.matches[0]!;
  assert.deepEqual(m.unmet, []);
  assert.deepEqual(m.unstated.sort(), ["english", "salary"]);
  assert.match(matchText(r), /close option, the post does not state: (salary, english|english, salary)/);
  assert.doesNotMatch(matchText(r), /meets the stated conditions/);
});

test("weak is set by the server from one threshold", () => {
  const r = rank([vac(905, "Senior Go Engineer", ["Go", "Rust", "Kafka", "Postgres"]), vac(906, "Senior Go Engineer", ["Go"])], "Go, senior");
  assert.equal(r.matches.find((m) => m.id === 905)!.weak, true);
  assert.equal(r.matches.find((m) => m.id === 906)!.weak, false);
});

test("a profile with no conditions is not told every role meets them", () => {
  const text = matchText(rank([vac(907, "Senior Go Engineer", ["Go"])], "Go"));
  assert.match(text, /\[no conditions stated\]/);
  assert.doesNotMatch(text, /meets the stated conditions/);
});

test("a salary with only a lower bound below the expectation is unconfirmed, not a miss", () => {
  const feed = [
    vac(951, "Senior Python Engineer", ["Python"], { salaryMin: 5500, currency: "EUR" }),
    vac(952, "Senior Python Engineer", ["Python"], { salaryMin: 3000, salaryMax: 5500, currency: "EUR" }),
    vac(953, "Senior Python Engineer", ["Python"], { salaryMin: 6500, currency: "EUR" }),
  ];
  const r = rank(feed, "Senior Python, from 6000 EUR", 10);
  const m = (id: number) => r.matches.find((x) => x.id === id)!;
  const pay = (id: number) => m(id).reasons.find((x) => x.kind === "salary")!;
  assert.equal(pay(951).text, "from €5500; no upper bound stated, your €6000 is not confirmed");
  assert.equal(pay(951).textRu, "от €5500; верхняя граница не указана, ваш ориентир €6000 не подтверждён");
  assert.equal(pay(951).unsure, true);
  assert.deepEqual(m(951).unmet, [], "an open-ended range is not a miss");
  assert.deepEqual(m(951).unstated, ["salary"]);
  assert.equal(pay(952).text, "range tops out at €5500, below your €6000");
  assert.deepEqual(m(952).unmet, ["salary"], "a known ceiling below the expectation is a miss");
  assert.equal(pay(953).ok, true);
  assert.equal(pay(953).text, "pays from €6500, expectation €6000");
  const text = matchText(r);
  assert.match(text, /\? from €5500; no upper bound stated/, "chat hosts see it as unconfirmed, not as a miss");
  assert.match(text, /- range tops out at €5500/);
});
