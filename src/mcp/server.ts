// Public MCP endpoint: the same A2UI dashboard as an MCP App.
//
// Two tools and one ui:// resource. Inside Claude or ChatGPT the host model is
// the editor: it reads the catalog from the edit tool's description and sends
// a slash command or a whole A2UI v1.0 surface. No Google sign-in and no
// Anthropic key are involved; state is per dashboard_id and expires after 24 h.
//
// No tool takes a Telegram peer: the feed is fixed server side.

import { createHash } from "node:crypto";
import { suggestions, suggestionsText } from "../feed/suggest.ts";
import { matchText, rank } from "../match/rank.ts";
import { McpServer, ProtocolError, ResourceTemplate, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { COVERAGE } from "./coverage.ts";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod/v4";
import { CATALOG_ID, catalogSummary, createSurfaceMessage, type Surface } from "../a2ui/catalog.ts";
import { SurfaceError, type SurfaceStore } from "../a2ui/surfaces.ts";
import { isCommand, runCommand } from "../edit/commands.ts";
import { feedData, feedSummary } from "../feed/data.ts";
import { RESOURCE_DAYS, WHATS_NEW_URI, WhatsNewError, resourceIds, whatsNew, whatsNewText } from "../feed/whatsnew.ts";
import type { FeedStore } from "../feed/store.ts";
import { RateLimiter } from "../limits.ts";
import { EventsError, SEP_EXTENSION, eventsList, type EventsHub } from "../events/hub.ts";

/** Served by /help with the component reference (kept out of the edit tool description). */
const SURFACE_HELP =
  "Surface: A2UI v1.0 flat component list, one component with id \"root\", children by id, ids lowercase with underscores. " +
  "ui = {sort: date|salary, filters: {...}, style: {scheme: light|dark|auto, accent, density}}. Start from the surface returned by jobfeed_feed_dashboard and make the smallest change.";

/** The URI before views were versioned; still served (the current view) for chats that hold it. */
export const LEGACY_RESOURCE_URI = "ui://mctl-jobfeed/dashboard.html";

/**
 * The view's URI carries a hash of its HTML. Hosts cache a ui:// resource by URI
 * (ChatGPT kept rendering an old view after a deploy), so a changed view must be
 * a new URI; an unchanged one keeps its URI and its cache.
 */
let viewUriCache: { html: string; uri: string } | null = null;
export function viewUri(html: string): string {
  // buildMcpServer runs per request; the HTML is built once, so hash it once.
  if (viewUriCache?.html !== html) viewUriCache = { html, uri: `ui://mctl-jobfeed/dashboard-${createHash("sha256").update(html).digest("hex").slice(0, 12)}.html` };
  return viewUriCache.uri;
}

export interface McpDeps {
  feed: FeedStore;
  surfaces: SurfaceStore;
  appHtml: () => string;
  publicUrl: string;
  version: string;
  /** MCP Events (vacancy.posted by webhook); absent = not offered. */
  events?: EventsHub | null;
}

const editLimiter = new RateLimiter(120, 60 * 60 * 1000);
// All MCP edits together: bounds churn of new dashboards whatever the caller IP.
const editGlobal = new RateLimiter(3_000, 60 * 60 * 1000);

function versionOf(deps: McpDeps, key: string): string {
  return `${deps.surfaces.rev(key)}:${deps.feed.get().fetchedAt ?? "none"}`;
}

function dashboardResult(deps: McpDeps, key: string, note?: string) {
  const surface = deps.surfaces.get(key);
  const snap = deps.feed.get();
  const version = versionOf(deps, key);
  const filters = surface.ui.filters ?? {};
  const suggest = suggestions(snap, Date.now(), filters);
  const text = [
    note,
    feedSummary(snap),
    COVERAGE,
    Object.keys(filters).length ? `Saved filters on this dashboard: ${JSON.stringify(filters)} (clear with command "/filter clear").` : null,
    suggestionsText(suggest),
    `Dashboard id: ${key}. Change it with jobfeed_edit_dashboard (a slash command such as "/filter stack:Go" or a complete A2UI v1.0 surface).`,
    `Same dashboard on the web: ${deps.publicUrl}`,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      dashboardId: key,
      version,
      catalogId: CATALOG_ID,
      surface: { components: surface.components, ui: surface.ui },
      a2ui: [createSurfaceMessage(surface, feedData(snap))],
      suggestions: suggest,
      coverage: COVERAGE,
    },
  };
}

