// jf.mctl.ai (gm.mctl.ai stays as an alias): one process serves the site, its SSE stream, the edit API,
// Google sign-in and the public MCP endpoint.

import { EventEncoder } from "@ag-ui/encoder";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { DemoRun } from "./agui/demo.ts";
import { runEdit, type RunFailure } from "./agui/run.ts";
import { rank } from "./match/rank.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { runtimeState, PgState } from "./state/postgres.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { catalogDocument, createSurfaceMessage, feedMessages, transitionMessages, type Surface } from "./a2ui/catalog.ts";
import { restoreShared, SharedLayoutFile } from "./a2ui/shared-file.ts";
import { ShareStore, type ShareRecord } from "./a2ui/share-store.ts";
import { SurfaceError, SurfaceStore } from "./a2ui/surfaces.ts";
import { authorizeUrl, exchangeCode, GoogleAuthError, isAdminEmail } from "./auth/google.ts";
import { safeNext, Sessions, Signer, type Session } from "./auth/session.ts";
import { loadConfig, type Config } from "./config.ts";
import { isCommand, runCommand } from "./edit/commands.ts";
import { ClaudeEditor, EditError, type SurfaceEditor } from "./edit/llm.ts";
import { NebiusEditor } from "./edit/nebius.ts";
import { feedData } from "./feed/data.ts";
import { FeedStore, FixtureSource } from "./feed/store.ts";
import { ListingChecker } from "./feed/listing.ts";
import { FeedReadError, TgMcpClient, type TgFeedSource } from "./feed/tgclient.ts";
import { WorkerTokenKeeper } from "./feed/worker-token.ts";
import { EventsHub } from "./events/hub.ts";
import { RateLimiter } from "./limits.ts";
import { mcpNodeHandler } from "./mcp/server.ts";
import { acceptsMarkdown, alternateLink, DESCRIBEDBY_LINK, HTML_TYPE, homeMarkdown, homeText, llmsTxt, MARKDOWN_PAGES, MARKDOWN_TYPE } from "./markdown.ts";

const here = dirname(fileURLToPath(import.meta.url));
const WEB = join(here, "..", "web");
const VERSION = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version as string;
const FEED_PEER = "@g_jobbot";
const MAX_PROMPT = 500;
const MAX_SSE = 500;

const STATIC: Record<string, string> = {
  "/static/ecosystem.css": "text/css; charset=utf-8",
  "/static/syne-OFL.txt": "text/plain; charset=utf-8",
  "/static/space-grotesk-OFL.txt": "text/plain; charset=utf-8",
  "/static/style.css": "text/css; charset=utf-8",
  "/static/renderer.js": "text/javascript; charset=utf-8",
  "/static/app.js": "text/javascript; charset=utf-8",
  "/static/host-shim.js": "text/javascript; charset=utf-8",
  "/static/theme.js": "text/javascript; charset=utf-8",
  "/static/walkthrough.js": "text/javascript; charset=utf-8",
  "/static/runlog.js": "text/javascript; charset=utf-8",
};

const SITE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; " +
  "frame-src 'self'; form-action 'self' https://accounts.google.com; base-uri 'none'; frame-ancestors 'none'";
// The MCP App document: everything inline, nothing external, always sandboxed.
const APP_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; " +
  "frame-ancestors 'self'; sandbox allow-scripts";

// The link-preview image LinkedIn, Telegram and others fetch from og:image.
const OG_IMAGE_PATH = "/static/og.png";

function readWeb(name: string): string {
  return readFileSync(join(WEB, name), "utf8");
}

/** The MCP App view: one self-contained HTML document (empty CSP lists in MCP hosts). */
export function buildAppHtml(): string {
  const inline = (s: string) => s.replace(/<\/(script|style)/gi, "<\\/$1");
  return readWeb("mcp-app.html")
    .replace("/*INLINE:style.css*/", () => inline(readWeb("style.css")))
    .replace("/*INLINE:renderer.js*/", () => inline(readWeb("renderer.js")))
    .replace("/*INLINE:mcp-app.js*/", () => inline(readWeb("mcp-app.js")));
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": type,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    ...extra,
  });
  res.end(body);
}

const json = (res: ServerResponse, status: number, v: unknown) => send(res, status, JSON.stringify(v), "application/json; charset=utf-8");

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// X-Forwarded-For's leftmost entry is whatever the client sent, so it is never
// used. With TRUST_CF_CONNECTING_IP (the host is only reachable through
// Cloudflare, which overwrites that header) the visitor's address is taken
// from CF-Connecting-IP; otherwise the socket peer, which behind an ingress is
// the proxy: coarser buckets, never spoofable ones.
/** A single tools/call of the read tool with since_version: the view's poll. */
export function isViewPoll(msg: unknown): boolean {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  const m = msg as { method?: unknown; params?: { name?: unknown; arguments?: { since_version?: unknown } } };
  return m.method === "tools/call" && m.params?.name === "jobfeed_feed_dashboard" && typeof m.params.arguments?.since_version === "string";
}

