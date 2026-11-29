// Deterministic slash commands. No LLM involved; each returns a new surface or
// an action for the store (undo/reset/share).

import { ACCENTS, childIds, ROOT_ID, type Filters, type HostStyle, type Surface } from "../a2ui/catalog.ts";

export type CommandResult =
  | { kind: "surface"; surface: Surface; message: string }
  | { kind: "undo" | "reset" | "share" | "unshare" | "sharelink" }
  | { kind: "help" | "error"; message: string };

export const HELP = [
  "/filter stack:Go,Python location:Cyprus format:office currency:EUR relocation:yes min:4000 q:backend",
  "/filter clear",
  "/sort salary | date",
  "/theme dark | light | auto  (the dashboard only; the page theme is the header switch)",
  "/accent " + ACCENTS.join(" | "),
  "/density compact | comfortable",
  "/layout cards | table | compact",
  "/hide <component id>",
  "/undo, /reset, /help",
  "/sharelink (a read-only link to your layout as it is now; anyone with the link can open it)",
  "/share, /unshare (page owner: publish your layout to everyone, or restore the default)",
].join("\n");

export function isCommand(input: string): boolean {
  return input.trimStart().startsWith("/");
}

/** Chat models quote multi-word values (q:"AI Infrastructure"); the quotes are not part of the value. */
function unquote(value: string): string {
  const v = value.trim();
  const close: Record<string, string> = { '"': '"', "'": "'", "«": "»", "“": "”", "„": "“" };
  const want = close[v[0] ?? ""];
  return want && v.length >= 2 && v.endsWith(want) ? v.slice(1, -1).trim() : value;
}

function setFilter(f: Filters, key: string, raw: string): string | null {
  const value = unquote(raw);
  switch (key) {
    case "stack":
      // Stack names never contain quotes: strip them per item, whether the whole list or each item was quoted.
      f.stack = raw.split(",").map((s) => s.trim().replace(/^["'«“„]+|["'»”“]+$/g, "").trim()).filter(Boolean).slice(0, 10);
      return null;
    case "location":
    case "company":
      f[key] = value.slice(0, 60);
      return null;
    case "q":
    case "query":
      f.query = value.slice(0, 60);
      return null;
    case "format":
      if (value !== "office" && value !== "hybrid" && value !== "remote") return "format must be office|hybrid|remote";
      f.format = value;
      return null;
    case "currency": {
      const c = value.toUpperCase();
      if (c !== "RUB" && c !== "EUR" && c !== "USD") return "currency must be RUB|EUR|USD";
      f.currency = c;
      return null;
    }
    case "relocation":
      f.relocation = /^(yes|true|1|да)$/i.test(value);
      return null;
    case "min": {
      const n = Number(value.replace(/[^\d.]/g, ""));
      if (!Number.isFinite(n) || n <= 0) return "min must be a number (EUR per month)";
      f.minSalaryEUR = n;
      return null;
    }
    default:
      return `unknown filter ${key}`;
  }
}

export function runCommand(input: string, current: Surface, ctx: { isAdmin: boolean }): CommandResult {
  const [rawName, ...rest] = input.trim().slice(1).split(/\s+/);
  const name = (rawName ?? "").toLowerCase();
  const arg = rest.join(" ").trim();
  const s = structuredClone(current);

  switch (name) {
    case "help":
      return { kind: "help", message: HELP };
    case "undo":
      return { kind: "undo" };
    case "reset":
      return { kind: "reset" };
    case "sharelink":
      return { kind: "sharelink" };
    case "share":
      if (!ctx.isAdmin) return { kind: "error", message: "/share is for the page owner" };
      return { kind: "share" };
    case "unshare":
      if (!ctx.isAdmin) return { kind: "error", message: "/unshare is for the page owner" };
      return { kind: "unshare" };
    case "filter": {
      if (arg === "" || arg === "clear") {
        s.ui.filters = {};
        return { kind: "surface", surface: s, message: "filters cleared" };
      }
      const f: Filters = { ...s.ui.filters };
      // key:value pairs; a value may contain spaces until the next key:
      const pairs = arg.match(/(\w+):(.*?)(?=\s+\w+:|$)/g);
      if (!pairs) return { kind: "error", message: "use /filter key:value, see /help" };
      for (const pair of pairs) {
        const i = pair.indexOf(":");
        const err = setFilter(f, pair.slice(0, i).toLowerCase(), pair.slice(i + 1).trim());
        if (err) return { kind: "error", message: err };
      }
      s.ui.filters = f;
      return { kind: "surface", surface: s, message: "filter applied" };
    }
    case "sort":
      if (arg !== "salary" && arg !== "date") return { kind: "error", message: "/sort salary | date" };
      s.ui.sort = arg;
      return { kind: "surface", surface: s, message: `sorted by ${arg}` };
    case "theme":
      if (arg !== "dark" && arg !== "light" && arg !== "auto") return { kind: "error", message: "/theme dark | light | auto" };
      s.ui.style.scheme = arg;
      return { kind: "surface", surface: s, message: `theme ${arg}` };
    case "accent":
      if (!(ACCENTS as readonly string[]).includes(arg)) return { kind: "error", message: "/accent " + ACCENTS.join(" | ") };
      s.ui.style.accent = arg as HostStyle["accent"];
      return { kind: "surface", surface: s, message: `accent ${arg}` };
    case "density":
      if (arg !== "compact" && arg !== "comfortable") return { kind: "error", message: "/density compact | comfortable" };
      s.ui.style.density = arg;
      return { kind: "surface", surface: s, message: `density ${arg}` };
    case "layout": {
      if (arg !== "cards" && arg !== "table" && arg !== "compact") return { kind: "error", message: "/layout cards | table | compact" };
      let found = false;
      for (const c of s.components) {
        if (c.component === "VacancyList") {
          c.layout = arg;
          found = true;
        }
      }
      if (!found) return { kind: "error", message: "there is no vacancy list on the page" };
      return { kind: "surface", surface: s, message: `list layout ${arg}` };
    }
    case "hide": {
      if (!arg || arg === ROOT_ID) return { kind: "error", message: "/hide <component id> (not the root)" };
      if (!s.components.some((c) => c.id === arg)) return { kind: "error", message: `no component ${arg}` };
      return { kind: "surface", surface: removeSubtree(s, arg), message: `hid ${arg}` };
    }
    default:
      return { kind: "error", message: `unknown command /${name}, see /help` };
  }
}

/** Removes a component and all of its descendants, and detaches it from its parent. */
export function removeSubtree(s: Surface, id: string): Surface {
  const byId = new Map(s.components.map((c) => [c.id, c]));
  const doomed = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    if (doomed.has(cur)) continue;
    doomed.add(cur);
    const c = byId.get(cur);
    if (c) stack.push(...childIds(c));
  }
  const kept = s.components.filter((c) => !doomed.has(c.id));
  for (const c of kept) {
    if (Array.isArray(c.children)) c.children = (c.children as string[]).filter((x) => !doomed.has(x));
  }
  // A Card whose only child was removed goes too.
  const orphanCards = kept.filter((c) => c.component === "Card" && doomed.has(c.child as string));
  let out: Surface = { ...s, components: kept };
  for (const card of orphanCards) out = removeSubtree(out, card.id);
  return out;
}
