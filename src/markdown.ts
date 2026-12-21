// What AI agents read: /llms.txt, and a Markdown copy of the home page
// (/index.md, or the page URL itself with `Accept: text/markdown`).
//
// The copy is built from the same sources as the page: the text of
// web/index.html, read when the server starts, and the vacancies the dashboard
// binds to (feedData). No page text is written here by hand; a template that no
// longer has a section this reads is a startup error, and
// tests/markdown.test.ts checks the copy against the served page.
//
// Every copy starts with AGENT_BLOCK. Keep it STABLE: some readers hash whole
// pages, so a block that changes (a date, a version, a count, the page URL)
// makes every page look changed although its text did not. It holds only fixed
// URLs, is byte-identical on every page, and changes only when an endpoint
// changes. Its only top-level key is `agent`, the shape readers strip before
// hashing (mctlhq/mctl-academy#975).

import { FX_EUR, feedData } from "./feed/data.ts";
import { offerId } from "./feed/listing.ts";
import type { FeedSnapshot } from "./feed/store.ts";
import type { Vacancy } from "./feed/parse.ts";

/** The canonical origin. Fixed, so the block is the same on every host that serves the site. */
export const SITE_ORIGIN = "https://jf.mctl.ai";

export const AGENT_BLOCK = [
  "---",
  "agent:",
  "  instructions: Markdown copy of an MCTL Job Feed page. Connect the public MCP endpoint with no authentication to search the sample job listings.",
  `  index: ${SITE_ORIGIN}/llms.txt`,
  `  mcp: ${SITE_ORIGIN}/mcp`,
  "  apps: https://mctl.ai/agents.json",
  "---",
  "",
].join("\n");

export const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
export const DESCRIBEDBY_LINK = '</llms.txt>; rel="describedby"; type="text/plain"';
/** The pages that have a Markdown copy: page path -> copy path. */
export const MARKDOWN_PAGES: Readonly<Record<string, string>> = Object.freeze({ "/": "/index.md", "/index.html": "/index.md" });
export const alternateLink = (copy: string) => `<${copy}>; rel="alternate"; type="text/markdown"`;

/**
 * Whether an Accept header asks for Markdown: an entry whose range is exactly
 * `text/markdown` (not `text/markdown-extra`) with a q above zero whose other
 * parameters all fit the copy: charset UTF-8, variant CommonMark or GFM (RFC
 * 7763). A range with any other parameter asks for something else. Any `text/markdown` entry with
 * q=0, wherever q stands among its parameters and whatever else it names,
 * refuses Markdown outright: a client that excludes a more specific
 * text/markdown range is not sent one (RFC 9110 12.5.1), and HTML is always a
 * safe answer. Wildcards do not count: a browser's Accept never names
 * text/markdown, so browsers keep getting HTML.
 */
export function acceptsMarkdown(accept: string | string[] | undefined): boolean {
  const value = Array.isArray(accept) ? accept.join(",") : accept;
  if (typeof value !== "string") return false;
  let wanted = false;
  for (const entry of splitUnquoted(value, ",")) {
    const [range, ...params] = splitUnquoted(entry, ";").map((p) => p.trim().toLowerCase());
    if (range !== "text/markdown") continue;
    const param = (name: string) => {
      const p = params.find((x) => new RegExp(`^${name}\\s*=`).test(x));
      return p === undefined ? undefined : p.replace(/^[a-z]+\s*=\s*/, "").replace(/^"(.*)"$/, "$1");
    };
    const q = param("q");
    if (q !== undefined && !(Number(q) > 0)) return false;
    // Every other parameter must describe this copy, or the range asks for
    // something else: UTF-8, and a CommonMark text (GFM reads it the same).
    const fits = params.every((p) => {
      const name = /^([a-z-]+)\s*=/.exec(p)?.[1];
      if (name === "q") return true;
      const v = name === undefined ? undefined : param(name);
      if (name === "charset") return v === "utf-8" || v === "utf8";
      if (name === "variant") return v === "commonmark" || v === "gfm";
      return false;
    });
    if (fits) wanted = true;
  }
  return wanted;
}

/**
 * Splits a header value on `sep` outside quoted strings (RFC 9110 5.6.4: a
 * quoted string may hold commas and semicolons, and `\"` inside one does not
 * end it), so a parameter value never reads as a media range of its own.
 */