export function clientIp(req: IncomingMessage, trustCf: boolean): string {
  if (trustCf) {
    const cf = req.headers["cf-connecting-ip"];
    const v = (Array.isArray(cf) ? cf[0] : cf)?.trim();
    if (v) return v;
  }
  return req.socket.remoteAddress || "unknown";
}

export interface AppDeps {
  config: Config;
  feed: FeedStore;
  surfaces: SurfaceStore;
  editor: SurfaceEditor | null;
  /** Where /share persists the published layout; null = memory only. */
  sharedFile?: SharedLayoutFile | null;
  /** When the layout everyone sees was published (restored from disk at start). */
  sharedPublishedAt?: string | null;
  /** Shareable read-only links (/s/<id>); defaults to an in-memory store. */
  shares?: ShareStore;
  /** A saved layout was found at start but could not be read or validated. */
  sharedUnreadable?: boolean;
  /** The tg.mctl.ai worker token and its renewal state, for /healthz. */
  token?: WorkerTokenKeeper | null;
  /** MCP Events hub; null turns events off. Defaults to an in-memory hub. */
  events?: EventsHub | null;
  /** The recorded real model run the hero shows; null = none. */
  demo?: DemoRun | null;
}

/** Expiry only: the reason of a failed renewal goes to the log, not to a public endpoint. */
function tokenHealth(keeper: WorkerTokenKeeper | null | undefined) {
  if (!keeper) return null;
  const t = keeper.status();
  return { expiresAt: t.expiresAt, chainEndsAt: t.chainEndsAt, lastRenewedAt: t.lastRenewedAt, stateUnreadable: t.stateUnreadable, renewalFailing: t.lastError !== null };
}

const SHARE_PATH = /^\/s\/([^/]+)$/;
const SHARE_API = /^\/api\/shares\/([^/]+)$/;
const SHARE_COPY_API = /^\/api\/shares\/([^/]+)\/copy$/;