/**
 * One JSON line per tool call: which tool, what it changed, how it ended. Enough
 * to answer "why is this dashboard empty" from the logs. Profiles are never
 * logged (the tool descriptions promise it): only their length.
 */
export function logTool(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", msg: "mcp tool", ...fields }));
}

type Handled = { isError?: boolean; content: Array<{ type: "text"; text: string }> };
function withLog<A, R extends Handled>(
  tool: string,
  fn: (args: A) => Promise<R> | R,
  fields: (args: A, r: R) => Record<string, unknown> | null,
): (args: A) => Promise<R> {
  return async (args: A) => {
    const t0 = Date.now();
    try {
      const r = await fn(args);
      const f = fields(args, r);
      if (f) logTool({ tool, outcome: r.isError ? "error" : "ok", ms: Date.now() - t0, ...f, ...(r.isError ? { error: r.content[0]?.text.slice(0, 300) } : {}) });
      return r;
    } catch (err) {
      logTool({ tool, outcome: "exception", ms: Date.now() - t0, error: String((err as Error)?.message ?? err).slice(0, 300) });
      throw err;
    }
  };
}

/** The dashboard as it is after a call: what the logs need to explain what a viewer sees. */
function dashboardState(deps: McpDeps, key: string): Record<string, unknown> {
  const s = deps.surfaces.get(key);
  return { dashboard: key.slice(0, 14), filters: s.ui.filters ?? {}, sort: s.ui.sort, components: s.components.length };
}

function resolveKey(deps: McpDeps, id: string | undefined): { key: string; note?: string } {
  // A minted id is valid even when nothing is stored yet (never edited),
  // unless its edits were evicted: then say so instead of silently showing the
  // shared layout under the same id.
  if (id && deps.surfaces.isMcpKey(id) && !deps.surfaces.wasEvicted(id)) return { key: id };
  const key = deps.surfaces.newMcpKey();
  return { key, note: id ? `Dashboard ${id} has expired; started a new one from the shared layout.` : undefined };
}