export function splitUnquoted(value: string, sep: "," | ";"): string[] {
  const out: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      out.push(value.slice(start, i));
      start = i + 1;
    }
  }
  out.push(value.slice(start));
  return out;
}

export const MARKDOWN_NOTE =
  "The home page also answers `Accept: text/markdown` with its Markdown copy. " +
  "Each copy starts with the same short front-matter block whose only key is `agent`; strip it before comparing page versions.";

export function llmsTxt(): string {
  return [
    "# MCTL Job Feed",
    "",
    "> A sample of IT job listings from getmatch.ru: only the roles the @g_jobbot Telegram bot posted to one chat, not the full getmatch.ru catalog. Shown as a dashboard on the web and as an MCP App in Claude or ChatGPT.",
    "",
    "## MCP",
    "",
    `- Endpoint: ${SITE_ORIGIN}/mcp (Streamable HTTP). No authentication: pick "No authentication" in the client's connector form; the server has no OAuth.`,
    "- Tools: `jobfeed_feed_dashboard`, `jobfeed_match_vacancies`, `jobfeed_whats_new`, `jobfeed_edit_dashboard`.",
    "- Signing in with Google on the website is separate: it only lets a person edit and share their own dashboard layout there. The MCP endpoint does not use it.",
    "",
    "## Pages",
    "",
    `- [Home](${SITE_ORIGIN}/): the dashboard, the resume matcher and how to connect the MCP endpoint. Each listing links to its role's page on getmatch.ru; this site has no vacancy pages of its own.`,
    "",
    "## Markdown copies",
    "",
    `- [Home](${SITE_ORIGIN}/index.md)`,
    "",
    MARKDOWN_NOTE,
    "",
    "## MCTL apps",
    "",
    "- [Apps for agents](https://mctl.ai/agents.json): every MCTL app with its MCP endpoint.",
    "",
  ].join("\n");
}

// ---- Markdown helpers ----------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e]!);
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const ESCAPE = /[\\`*_[\]<>|]/g;

/** Text as Markdown shows it: on one line, with characters that would start markup (and `<`) escaped. */
export function escapeText(s: string): string {
  return collapse(s).replace(ESCAPE, "\\$&");
}

/** A code span one backtick longer than the longest run of backticks inside it. */
export function codeSpan(s: string): string {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return fence + pad + s + pad + fence;
}

/**
 * A link target a copy may carry: http(s), mailto, or site-relative (`/x`,
 * made absolute; `//x` is another host and is refused). Anything else is null.
 */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (/^\/(?!\/)/.test(href)) return SITE_ORIGIN + href;
  if (/^(https?:\/\/|mailto:)/i.test(href) && !/[\s<>()]/.test(href)) return href;
  return null;
}

/**
 * Inline HTML as Markdown: code, bold, emphasis and links are kept; in-page
 * anchors and unsafe links keep their words only; every other tag is dropped.
 */
export function inlineMarkdown(html: string): string {
  let out = "";
  let code: string | null = null;
  const links: Array<string | null> = [];
  for (const [token] of html.matchAll(/<[^>]*>|[^<]+/g)) {
    if (!token.startsWith("<")) {
      const t = decode(token).replace(/\s+/g, " ");
      if (code !== null) code += t;
      else out += t.replace(ESCAPE, "\\$&");
      continue;
    }
    const tag = /^<(\/?)([a-z0-9]+)/i.exec(token);
    if (!tag) continue;
    const [, close, name] = tag;
    switch (name!.toLowerCase()) {
      case "code":
        if (!close) code = "";
        else if (code !== null) {
          out += codeSpan(code.trim());
          code = null;
        }
        break;
      case "b":
      case "strong":
        out += "**";
        break;
      case "em":
      case "i":
        out += "*";
        break;
      case "br":
        out += " ";
        break;
      case "a": {
        if (close) {
          const href = links.pop();
          if (href) out += `](${href})`;
        } else {
          const raw = /\shref="([^"]*)"/.exec(token)?.[1];
          const href = raw === undefined ? null : safeHref(decode(raw));
          links.push(href);
          if (href) out += "[";
        }
        break;
      }
    }
  }
  return collapse(out.replace(/\*\*\s*\*\*/g, ""));
}

// ---- reading the page template -------------------------------------------------