export function createApp(deps: AppDeps) {
  const { config, feed, surfaces, editor } = deps;
  const sharedFile = deps.sharedFile ?? null;
  const shares = deps.shares ?? new ShareStore(null);
  let sharedPublishedAt: string | null = deps.sharedPublishedAt ?? null;
  let sharedUnreadable = deps.sharedUnreadable ?? false;
  // The one place that decides which Origin may call the state-changing
  // endpoints: the primary origin or one of its alias hosts. The set is built
  // once at startup and canonicalised with the URL parser (same scheme and port
  // as PUBLIC_URL), so nothing about the request's Host is parsed per request.
  // Both hosts serve the same trusted code, so a page on an alias calling the
  // primary is the app calling itself, not a cross-site request. Every guard
  // goes through this.
  const publicUrlParsed = new URL(config.publicUrl);
  const allowedOrigins = new Set([
    publicUrlParsed.origin,
    ...config.aliasHosts.map((h) => new URL(`${publicUrlParsed.protocol}//${h}${publicUrlParsed.port ? `:${publicUrlParsed.port}` : ""}`).origin),
  ]);
  // Host name of the request without a port ("" when missing). The redirect and
  // sign-in paths match on it exactly as before: any port, no strict parsing.
  const requestHostname = (req: IncomingMessage): string => (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const originOk = (req: IncomingMessage): boolean => {
    const o = req.headers.origin;
    return typeof o === "string" && allowedOrigins.has(o);
  };
  const secure = config.publicUrl.startsWith("https://");
  const sessions = config.sessionSecret ? new Sessions(new Signer(config.sessionSecret), secure) : null;
  const loginEnabled = !!sessions && (!!config.google || config.devLogin);
  const llmPerUser = new RateLimiter(20, 60 * 60 * 1000);
  const llmGlobal = new RateLimiter(200, 24 * 60 * 60 * 1000);
  const cmdPerUser = new RateLimiter(240, 60 * 60 * 1000);
  // Two MCP budgets. A view's since_version poll (every 10 s per open view,
  // ~360/h) is cheap and changes nothing, so it gets its own large bucket;
  // everything else shares a stricter one. Without a trusted client IP the key
  // is the ingress peer, i.e. effectively global, hence the generous sizes;
  // edits are further limited per dashboard and globally in the MCP server.
  const mcpPollPerIp = new RateLimiter(20_000, 60 * 60 * 1000);
  const mcpPerIp = new RateLimiter(3_000, 60 * 60 * 1000);
  const matchPerIp = new RateLimiter(120, 60 * 60 * 1000);
  const appHtml = buildAppHtml();
  // Preview crawlers require absolute URLs in og:image.
  const indexHtml = readWeb("index.html").replaceAll("%PUBLIC_URL%", () => config.publicUrl);
  // The Markdown copy reads the same template; a template it cannot read stops the start.
  const home = homeText(indexHtml);
  const llms = llmsTxt();
  const fonts = new Map(["syne", "space-grotesk"].map((name) => {
    const file = `${name}-latin-wght-normal.woff2`;
    return [`/static/${file}`, readFileSync(join(WEB, file))];
  }));
  const ogImage = readFileSync(join(WEB, "og.png"));
  const events = deps.events === undefined ? new EventsHub({ stateDir: null, publicUrl: config.publicUrl }) : deps.events;
  const mcp = mcpNodeHandler({ feed, surfaces, appHtml: () => appHtml, publicUrl: config.publicUrl, version: VERSION, events });
  let sseCount = 0;

  const isAdmin = (s: Session | null) =>
    !!s && (!!sessions?.isAdminFor(s, config.adminEmail) || (!!config.adminSub && s.sub === config.adminSub));
  const keyFor = (s: Session | null) => (s ? `u:${s.sub}` : "shared");
  const me = (s: Session | null) => ({
    user: s ? { name: s.name, admin: isAdmin(s) } : null,
    // Only the admin learns the publishing state; visitors just see the layout.
    shared: isAdmin(s) ? { publishedAt: sharedPublishedAt, persistent: !!sharedFile, unreadable: sharedUnreadable } : undefined,
    features: { login: loginEnabled, google: !!config.google, devLogin: config.devLogin, llm: !!editor, shares: { persistent: shares.persistent } },
    feed: { source: FEED_PEER },
  });

  async function stream(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const session = sessions?.get(req) ?? null;
    if (sseCount >= MAX_SSE) return json(res, 503, { error: "too many open streams" });
    // ?share=<id>: the read-only view of a shared layout, over the live feed.
    let share: ShareRecord | null = null;
    const shareId = url.searchParams.get("share");
    if (shareId !== null) {
      // The read can await the disk. A client that leaves meanwhile fires
      // "close" before the handlers below exist, so watch for it now and take
      // no slot, timer or listener for a stream nobody is reading.
      let gone = false;
      const onGone = () => {
        gone = true;
      };
      req.once("close", onGone);
      const r = await readShare(shareId);
      req.off("close", onGone);
      if (gone || req.destroyed || res.destroyed) return;
      if (r.kind !== "ok") return json(res, r.status, r.body);
      share = r.share;
      if (sseCount >= MAX_SSE) return json(res, 503, { error: "too many open streams" });
    }
    sseCount++;
    // Release the slot on close, attached before anything else can throw.
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        sseCount--;
      }
    };
    req.on("close", release);
    const key = keyFor(session);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    const emit = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let current: Surface = share ? share.surface : surfaces.get(key);
    emit("hello", share ? { ...me(session), share: shareMeta(share, session) } : me(session));
    emit("a2ui", [createSurfaceMessage(current, feedData(feed.get()))]);
    // A shared layout is a snapshot: it never follows anyone's edits, only the
    // feed. Deleting it tells open views and closes their stream.
    const offSurface = share
      ? shares.onRemoved(share.id, () => {
          emit("share-removed", { id: share!.id });
          res.end();
        })
      : surfaces.subscribe(key, (next) => {
          emit("a2ui", transitionMessages(current, next, feedData(feed.get())));
          current = next;
        });
    const offFeed = feed.onChange((snap) => emit("a2ui", feedMessages(current.surfaceId, feedData(snap))));
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      release();
      clearInterval(ping);
      offSurface();
      offFeed();
    });
  }

  // ---- shareable layouts --------------------------------------------------------
  const shareUrl = (id: string) => `${config.publicUrl}/s/${id}`;
  const shareMeta = (s: ShareRecord, session: Session | null) => ({
    id: s.id,
    url: shareUrl(s.id),
    createdAt: s.createdAt,
    mine: !!session && session.sub === s.authorSub,
    persistent: shares.persistent,
  });
  const SHARE_ERROR = "shared layouts could not be read right now; this does not mean the link was removed";

  /** One read, three answers: the share, absent (404) or unknown (503). Never "absent" on a failed read. */
  async function readShare(id: string): Promise<{ kind: "ok"; share: ShareRecord } | { kind: "absent" | "error"; status: number; body: object }> {
    const r = await shares.get(id);
    if (r.kind === "ok") return r;
    if (r.kind === "absent") return { kind: "absent", status: 404, body: { error: "this shared layout does not exist or was removed", state: "absent" } };
    console.error(JSON.stringify({ level: "error", msg: "shared layout read failed", error: r.message }));
    return { kind: "error", status: 503, body: { error: SHARE_ERROR, state: "error" } };
  }

  /** Snapshots the session's own layout into a new link. */
  async function createShare(session: Session): Promise<{ status: number; body: object }> {
    const r = await shares.create(session.sub, surfaces.get(keyFor(session)));
    switch (r.kind) {
      case "ok":
        console.log(JSON.stringify({ level: "info", msg: "shared layout created", id: r.share.id }));
        return {
          status: 201,
          body: {
            ok: true,
            ...shareMeta(r.share, session),
            message: `read-only link: ${shareUrl(r.share.id)}` + (shares.persistent ? "" : " (kept in memory only: a restart removes it)"),
          },
        };
      case "invalid":
        return { status: 422, body: { error: "invalid layout, nothing shared", problems: r.problems.slice(0, 10) } };
      case "too-large":
        return { status: 413, body: { error: `the layout is too large to share (${r.bytes} bytes, the limit is 64 KB)` } };
      case "user-limit":
        return { status: 429, body: { error: "20 shared links per day: try again tomorrow (deleting a link does not give one back)" } };
      case "full":
        return { status: 507, body: { error: "the demo holds as many shared links as it can; no new ones for now" } };
      case "error":
        console.error(JSON.stringify({ level: "error", msg: "shared layout not created", error: r.message }));
        return { status: 503, body: { error: "the link could not be saved; nothing was shared" } };
    }
  }

  async function sharesApi(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const session = sessions?.get(req) ?? null;
    const copy = SHARE_COPY_API.exec(path);
    const one = SHARE_API.exec(path);
    // Read: anyone (the unguessable link is the capability).
    if ((req.method === "GET" || req.method === "HEAD") && one) {
      const r = await readShare(one[1]!);
      return r.kind === "ok" ? json(res, 200, shareMeta(r.share, session)) : json(res, r.status, r.body);
    }
    if ((req.method === "GET" || req.method === "HEAD") && path === "/api/shares") {
      if (!session) return json(res, 401, { error: "sign in to see your links" });
      try {
        return json(res, 200, { shares: shares.listBy(session.sub).map((x) => ({ ...x, url: shareUrl(x.id) })), persistent: shares.persistent });
      } catch (err) {
        console.error(JSON.stringify({ level: "error", msg: "shared layouts not listed", error: (err as Error).message }));
        return json(res, 503, { error: SHARE_ERROR, state: "error" });
      }
    }
    // Writes: the same CSRF rules as /api/edit (exact Origin; a JSON body on POST).
    if (req.method !== "POST" && req.method !== "DELETE") return json(res, 405, { error: "method not allowed" });
    if (!originOk(req)) return json(res, 403, { error: "bad origin" });
    if (req.method === "POST" && !String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "json only" });
    if (!session) return json(res, 401, { error: "sign in to share or copy a layout" });
    if (req.method === "POST" && path === "/api/shares") {
      const r = await createShare(session);
      return json(res, r.status, r.body);
    }
    if (req.method === "POST" && copy) {
      if (!cmdPerUser.take(session.sub)) return json(res, 429, { error: "too many commands, slow down" });
      const r = await readShare(copy[1]!);
      if (r.kind !== "ok") return json(res, r.status, r.body);
      try {
        surfaces.set(keyFor(session), r.share.surface);
      } catch (err) {
        if (err instanceof SurfaceError) return json(res, 422, { error: "invalid layout, nothing changed", problems: err.problems.slice(0, 10) });
        throw err;
      }
      return json(res, 200, { ok: true, message: "copied into your dashboard; /undo brings your previous layout back" });
    }
    if (req.method === "DELETE" && one) {
      const r = await shares.delete(one[1]!, session.sub);
      switch (r.kind) {
        case "ok":
          console.log(JSON.stringify({ level: "info", msg: "shared layout deleted", id: one[1] }));
          return json(res, 200, { ok: true, message: "the link was removed" });
        case "absent":
          return json(res, 404, { error: "this shared layout does not exist or was removed", state: "absent" });
        case "forbidden":
          return json(res, 403, { error: "only the author can remove this link" });
        case "error":
          console.error(JSON.stringify({ level: "error", msg: "shared layout not deleted", error: r.message }));
          return json(res, 503, { error: "the link could not be removed right now; it still works", state: "error" });
      }
    }
    return json(res, 404, { error: "not found" });
  }

  async function edit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!originOk(req)) return json(res, 403, { error: "bad origin" });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "json only" });
    const session = sessions?.get(req) ?? null;
    if (!session) return json(res, 401, { error: "sign in to edit" });
    let input: string;
    let target: string | undefined;
    let mirror = false;
    try {
      const body = JSON.parse(await readBody(req, 4096)) as { input?: unknown; dashboard_id?: unknown; mirror?: unknown };
      if (body.dashboard_id !== undefined && typeof body.dashboard_id !== "string") throw new Error("bad dashboard_id");
      target = body.dashboard_id as string | undefined;
      mirror = body.mirror === true;
      if (!mirror && typeof body.input !== "string") throw new Error("input missing");
      input = typeof body.input === "string" ? body.input.trim() : "";
    } catch {
      return json(res, 400, { error: "send {input: string, dashboard_id?: string}" });
    }
    // The page's "MCP App" mode edits the dashboard the embedded view shows. Only
    // minted MCP ids are accepted; anyone holding one can already edit it through
    // jobfeed_edit_dashboard, so this grants nothing new.
    if (target !== undefined && (!surfaces.isMcpKey(target) || surfaces.wasEvicted(target))) {
      return json(res, 404, { error: "unknown or expired dashboard" });
    }
    if (mirror) {
      // Copy the signed-in user's layout onto the embedded view's dashboard, so
      // switching modes shows the same layout rendered the other way.
      if (target === undefined) return json(res, 400, { error: "mirror needs dashboard_id" });
      if (!cmdPerUser.take(session.sub)) return json(res, 429, { error: "too many commands, slow down" });
      surfaces.set(target, surfaces.get(keyFor(session)));
      return json(res, 200, { ok: true, message: "mirrored" });
    }
    if (!input || input.length > MAX_PROMPT) return json(res, 400, { error: `1..${MAX_PROMPT} characters` });
    const key = target ?? keyFor(session);
    try {
      if (isCommand(input)) {
        if (!cmdPerUser.take(session.sub)) return json(res, 429, { error: "too many commands, slow down" });
        const r = runCommand(input, surfaces.get(key), { isAdmin: isAdmin(session) });
        switch (r.kind) {
          case "help":
            return json(res, 200, { ok: true, message: r.message });
          case "error":
            return json(res, 400, { error: r.message });
          case "undo":
            return surfaces.undo(key) ? json(res, 200, { ok: true, message: "undone" }) : json(res, 400, { error: "nothing to undo" });
          case "sharelink": {
            if (target !== undefined) return json(res, 400, { error: "/sharelink shares your own layout, not an embedded view" });
            const r = await createShare(session);
            return json(res, r.status === 201 ? 200 : r.status, r.body);
          }
          case "reset":
            surfaces.reset(key);
            return json(res, 200, { ok: true, message: "reset to the default layout" });
          case "share":
            if (target !== undefined) return json(res, 400, { error: "/share works on your own layout, not an embedded view" });
            {
              const surface = surfaces.set("shared", surfaces.get(key));
              const publishedAt = new Date().toISOString();
              sharedPublishedAt = publishedAt;
              if (!sharedFile) return json(res, 200, { ok: true, message: "published: everyone now sees your layout (kept in memory only, a restart resets it)" });
              try {
                await sharedFile.save({ surface, publishedAt });
              } catch (err) {
                console.error(JSON.stringify({ level: "error", msg: "shared layout not saved", error: (err as Error).message }));
                return json(res, 200, { ok: true, message: "published, but NOT saved to disk: the next restart or deploy resets it. Try /share again." });
              }
              sharedUnreadable = false;
              console.log(JSON.stringify({ level: "info", msg: "shared layout published", publishedAt }));
              return json(res, 200, { ok: true, message: "published: everyone now sees your layout, and it survives restarts and deploys" });
            }
          case "unshare":
            if (target !== undefined) return json(res, 400, { error: "/unshare works on the site, not an embedded view" });
            surfaces.reset("shared");
            sharedPublishedAt = null;
            if (sharedFile) {
              try {
                await sharedFile.clear();
              } catch (err) {
                console.error(JSON.stringify({ level: "error", msg: "shared layout not cleared", error: (err as Error).message }));
                return json(res, 200, { ok: true, message: "everyone sees the default layout again, but the saved copy could not be removed: a restart would bring it back. Try /unshare again." });
              }
              sharedUnreadable = false;
            }
            console.log(JSON.stringify({ level: "info", msg: "shared layout reset to the default" }));
            return json(res, 200, { ok: true, message: "everyone sees the default layout again" });
          case "surface":
            surfaces.set(key, r.surface);
            return json(res, 200, { ok: true, message: r.message });
        }
      }
      if (!editor) return json(res, 503, { error: "free-text edits are off on this deployment; use /help" });
      const refused = takePromptBudget(session.sub);
      if (refused) return json(res, 429, { error: refused });
      const result = await editor.edit(surfaces.get(key), input);
      surfaces.set(key, result.surface);
      return json(res, 200, { ok: true, message: result.reply });
    } catch (err) {
      if (err instanceof SurfaceError) return json(res, 422, { error: "invalid layout, nothing changed", problems: err.problems.slice(0, 10) });
      if (err instanceof EditError) return json(res, 422, { error: err.message });
      console.error(JSON.stringify({ level: "error", msg: "edit failed", error: (err as Error).message }));
      return json(res, 502, { error: "the edit failed; nothing changed" });
    }
  }

  /** One model edit, from the budget /api/edit and /agui share. Returns why not, or null. */
  function takePromptBudget(sub: string): string | null {
    if (!llmPerUser.take(sub)) return "20 prompt edits per hour; slash commands still work";
    if (!llmGlobal.take("all")) return "the demo's daily prompt budget is used up; slash commands still work";
    return null;
  }

  // A free-text edit of the signed-in user's own layout as an AG-UI run. The
  // same gates as /api/edit; a refusal is an HTTP status with no event stream.
  async function agui(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!originOk(req)) return json(res, 403, { error: "bad origin" });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "json only" });
    const session = sessions?.get(req) ?? null;
    if (!session) return json(res, 401, { error: "sign in to edit" });
    const bad = () => json(res, 400, { error: "send an AG-UI RunAgentInput whose last message is the user's text" });
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, 32 * 1024));
    } catch {
      return bad();
    }
    const run = RunAgentInputSchema.safeParse(body);
    if (!run.success) return bad();
    const last = run.data.messages.at(-1);
    if (last?.role !== "user" || typeof last.content !== "string") return bad();
    const prompt = last.content.trim();
    if (!prompt || prompt.length > MAX_PROMPT) return json(res, 400, { error: `1..${MAX_PROMPT} characters` });
    if (isCommand(prompt)) return json(res, 400, { error: "slash commands go to /api/edit" });
    if (!editor) return json(res, 503, { error: "free-text edits are off on this deployment; use /help" });
    const refused = takePromptBudget(session.sub);
    if (refused) return json(res, 429, { error: refused });
    const key = keyFor(session);
    const encoder = new EventEncoder();
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    // A slow model must not look like an idle connection to the proxy.
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    try {
      await runEdit(
        { threadId: run.data.threadId, runId: run.data.runId },
        // A client that left still gets its edit applied, as with /api/edit.
        (event) => {
          if (!res.destroyed) res.write(encoder.encode(event));
        },
        async (onStep) => {
          const result = await editor.edit(surfaces.get(key), prompt, onStep);
          // The stored copy is normalised; the activity must show that one.
          const stored = surfaces.set(key, result.surface);
          return { reply: result.reply, operations: [createSurfaceMessage(stored, feedData(feed.get()))] };
        },
        editFailure,
      );
    } finally {
      clearInterval(ping);
      res.end();
    }
  }

  function editFailure(err: unknown): RunFailure {
    if (err instanceof SurfaceError) return { code: "invalid_layout", message: ["invalid layout, nothing changed", ...err.problems.slice(0, 10)].join("\n") };
    if (err instanceof EditError) return { code: "edit_failed", message: err.message };
    console.error(JSON.stringify({ level: "error", msg: "edit failed", error: (err as Error).message }));
    return { code: "edit_failed", message: "the edit failed; nothing changed" };
  }

  async function auth(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!sessions) return json(res, 404, { error: "sign-in is off" });
    const redirect = (to: string) => send(res, 302, "", "text/plain", { location: to });
    // Sign-in must start on the primary host: the login cookie is per host and Google
    // always returns to PUBLIC_URL, so starting on an alias would fail at the callback.
    const host = requestHostname(req);
    if (config.aliasHosts.includes(host) && (url.pathname === "/auth/login" || url.pathname === "/auth/dev-login")) {
      return redirect(config.publicUrl + url.pathname + url.search);
    }
    switch (url.pathname) {
      case "/auth/login": {
        if (!config.google) return json(res, 404, { error: "Google sign-in is off" });
        // ?admin=1 is the owner's sign-in: it also asks for the email, to match ADMIN_GOOGLE_EMAIL.
        const admin = url.searchParams.get("admin") === "1" && !!config.adminEmail;
        const { state, challenge } = sessions.beginLogin(res, admin, safeNext(url.searchParams.get("next")));
        return redirect(authorizeUrl({ ...config.google, redirectUri: `${config.publicUrl}/auth/callback` }, state, challenge, admin));
      }
      case "/auth/callback": {
        if (!config.google) return json(res, 404, { error: "Google sign-in is off" });
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state") ?? "";
        const login = sessions.finishLogin(req, res, state);
        if (!code || !login) return redirect("/?login=failed");
        try {
          const who = await exchangeCode({ ...config.google, redirectUri: `${config.publicUrl}/auth/callback` }, code, login.verifier);
          const admin = login.admin && isAdminEmail(who.email, config.adminEmail);
          sessions.start(res, who.sub, who.name, admin ? who.email : null);
          return redirect(login.next ?? "/");
        } catch (err) {
          if (!(err instanceof GoogleAuthError)) console.error(JSON.stringify({ level: "error", msg: "login failed", error: (err as Error).message }));
          return redirect("/?login=failed");
        }
      }
      case "/auth/dev-login":
        if (!config.devLogin) return json(res, 404, { error: "not found" });
        sessions.start(res, "dev", "Developer");
        return redirect(safeNext(url.searchParams.get("next")) ?? "/");
      case "/auth/logout":
        if (req.method !== "POST" || !originOk(req)) return json(res, 403, { error: "bad request" });
        sessions.end(res);
        return json(res, 200, { ok: true });
      default:
        return json(res, 404, { error: "not found" });
    }
  }

  // Anyone may try the matcher; the profile is ranked in memory and dropped.
  // Never log the body: it is a resume.
  async function match(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!originOk(req)) return json(res, 403, { error: "bad origin" });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "json only" });
    if (!matchPerIp.take(clientIp(req, config.trustCfConnectingIp))) return json(res, 429, { error: "too many requests, slow down" });
    let profile: string;
    try {
      const body = JSON.parse(await readBody(req, 40 * 1024)) as { profile?: unknown };
      if (typeof body.profile !== "string") throw new Error("profile missing");
      profile = body.profile.trim();
    } catch {
      return json(res, 400, { error: "send {profile: string}" });
    }
    if (profile.length < 2 || profile.length > 8000) return json(res, 400, { error: "2..8000 characters" });
    const snap = feed.get();
    if (!snap.vacancies.length && snap.status !== "ok") return json(res, 503, { error: "the feed is not available yet; nothing to rank against" });
    return json(res, 200, { ...rank(snap.vacancies, profile, 10), feed: { status: snap.status, fetchedAt: snap.fetchedAt } });
  }

  const rpcMethod = new WeakMap<IncomingMessage, string | null>();
  const viewPolls = new WeakSet<IncomingMessage>();
  /**
   * How MCP clients connect: every /mcp call and every OAuth discovery probe, with
   * method, path, status, the JSON-RPC method and the client's User-Agent. Never a
   * body, a token or the query string; only whether an Authorization header came.
   */
  function logConnect(req: IncomingMessage, res: ServerResponse, path: string): void {
    const t0 = Date.now();
    // "close" fires for finished and aborted responses alike; a client that gives up
    // mid-handshake is exactly what this log is for.
    res.once("close", () => {
      const aborted = !res.writableFinished;
      if (viewPolls.has(req) && res.statusCode < 400 && !aborted) return; // the view's own polling would drown the rest
      console.log(
        JSON.stringify({
          level: "info",
          msg: "connect",
          method: req.method,
          path: path.slice(0, 120),
          status: res.statusCode,
          rpc: rpcMethod.get(req) ?? null,
          auth: Boolean(req.headers.authorization),
          ua: String(req.headers["user-agent"] ?? "").slice(0, 120),
          ms: Date.now() - t0,
          ...(aborted ? { aborted: true } : {}),
        }),
      );
    });
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = clientIp(req, config.trustCfConnectingIp);
    let parsed: unknown;
    if (req.method === "POST") {
      try {
        parsed = JSON.parse(await readBody(req, 512 * 1024));
      } catch {
        if (!mcpPerIp.take(ip)) return json(res, 429, { error: "rate limited" });
        return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
    }
    const m = (parsed as { method?: unknown } | undefined)?.method;
    rpcMethod.set(req, Array.isArray(parsed) ? "batch" : typeof m === "string" ? m.slice(0, 60) : null);
    const poll = isViewPoll(parsed);
    if (poll) viewPolls.add(req);
    const limiter = poll ? mcpPollPerIp : mcpPerIp;
    if (!limiter.take(ip)) return json(res, 429, { error: "rate limited" });
    await mcp(req, res, parsed);
  }

  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (isConnectPath(path)) logConnect(req, res, path);
    const host = requestHostname(req);
    // A fallback host serves everything but must not compete with the primary in search.
    if (config.aliasHosts.includes(host) && path !== "/healthz") res.setHeader("x-robots-tag", "noindex");
    if (config.redirectHosts.includes(host) && path !== "/healthz") {
      // The site moved; 308 keeps the method, so MCP clients that follow redirects keep working.
      res.writeHead(308, { location: config.publicUrl + path + url.search, "cache-control": "no-store" });
      return void res.end();
    }
    try {
      if (path === "/mcp") return await handleMcp(req, res);
      if (path.startsWith("/auth/")) return await auth(req, res, url);
      if (req.method === "POST" && path === "/api/edit") return await edit(req, res);
      if (req.method === "POST" && path === "/agui") return await agui(req, res);
      if (req.method === "POST" && path === "/api/match") return await match(req, res);
      if (path === "/api/shares" || path.startsWith("/api/shares/")) return await sharesApi(req, res, path);
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method not allowed" });
      // For AI agents: /llms.txt, and the home page as Markdown at /index.md or
      // at the page URL with Accept: text/markdown (src/markdown.ts). Any other
      // .md path is the normal 404 below.
      if (path === "/llms.txt") return send(res, 200, llms, "text/plain; charset=utf-8");
      const markdown = (vary: boolean) =>
        send(res, 200, homeMarkdown(home, feed.get()), MARKDOWN_TYPE, { "x-robots-tag": "noindex", link: DESCRIBEDBY_LINK, ...(vary ? { vary: "Accept" } : {}) });
      if (path === "/index.md") return markdown(false);
      const copy = Object.hasOwn(MARKDOWN_PAGES, path) ? MARKDOWN_PAGES[path] : undefined;
      if (copy) {
        if (acceptsMarkdown(req.headers.accept)) return markdown(true);
        return send(res, 200, indexHtml, HTML_TYPE, { "content-security-policy": SITE_CSP, vary: "Accept", link: alternateLink(copy) });
      }
      // A shared layout: the normal page, read-only. The status matches what the
      // page will say: 404 removed or unknown, 503 when the store could not be
      // read (never a 404 for that).
      const sharePage = SHARE_PATH.exec(path);
      if (sharePage) {
        const r = await readShare(sharePage[1]!);
        return send(res, r.kind === "ok" ? 200 : r.status, indexHtml, "text/html; charset=utf-8", { "content-security-policy": SITE_CSP });
      }
      // Readiness does not depend on the feed: an unreadable feed is shown as
      // unavailable on the page, which is the honest answer, not a reason to
      // take the pod out of the Service.
      if (path === "/readyz") return json(res, 200, { ok: true });
      if (path === "/healthz") {
        const s = feed.get();
        return json(res, 200, { ok: true, version: VERSION, streams: sseCount, feed: { status: s.status, fetchedAt: s.fetchedAt, lastAttemptAt: s.lastAttemptAt }, token: tokenHealth(deps.token), shares: { stateUnreadable: shares.loadFailed }, events: events?.status() ?? null });
      }
      if (path === "/api/stream") return await stream(req, res, url);
      if (path === "/api/demo-run") {
        const record = deps.demo?.record() ?? null;
        return json(res, 200, record ? { status: "ok", record } : { status: "unavailable" });
      }
      if (path === "/api/me") return json(res, 200, me(sessions?.get(req) ?? null));
      if (path === "/mcp-app.html") return send(res, 200, appHtml, "text/html; charset=utf-8", { "content-security-policy": APP_CSP });
      if (path === "/a2ui/v1/catalog.json") {
        return send(res, 200, JSON.stringify(catalogDocument(), null, 2), "application/json; charset=utf-8", { "access-control-allow-origin": "*" });
      }
      const font = fonts.get(path);
      if (font) return send(res, 200, font, "font/woff2");
      if (path === OG_IMAGE_PATH) return send(res, 200, ogImage, "image/png", { "cache-control": "public, max-age=86400" });
      const type = STATIC[path];
      if (type) return send(res, 200, readWeb(path.slice("/static/".length)), type);
      return json(res, 404, { error: "not found" });
    } catch (err) {
      console.error(JSON.stringify({ level: "error", msg: "request failed", path, error: (err as Error).message }));
      if (!res.headersSent) json(res, 500, { error: "internal error" });
      else res.end();
    }
  };
}

