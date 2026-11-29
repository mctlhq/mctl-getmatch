// Public MCP endpoint: the same A2UI dashboard as an MCP App.
//
// Two tools and one ui:// resource. Inside Claude or ChatGPT the host model is
// the editor: it reads the catalog from the edit tool's description and sends
// a slash command or a whole A2UI v1.0 surface. No Google sign-in and no
// Anthropic key are involved; state is per dashboard_id and expires after 24 h.
//
// No tool takes a Telegram peer: the feed is fixed server side.

import { matchText, rank } from "../match/rank.ts";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import * as z from "zod/v4";
import { CATALOG_ID, catalogSummary, createSurfaceMessage, type Surface } from "../a2ui/catalog.ts";
import { SurfaceError, type SurfaceStore } from "../a2ui/surfaces.ts";
import { HELP, isCommand, runCommand } from "../edit/commands.ts";
import { feedData, feedSummary } from "../feed/data.ts";
import type { FeedStore } from "../feed/store.ts";
import { RateLimiter } from "../limits.ts";

export const RESOURCE_URI = "ui://mctl-getmatch/dashboard.html";

export interface McpDeps {
  feed: FeedStore;
  surfaces: SurfaceStore;
  appHtml: () => string;
  publicUrl: string;
  version: string;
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
  const text = [
    note,
    feedSummary(snap),
    `Dashboard id: ${key}. Change it with getmatch_edit_dashboard (a slash command such as "/filter stack:Go" or a complete A2UI v1.0 surface).`,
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
    },
  };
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
  const server = new McpServer(
    { name: "mctl-getmatch", version: deps.version },
    {
      instructions:
        "A live dashboard of IT vacancies from a public Telegram job feed, described in A2UI v1.0 and rendered as an MCP App. " +
        "Call getmatch_feed_dashboard to show it. To change the layout, call getmatch_edit_dashboard with the dashboard id it returned.",
    },
  );

  registerAppResource(
    server,
    "getmatch dashboard view",
    RESOURCE_URI,
    { description: "Renders the A2UI v1.0 dashboard surface.", mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: deps.appHtml(),
          // Self-contained: no external scripts, styles, images or connections.
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppTool(
    server,
    "getmatch_feed_dashboard",
    {
      title: "Show the getmatch job feed dashboard",
      description:
        "Shows IT vacancies from the getmatch Telegram job bot as a live dashboard (KPIs, salary histogram, stack and location charts, vacancy cards). " +
        "Figures and charts cover the last 12 months; the list shows roles posted in the last 30 days, newest first, with older ones behind a toggle. " +
        "Pass dashboard_id to reopen an earlier dashboard. since_version lets the view poll cheaply.",
      inputSchema: z.object({
        dashboard_id: z.string().max(40).optional().describe("An id returned by an earlier call, e.g. m:0123..."),
        since_version: z.string().max(80).optional().describe("Return unchanged:true when the dashboard still has this version."),
      }),
      annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["model", "app"] } },
    },
    async ({ dashboard_id, since_version }) => {
      if (since_version && dashboard_id && deps.surfaces.isMcpKey(dashboard_id) && !deps.surfaces.wasEvicted(dashboard_id)) {
        if (versionOf(deps, dashboard_id) === since_version) {
          return { content: [{ type: "text" as const, text: "unchanged" }], structuredContent: { dashboardId: dashboard_id, unchanged: true } };
        }
      }
      const { key, note } = resolveKey(deps, dashboard_id);
      return dashboardResult(deps, key, note);
    },
  );

  server.registerTool(
    "getmatch_match_vacancies",
    {
      title: "Match a candidate profile to the getmatch vacancies",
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
    async ({ profile, limit }) => {
      const snap = deps.feed.get();
      const r = { ...rank(snap.vacancies, profile, limit ?? 10), feed: { status: snap.status, fetchedAt: snap.fetchedAt } };
      return { content: [{ type: "text" as const, text: matchText(r) }], structuredContent: r as unknown as Record<string, unknown> };
    },
  );

  registerAppTool(
    server,
    "getmatch_edit_dashboard",
    {
      title: "Change the getmatch dashboard",
      description:
        "Changes one dashboard. Give exactly one of: command (a slash command) or surface (the complete new A2UI v1.0 surface: {components, ui}).\n\n" +
        "Slash commands:\n" + HELP + "\n\n" +
        "Surface: A2UI v1.0 flat component list, exactly one component with id \"root\", children by id, ids lowercase with underscores. " +
        "ui = {sort: date|salary, filters: {...}, style: {scheme: light|dark|auto, accent, density}}. Start from the surface returned by getmatch_feed_dashboard and make the smallest change.\n\n" +
        catalogSummary(),
      inputSchema: z.object({
        dashboard_id: z.string().max(40).describe("The id returned by getmatch_feed_dashboard."),
        command: z.string().max(200).optional(),
        surface: z.record(z.string(), z.unknown()).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["model", "app"] } },
    },
    async ({ dashboard_id, command, surface }) => {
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
              return { content: [{ type: "text" as const, text: r.message }] };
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
    },
  );

  return server;
}

export function mcpNodeHandler(deps: McpDeps) {
  return toNodeHandler(
    createMcpHandler(() => buildMcpServer(deps), {
      onerror: (err) => console.error(JSON.stringify({ level: "warn", msg: "mcp request failed", error: err.message })),
    }),
  );
}