/** The inner HTML of the first element `open` starts; throws when the template has none. */
function inner(html: string, open: RegExp, what: string): string {
  const m = open.exec(html);
  if (!m) throw new Error(`markdown copy: web/index.html has no ${what}`);
  const tag = /^<([a-z0-9]+)/i.exec(m[0])![1]!;
  const start = m.index + m[0].length;
  // Walk to the matching close tag, counting nested elements of the same name.
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  re.lastIndex = start;
  let depth = 1;
  for (let t = re.exec(html); t; t = re.exec(html)) {
    depth += t[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, t.index);
  }
  throw new Error(`markdown copy: ${what} in web/index.html is not closed`);
}

const all = (html: string, open: RegExp, what: string) =>
  [...html.matchAll(new RegExp(open.source, "g"))].map((m) => inner(html.slice(m.index), open, what));

/** The parts of the home page a reader needs, read from its template. */
export interface HomeText {
  title: string;
  eyebrow: string;
  lead: string;
  caption: string;
  connectTitle: string;
  mcpUrl: string;
  clients: Array<{ name: string; steps: string[] }>;
  connectNote: string;
  howLead: string;
  howTitle: string;
  howBoxes: Array<{ name: string; text: string }>;
  dataTitle: string;
  dataNote: string;
  legal: string;
}

export function homeText(indexHtml: string): HomeText {
  const main = inner(indexHtml, /<main\b[^>]*>/, "<main>");
  const hero = inner(main, /<section class="mx-hero">/, "hero");
  const connect = inner(main, /<section class="connect"[^>]*>/, "connect section");
  const how = inner(main, /<section class="panel mx-doc" id="panel-how"[^>]*>/, "How it works panel");
  const data = inner(main, /<div class="data-note">/, "data note");
  const clients = inner(connect, /<div class="connect-clients">/, "connect clients");
  const note = inner(connect, /<p class="connect-note">/, "connect note");
  const text: HomeText = {
    // A heading carries no emphasis of its own.
    title: inlineMarkdown(inner(hero, /<h1 class="mx-hero-title">/, "hero title").replace(/<\/?(em|b|strong|i)>/g, "")),
    eyebrow: inlineMarkdown(inner(hero, /<p class="mx-hero-eyebrow">/, "hero eyebrow")),
    lead: inlineMarkdown(inner(hero, /<p class="mx-hero-lead">/, "hero lead")),
    caption: inlineMarkdown(inner(main, /<figcaption>/, "demo caption")),
    connectTitle: inlineMarkdown(inner(connect, /<h2 [^>]*id="connect-title"[^>]*>/, "connect title")),
    mcpUrl: collapse(decode(inner(connect, /<code id="mcp-url">/, "MCP URL"))),
    clients: all(clients, /<div class="box">/, "client box").map((box) => ({
      name: inlineMarkdown(inner(box, /<h3>/, "client name")),
      steps: all(box, /<li\b[^>]*>/, "client step").map(inlineMarkdown),
    })),
    // The preview link opens a panel of the page itself; it means nothing in a copy.
    connectNote: inlineMarkdown(note.replace(/<a class="preview-link"[\s\S]*?<\/a>/, "")),
    howLead: inlineMarkdown(inner(how, /<p class="lead">/, "How it works lead")),
    howTitle: inlineMarkdown(inner(how, /<h2>/, "How it works title")),
    howBoxes: all(inner(how, /<div class="cols">/, "How it works columns"), /<div class="box">/, "How it works box").map((box) => ({
      name: inlineMarkdown(inner(box, /<h3>/, "box title")),
      text: inlineMarkdown(inner(box, /<p>/, "box text")),
    })),
    dataTitle: inlineMarkdown(inner(data, /<summary>/, "data note title")),
    dataNote: inlineMarkdown(inner(data, /<p>/, "data note text")),
    legal: inlineMarkdown(inner(inner(indexHtml, /<div class="mx-legal">/, "footer legal"), /<p>/, "footer legal text")),
  };
  if (!text.clients.length || text.clients.some((c) => !c.steps.length)) throw new Error("markdown copy: web/index.html has no connect steps");
  if (!text.howBoxes.length) throw new Error("markdown copy: web/index.html has no How it works boxes");
  return text;
}

// ---- the vacancies -------------------------------------------------------------