function feedSource(config: Config, keeper: WorkerTokenKeeper | null): TgFeedSource {
  if (keeper) return new TgMcpClient(config.feed.mcpUrl, () => keeper.token());
  if (config.feed.fixture) return new FixtureSource(config.feed.fixture);
  return {
    getMessages: async () => {
      throw new FeedReadError("TG_WORKER_TOKEN is not configured");
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = loadConfig();
  const state = await runtimeState(config.stateDir, process.env);
  const keeper = config.feed.token ? new WorkerTokenKeeper({ seed: config.feed.token, stateDir: state, mcpUrl: config.feed.mcpUrl }) : null;
  await keeper?.load();

  // A fixture feed is offline by design, so it does not ask getmatch.ru either.
  const listings = config.feed.fixture ? null : new ListingChecker();
  const feed = new FeedStore(feedSource(config, keeper), FEED_PEER, 5, listings);
  const events = new EventsHub({ stateDir: state, publicUrl: config.publicUrl });
  await events.load();
  const surfaces = new SurfaceStore();
  const sharedFile = state ? new SharedLayoutFile(state) : null;
  const restored = sharedFile ? await restoreShared(sharedFile, surfaces) : { publishedAt: null, unreadable: false };
  const sharedPublishedAt = restored.publishedAt;
  const shares = new ShareStore(state);
  const shareCount = await shares.load();
  if (state instanceof PgState && (restored.unreadable || shares.loadFailed || events.status().stateUnreadable)) {
    throw new Error("cannot restore PostgreSQL state");
  }
  keeper?.start();
  if (shareCount !== null) {
    console.log(JSON.stringify({ level: "info", msg: "shared links loaded", count: shareCount, persistent: shares.persistent, available: true }));
  }
  if (sharedPublishedAt) console.log(JSON.stringify({ level: "info", msg: "shared layout restored", publishedAt: sharedPublishedAt }));
  else if (sharedFile && !restored.unreadable) console.log(JSON.stringify({ level: "info", msg: "no shared layout saved, serving the default", backend: state instanceof PgState ? "postgres" : "file" }));
  // Nebius first when both are configured: the demo runs on it, Claude is the fallback option.
  const editor: SurfaceEditor | null = config.nebius
    ? new NebiusEditor(config.nebius)
    : config.anthropic
      ? new ClaudeEditor(config.anthropic.apiKey, config.anthropic.model)
      : null;
  const demo = editor ? new DemoRun({ editor, model: config.nebius?.model ?? config.anthropic?.model ?? "" }) : null;
  const server = createServer(createApp({ config, feed, surfaces, editor, sharedFile, sharedPublishedAt, sharedUnreadable: restored.unreadable, shares, token: keeper, events, demo }));
  server.requestTimeout = 120_000;
  feed.start(config.feed.pollSeconds * 1000);
  demo?.start();
  server.listen(config.port, () => {
    console.log(JSON.stringify({ level: "info", msg: "listening", port: config.port, version: VERSION, llm: !!editor, google: !!config.google }));
  });
  const stop = () => {
    feed.stop();
    demo?.stop();
    keeper?.stop();
    server.close(async () => {
      await events.flush();
      if (state instanceof PgState) await state.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

const CONNECT_PATHS = /^\/(mcp$|\.well-known\/|register$|authorize$|token$|oauth\/)/;

/** Paths an MCP client touches while connecting (and the OAuth probes it may make first). */
export function isConnectPath(path: string): boolean {
  return CONNECT_PATHS.test(path);
}