export function buildMcpServer(deps: McpDeps): McpServer {
  const VIEW_URI = viewUri(deps.appHtml());
  const server = new McpServer(
    { name: "mctl-jobfeed", version: deps.version },
    {
      instructions:
        "A live dashboard of IT vacancies from a public Telegram job feed, described in A2UI v1.0 and rendered as an MCP App. " +
        "Call jobfeed_feed_dashboard to show it. To change the layout, call jobfeed_edit_dashboard with the dashboard id it returned. " +
        "For \"what is new for me\", call jobfeed_whats_new with the user's profile and a min_score. " +
        `Clients on protocol 2026-07-28 can subscribe to ${WHATS_NEW_URI} (subscriptions/listen): it is updated when a new role is posted; ` +
        "on that notification, call jobfeed_whats_new with the user's profile to decide whether to tell them. " +
        "Clients with MCP Events can subscribe to vacancy.posted (webhook) with filters such as stack, location or minSalaryEUR, and get each new matching role as it is posted. " +
        "The server stores no profile. " +
        COVERAGE,
      capabilities: {
        resources: { subscribe: true, listChanged: false },
        // MCP Events, advertised both ways: SEP-3415 reads the extension, ChatGPT (OpenAI's
        // earlier draft) reads capabilities.events. One implementation answers both.
        ...(deps.events ? { events: {}, extensions: { [SEP_EXTENSION]: { listChanged: false } } } : {}),
      } as never,
    },
  );
  if (deps.events) registerEvents(server, deps.events);

  server.registerResource(
    "new vacancies",
    WHATS_NEW_URI,
    {
      title: `Job feed: roles posted in the last ${RESOURCE_DAYS} days`,
      description: `Roles posted in the last ${RESOURCE_DAYS} days, newest first, as JSON. Subscribe to be told when a new one is posted.`,
      mimeType: "application/json",
    },
    async () => {
      const r = whatsNew(deps.feed.get(), { days: RESOURCE_DAYS, limit: 50 });
      return { contents: [{ uri: WHATS_NEW_URI, mimeType: "application/json", text: JSON.stringify({ ...r, coverage: COVERAGE }) }] };
    },
  );

  const viewContents = (uri: string) => ({
    contents: [
      {
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: deps.appHtml(),
        // Self-contained: no external scripts, styles, images or connections.
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
      },
    ],
  });
  for (const [name, uri] of [["job feed dashboard view", VIEW_URI], ["job feed dashboard view (legacy URI)", LEGACY_RESOURCE_URI]] as const) {
    registerAppResource(server, name, uri, { description: "Renders the A2UI v1.0 dashboard surface.", mimeType: RESOURCE_MIME_TYPE }, async () => viewContents(uri));
  }
  // Any earlier hashed URI (a chat from before the last view change, or a read that
  // lands on another pod mid-rollout) gets the current view rather than "not found".
  server.registerResource(
    "job feed dashboard view (earlier versions)",
    new ResourceTemplate("ui://mctl-jobfeed/dashboard-{hash}.html", { list: undefined }),
    { description: "Renders the A2UI v1.0 dashboard surface.", mimeType: RESOURCE_MIME_TYPE },
    async (uri) => viewContents(uri.href),
  );

  registerAppTool(
    server,
    "jobfeed_feed_dashboard",
    {
      title: "Show the IT job feed dashboard",
      description:
        "Shows IT vacancies from the public @g_jobbot Telegram job bot as a live dashboard (KPIs, salary histogram, stack and location charts, vacancy cards). " +
        "Figures and charts cover the last 12 months; the list shows roles posted in the last 30 days, newest first, with older ones behind a toggle. " +
        "Pass dashboard_id to reopen an earlier dashboard. since_version lets the view poll cheaply.",
      inputSchema: z.object({
        dashboard_id: z.string().max(40).optional().describe("An id returned by an earlier call, e.g. m:0123..."),
        since_version: z.string().max(80).optional().describe("Return unchanged:true when the dashboard still has this version."),
      }),
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: VIEW_URI, visibility: ["model", "app"] } },
    },
    withLog("jobfeed_feed_dashboard", async ({ dashboard_id, since_version }: { dashboard_id?: string; since_version?: string }) => {
      if (since_version && dashboard_id && deps.surfaces.isMcpKey(dashboard_id) && !deps.surfaces.wasEvicted(dashboard_id)) {
        if (versionOf(deps, dashboard_id) === since_version) {
          return { content: [{ type: "text" as const, text: "unchanged" }], structuredContent: { dashboardId: dashboard_id, unchanged: true } };
        }
      }
      const { key, note } = resolveKey(deps, dashboard_id);
      return dashboardResult(deps, key, note);
    }, (a, r) => {
      // The view polls every 10 s with since_version; log openings and real changes only.
      const sc = (r as { structuredContent?: { dashboardId?: string; unchanged?: boolean } }).structuredContent;
      if (sc?.unchanged || a.since_version) return null;
      return { requested: a.dashboard_id ? a.dashboard_id.slice(0, 14) : null, ...(sc?.dashboardId ? dashboardState(deps, sc.dashboardId) : {}) };
    }),
  );

  server.registerTool(
    "jobfeed_match_vacancies",
    {
      title: "Match a candidate profile to the job feed vacancies",
      description:
        "Ranks the vacancies posted in the last 12 months (and not past a stated deadline) against a candidate profile: a pasted resume, or just skills, grade and wishes " +
        "(e.g. \"Senior Go, Kubernetes, Kafka, 7 years, relocation, from 6000 EUR, English B2\"). " +
        "Deterministic and explainable: each match lists the skills it shares, the ones it misses, and grade, salary, format and English fit. " +
        "The profile is not stored or logged.",
      inputSchema: z.object({
        profile: z.string().min(2).max(8000).describe("Resume text or a short description of skills and wishes."),
        limit: z.number().int().min(1).max(25).optional().describe("How many matches to return (default 10)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    withLog("jobfeed_match_vacancies", ({ profile, limit }: { profile: string; limit?: number }) => {
      const snap = deps.feed.get();
      const r = { ...rank(snap.vacancies, profile, limit ?? 10), feed: { status: snap.status, fetchedAt: snap.fetchedAt } };
      return { content: [{ type: "text" as const, text: `${matchText(r)}\n${COVERAGE}` }], structuredContent: { ...r, coverage: COVERAGE } as Record<string, unknown> };
    }, (a, r) => {
      const sc = r.structuredContent as { matches?: unknown[]; feed?: { status?: string } };
      return { profileChars: a.profile.length, limit: a.limit ?? 10, results: sc.matches?.length ?? 0, feed: sc.feed?.status };
    }),
  );

  server.registerTool(
    "jobfeed_whats_new",
    {
      title: "What is new in the IT job feed",
      description:
        "Lists the roles posted after a moment (default: the last 7 days; at most 90), newest first, leaving out roles past a stated deadline. " +
        "Give a profile (resume text or \"Go, Kubernetes, senior, from 6000 EUR, relocation\") to score each new role and keep only those at min_score or above, best first. " +
        "Scores are the same as jobfeed_match_vacancies. Use it for \"what is new for me this week\", or after a notification on " + WHATS_NEW_URI + ". " +
        "The profile is not stored or logged. If the feed cannot be read the answer says so; that is not \"nothing new\".",
      inputSchema: z.object({
        since: z.string().max(40).optional().describe("ISO date or date-time, e.g. 2026-11-22. Overrides days."),
        days: z.number().min(0).max(90).optional().describe("How many days back to look when since is not given (default 7)."),
        profile: z.string().min(2).max(8000).optional().describe("Resume text or a short description of skills and wishes."),
        min_score: z.number().int().min(0).max(100).optional().describe("With a profile: only roles scoring at least this (0-100). Default: any role sharing a skill."),
        limit: z.number().int().min(1).max(50).optional().describe("How many roles to return (default 20)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    withLog("jobfeed_whats_new", ({ since, days, profile, min_score, limit }: { since?: string; days?: number; profile?: string; min_score?: number; limit?: number }) => {
      try {
        const r = whatsNew(deps.feed.get(), { since, days, profile, minScore: min_score, limit });
        return { content: [{ type: "text" as const, text: `${whatsNewText(r, deps.publicUrl)}\n${COVERAGE}` }], structuredContent: { ...r, coverage: COVERAGE } as Record<string, unknown> };
      } catch (err) {
        if (err instanceof WhatsNewError) return { content: [{ type: "text" as const, text: err.message }], isError: true };
        throw err;
      }
    }, (a, r) => {
      const sc = (r as { structuredContent?: { state?: string; newCount?: number; matching?: number } }).structuredContent;
      return { since: a.since, days: a.days, profileChars: a.profile?.length ?? 0, minScore: a.min_score, state: sc?.state, newCount: sc?.newCount, matching: sc?.matching };
    }),
  );

  server.registerPrompt(
    "whats_new_for_me",
    {
      title: "What is new for me in the job feed",
      description: "Asks for the roles posted recently that fit a profile.",
      argsSchema: z.object({
        profile: z.string().max(2000).describe("Skills, grade and wishes, e.g. Senior Go, Kubernetes, from 6000 EUR, relocation"),
        days: z.string().max(3).optional().describe("How many days back (default 7)"),
      }),
    },
    ({ profile, days }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Use jobfeed_whats_new with days=${Number(days) > 0 ? Math.min(Number(days), 90) : 7}, min_score=60 and this profile, then tell me which new roles fit and why:\n\n${profile}`,
          },
        },
      ],
    }),
  );

  registerAppTool(
    server,
    "jobfeed_edit_dashboard",
    {
      title: "Change the job feed dashboard",
      description:
        "Changes the filters, sorting, theme or layout of a dashboard shown by jobfeed_feed_dashboard. " +
        "Pass command, a slash command such as /filter q:backend, /filter stack:Go location:Кипр, /sort salary, /theme dark, /filter clear or /undo; " +
        "or pass surface, a complete A2UI v1.0 surface {components, ui} for layout changes. " +
        "The command /help returns every command and the component reference for surfaces.",
      inputSchema: z.object({
        dashboard_id: z.string().max(40).describe("The id returned by jobfeed_feed_dashboard."),
        command: z.string().max(200).optional(),
        surface: z.record(z.string(), z.unknown()).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: VIEW_URI, visibility: ["model", "app"] } },
    },
    withLog("jobfeed_edit_dashboard", async ({ dashboard_id, command, surface }: { dashboard_id: string; command?: string; surface?: Record<string, unknown> }) => {
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
      if ((command === undefined) === (surface === undefined)) return fail("Give exactly one of command or surface.");
      const { key, note } = resolveKey(deps, dashboard_id);
      if (!editLimiter.take(key) || !editGlobal.take("all")) return fail("Too many edits; try again later.");
      try {
        if (command !== undefined) {
          if (!isCommand(command)) return fail("command must start with /, see /help");
          const r = runCommand(command, deps.surfaces.get(key), { isAdmin: false });
          switch (r.kind) {
            case "help":
              // The component reference lives here, not in the tool description: the full
              // spec there read to ChatGPT's tool classifier as an attempt to steer it.
              return { content: [{ type: "text" as const, text: `${r.message}\n\n${SURFACE_HELP}\n\n${catalogSummary()}` }] };
            case "error":
              return fail(r.message);
            case "share":
              return fail("/share is for the page owner");
            case "undo":
              if (!deps.surfaces.undo(key)) return fail("nothing to undo");
              return dashboardResult(deps, key, note ?? "Undone.");
            case "reset":
              deps.surfaces.reset(key);
              return dashboardResult(deps, key, note ?? "Reset to the default layout.");
            case "surface":
              deps.surfaces.set(key, r.surface);
              return dashboardResult(deps, key, note ?? r.message);
          }
        }
        const next = { ...(surface as object), surfaceId: "main" } as Surface;
        deps.surfaces.set(key, next);
        return dashboardResult(deps, key, note ?? "Layout updated.");
      } catch (err) {
        if (err instanceof SurfaceError) return fail("Invalid surface, nothing changed:\n" + err.problems.slice(0, 15).join("\n"));
        throw err;
      }
    }, (a, r) => {
      const sc = (r as { structuredContent?: { dashboardId?: string } }).structuredContent;
      const key = sc?.dashboardId ?? a.dashboard_id;
      return {
        requested: a.dashboard_id?.slice(0, 14),
        input: a.command !== undefined ? a.command.slice(0, 200) : "surface",
        ...(key && deps.surfaces.isMcpKey(key) ? dashboardState(deps, key) : {}),
      };
    }),
  );

  return server;
}

const EventParams = z.looseObject({});

function registerEvents(server: McpServer, hub: EventsHub): void {
  const dialect = (): "sep" | "openai" => {
    const caps = server.server.getClientCapabilities() as { extensions?: Record<string, unknown> } | undefined;
    return caps?.extensions?.[SEP_EXTENSION] ? "sep" : "openai";
  };
  const call = async <T>(method: string, fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof EventsError) {
        logTool({ tool: method, outcome: "error", code: err.code, error: err.message.slice(0, 200) });
        throw new ProtocolError(err.code, err.message, err.data);
      }
      throw err;
    }
  };
  server.server.setRequestHandler("events/list", { params: EventParams }, () => eventsList() as never);
  server.server.setRequestHandler("events/subscribe", { params: EventParams }, (p) =>
    call("events/subscribe", () => hub.subscribe(p as Record<string, unknown>, dialect())) as never,
  );
  server.server.setRequestHandler("events/unsubscribe", { params: EventParams }, (p) =>
    call("events/unsubscribe", () => hub.unsubscribe(p as Record<string, unknown>)) as never,
  );
}

/**
 * Tells subscribers of WHATS_NEW_URI when a role appears in it. Only a role id
 * not seen in the previous readable snapshot counts: refreshes that change
 * nothing, roles ageing out, and an unreadable feed send nothing.
 */
export function watchNewRoles(feed: FeedStore, notify: (uri: string) => void, now: () => number = Date.now): () => void {
  let known = resourceIds(feed.get(), now());
  return feed.onChange((snap) => {
    const ids = resourceIds(snap, now());
    if (!ids) return; // could not read: keep the last known set, say nothing
    const appeared = known !== null && [...ids].some((id) => !known!.has(id));
    known = ids;
    if (appeared) notify(WHATS_NEW_URI);
  });
}

export function mcpNodeHandler(deps: McpDeps) {
  const handler = createMcpHandler(() => buildMcpServer(deps), {
    onerror: (err) => console.error(JSON.stringify({ level: "warn", msg: "mcp request failed", error: err.message })),
    maxSubscriptions: 256,
  });
  if (deps.events) {
    const hub = deps.events;
    deps.feed.onChange((snap) => {
      try {
        hub.onSnapshot(snap);
      } catch (err) {
        console.error(JSON.stringify({ level: "warn", msg: "events: announce failed", error: (err as Error).message }));
      }
    });
  }
  watchNewRoles(deps.feed, (uri) => {
    // A push problem must not look like a failed feed refresh or skip other listeners.
    try {
      handler.notify.resourceUpdated(uri);
      console.log(JSON.stringify({ level: "info", msg: "new roles: subscribers notified", uri }));
    } catch (err) {
      console.error(JSON.stringify({ level: "warn", msg: "new roles: notify failed", error: (err as Error).message }));
    }
  });
  return toNodeHandler(handler);
}