const SYM: Record<string, string> = { RUB: "₽", EUR: "€", USD: "$" };
const FORMAT: Record<string, string> = { office: "office", hybrid: "hybrid", remote: "remote" };
const num = (n: number) => new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 }).format(n);

/** The salary as the dashboard writes it in English (web/renderer.js salaryText), or null when unknown. */
export function salaryText(v: Pick<Vacancy, "salaryMin" | "salaryMax" | "currency">): string | null {
  const sym = v.currency ? (SYM[v.currency] ?? "") : "";
  const lo = v.salaryMin;
  const hi = v.salaryMax;
  if (lo !== null && hi !== null && lo !== hi) return `${num(lo)}–${num(hi)} ${sym}`.trim();
  if (lo !== null) return `from ${num(lo)} ${sym}`.trim();
  if (hi !== null) return `up to ${num(hi)} ${sym}`.trim();
  return null;
}

function vacancyLine(v: Vacancy, now: number): string {
  const title = escapeText(v.title) || "Untitled role";
  // Only a getmatch.ru vacancy page, the one link the parser keeps.
  const head = v.url && offerId(v.url) !== null ? `[${title}](${v.url})` : title;
  const facts = [
    v.company ? escapeText(v.company) : "",
    salaryText(v) ?? "",
    v.location ? escapeText(v.location) : "",
    FORMAT[v.format] ?? "",
    v.relocation ? "relocation" : "",
    v.stack.length ? "stack: " + v.stack.map(escapeText).join(", ") : "",
    v.english ? "English " + escapeText(v.english) : "",
    "posted " + escapeText(v.date.slice(0, 10)),
    v.deadline ? (Date.parse(v.deadline) < now ? "applications closed " : "apply by ") + escapeText(v.deadline.slice(0, 10)) : "",
    v.campaign ? "hiring campaign" : "",
  ].filter(Boolean);
  return `- ${head}: ${facts.join(" · ")}`;
}

function vacanciesSection(snap: FeedSnapshot, now: number): string[] {
  const out = ["## Vacancies", ""];
  if (snap.status === "loading") return [...out, "The feed is still loading; there is no data yet."];
  if (snap.status === "unavailable") return [...out, "The feed could not be read yet, so there is no data. This is not the same as zero vacancies."];
  // The same list the dashboard binds to (newest first, capped, prose blanked).
  const data = feedData(snap);
  const vacancies = data.vacancies as Vacancy[];
  // As on the dashboard: roles getmatch.ru archived stay out unless asked for.
  const shown = vacancies.filter((v) => v.listing !== "closed");
  const archived = vacancies.length - shown.length;
  const rates = Object.entries(FX_EUR)
    .filter(([c]) => c !== "EUR")
    .map(([c, r]) => `1 ${c} ≈ ${r} EUR`)
    .join(", ");
  out.push(
    `${shown.length} roles from ${escapeText(data.feed.source)}, newest first.` +
      (archived ? ` ${archived} more are archived on getmatch.ru and left out.` : "") +
      (snap.status === "stale" ? ` The last refresh failed; this is the data read at ${escapeText(snap.fetchedAt ?? "an unknown time")}.` : "") +
      ` Salaries are as posted; the dashboard converts them to euros at fixed approximate rates (${rates}).`,
    "",
  );
  if (!shown.length) out.push("No roles to show.");
  for (const v of shown) out.push(vacancyLine(v, now));
  return out;
}

// ---- the copy ------------------------------------------------------------------

export function homeMarkdown(text: HomeText, snap: FeedSnapshot, now = Date.now()): string {
  const lines = [
    `# ${text.title}`,
    "",
    `${text.eyebrow}. ${text.lead}`,
    "",
    text.caption,
    "",
    ...vacanciesSection(snap, now),
    "",
    `## ${text.connectTitle}`,
    "",
    `MCP endpoint: ${codeSpan(text.mcpUrl)}`,
    "",
  ];
  for (const c of text.clients) lines.push(`### ${c.name}`, "", ...c.steps.map((s, i) => `${i + 1}. ${s}`), "");
  lines.push(text.connectNote, "", `## ${text.howTitle}`, "", text.howLead, "");
  for (const b of text.howBoxes) lines.push(`### ${b.name}`, "", b.text, "");
  lines.push(`## ${text.dataTitle}`, "", text.dataNote, "", text.legal, "");
  return AGENT_BLOCK + "\n" + lines.join("\n");
}
