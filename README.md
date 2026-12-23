# mctl-getmatch (IT job feed dashboard)

Concept demo: the `@g_jobbot` Telegram vacancy feed as a live, prompt-editable
dashboard at <https://jf.mctl.ai> (<https://gm.mctl.ai> keeps working as a fallback alias). Reads the public @g_jobbot feed (getmatch); not affiliated with, endorsed or sponsored by getmatch.

One A2UI v1.0 surface, rendered in two places:

- **The site.** Server-sent A2UI messages (`createSurface`, `updateComponents`,
  `updateDataModel`, `deleteSurface`) drive a small in-page renderer. Signed-in
  (Google) visitors change their own layout with slash commands or free text;
  free text goes to Claude with one tool, `apply_surface`, and never sees feed text.
- **An MCP App.** `https://jf.mctl.ai/mcp` (`https://gm.mctl.ai/mcp` still works; public, no auth: in a client's connector form pick
  "No authentication"; ChatGPT's default "OAuth or no authentication" does not connect.
  The server answers 404 on every OAuth discovery path and never 401) exposes
  `jobfeed_feed_dashboard` and `jobfeed_edit_dashboard`, both linked to
  `ui://mctl-jobfeed/dashboard-<hash>.html` (MCP Apps spec 2026-01-26; the hash of the view HTML, so hosts that cache by URI fetch a changed view; earlier URIs still resolve). In Claude or
  ChatGPT the host model is the editor. The site's "Inside an MCP client" tab is
  a minimal host shim that shows the same view without installing anything.
- **What is new, pulled or pushed.** `jobfeed_whats_new {since|days, profile?,
  min_score?}` lists roles posted since a moment, scored against a profile the
  server does not store. Clients on protocol 2026-07-28 can `subscriptions/listen`
  to `jobfeed://vacancies/new`: a `notifications/resources/updated` arrives when
  a new role id appears (never on an unreadable feed), and the client re-asks
  `jobfeed_whats_new` with its own profile. Chat hosts that do not keep a listen
  stream open only get the pull side.
- **MCP Events: a new role starts the AI's work.** One event, `vacancy.posted`,
  delivered by signed webhook (`events/list`, `events/subscribe`,
  `events/unsubscribe`). Advertised both as SEP-3415
  (`capabilities.extensions["io.modelcontextprotocol/events"]`) and as OpenAI's
  MCP Events (`capabilities.events`, ChatGPT Work chats and dots). Subscription
  arguments are filters (stack, location, format, relocation, minSalaryEUR,
  query), never a resume. Every callback must echo a signed challenge before any
  delivery; only public HTTPS hosts on port 443 are reached, with the resolved
  address checked on the connection itself and no redirects; Standard Webhooks
  signatures; retries keep the `eventId`; `410` ends a subscription. A role is
  announced once: the first readable feed after start is a baseline, and the
  seen set and subscriptions live in `STATE_DIR/event-subscriptions.json`.

The feed is read server to server from tg.mctl.ai with a read-only worker token
and one allowlisted peer. Only parsed vacancy fields leave `src/feed/parse.ts`, and of those only the facts
(title, company, salary, place, format, stack, English, dates) leave the server: the
posted prose ("Что делать", "О компании") is getmatch's content and is neither kept nor republished;
the text of every other post is dropped. A feed that could not be read is shown
as unavailable or stale, never as zero vacancies. A card links the role's page on
getmatch.ru when the post hides one behind its title (tg.mctl.ai `links`): only
`https://getmatch.ru/vacancies/<id>-<slug>`, never a query or fragment, which
can carry the reading account's tokens. Without one, the card has no link: a
bot chat has no public per-post links, so a link to the bot would not lead to
the role.

For a role with a page, the server reads that public page on getmatch.ru (only
the `is_active` flag in its data) to learn whether the role is still listed:
`robots.txt` there allows `/vacancies/` and disallows `/api/`, so the API is not
used. Up to 20 requests per refresh, newest roles first, one at a time; open
roles are re-read after 6 h, archived ones after 24 h, a failed read after
30 min (`src/feed/listing.ts`). Archived roles are left out of matching, "what's
new", event notifications and the market figures, and the list hides them behind
a "Show archived on getmatch.ru" toggle. Only `is_active: false` means
archived: a timeout, an error status or a page without the flag (a missing offer
or a changed layout) is a failed read, so a role never answered for stays
"unknown" and is shown, and a role answered for before keeps its last answer. A
fixture feed asks nothing.

## AG-UI

`POST /agui` runs one free-text edit of the signed-in user's layout as an
[AG-UI](https://docs.ag-ui.com) run over SSE: `RUN_STARTED`, steps `generate`,
`validate` and (once) `retry`, the new surface as an `ACTIVITY_SNAPSHOT` of type
`a2ui-surface`, the model's reply as a text message, then `RUN_FINISHED` or
`RUN_ERROR`. The body is a `RunAgentInput`; only its last user message is used.
The reply is sent whole: model output is not streamed yet.

It is the site's own endpoint, not a public agent: it needs the same session
cookie, `Origin` and prompt budget as `/api/edit`, so third-party AG-UI clients
cannot connect. An A2UI v1.0 renderer also needs this catalog implemented
(`/a2ui/v1/catalog.json`); the basic catalog is not enough.

## Run locally

```sh
npm ci
cp .env.example .env   # fixture feed + dev login
node --env-file=.env --watch src/server.ts
npm test
```

Catalog: `/a2ui/v1/catalog.json`. Health: `/healthz`.

## For AI agents

`/llms.txt` describes the site and the public MCP endpoint. The home page has a
Markdown copy at `/index.md`, and `/` (or `/index.html`) answers
`Accept: text/markdown` with that copy when RFC 9110 proactive negotiation (the
`negotiator` package) prefers `text/markdown; charset=utf-8` over `text/html`;
at equal q the client's order decides, and HTML wins only the ties the header
leaves open (`*/*`, `text/*`, a missing Accept). The HTML
then carries `Vary: Accept` and a `Link: </index.md>; rel="alternate"`. Copies
are `text/markdown; charset=utf-8`, `X-Robots-Tag: noindex`, with
`Link: </llms.txt>; rel="describedby"`; any other `.md` path is the normal 404.
There are no vacancy pages on this site (a role links to getmatch.ru), so there
are no per-vacancy copies.

The copy is built in `src/markdown.ts` from `web/index.html` and the same
vacancy list the dashboard binds to (`feedData`), never from hand-copied text.
It opens with a fixed front-matter block whose only key is `agent`. Keep that
block byte-identical on every page and free of dates, versions, counts or page
URLs: readers that hash pages strip exactly that shape
(`^---\nagent:\n(?:[ \t][^\n]*\n)+---\n`), and a block that changed would make
every page look changed. It changes only when an endpoint changes.

The server does not serve `robots.txt`; the one at jf.mctl.ai is Cloudflare's
managed file.

## Configuration

| Variable | Purpose |
|---|---|
| `PUBLIC_URL` | `https://jf.mctl.ai` in production (https required) |
| `REDIRECT_HOSTS` | comma-separated old host names answered with 308 to `PUBLIC_URL` (e.g. `getmatch.mctl.ai`) |
| `ALIAS_HOSTS` | comma-separated host names served exactly like `PUBLIC_URL` (e.g. `gm.mctl.ai`), not redirected. A POST passes the origin check when its `Origin` is `PUBLIC_URL`'s origin or an alias on the same scheme and port (the set is built once at startup; both hosts serve the same code); responses carry `X-Robots-Tag: noindex`; the page canonical stays `PUBLIC_URL`. Must not contain the `PUBLIC_URL` host or overlap `REDIRECT_HOSTS` (startup error). Google sign-in always completes on `PUBLIC_URL` (`redirectUri` is `<PUBLIC_URL>/auth/callback`), so a session cookie is per host: `/auth/login` and `/auth/dev-login` requested on an alias answer 302 to the same path on `PUBLIC_URL`, and sign-in always starts and ends on the primary. Entries must be bare host names. |
| `TG_WORKER_TOKEN` | tg.mctl.ai worker token, scope `telegram:messages:read`. The server renews it in the last third of its lifetime (`/api/mcp/worker-token/renew`, chain capped at a year from the mint) and keeps renewals in the selected backend (file mode uses `STATE_DIR/tg-worker-token`); a newer mint in this variable wins. `/healthz` shows `token.expiresAt`, `renewalFailing` and `stateUnreadable`. An unreadable saved renewal is preserved until repair and restart. |
| `TG_MCP_URL` | defaults to `https://tg.mctl.ai/mcp` |
| `TRUST_CF_CONNECTING_IP` | `true` only when the host is reachable through Cloudflare alone; per-IP limits then use `CF-Connecting-IP`, otherwise the socket peer. `X-Forwarded-For` is never trusted |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth client, redirect `<PUBLIC_URL>/auth/callback` |
| `SESSION_SECRET` | at least 32 characters; required when sign-in is on |
| `ADMIN_GOOGLE_SUB` | may run `/share` (publish a layout as the shared default) |
| `ADMIN_GOOGLE_EMAIL` | same, matched by verified Google email; the owner signs in at `/auth/login?admin=1`, which alone asks Google for the email (compared once, never stored; the session keeps only an HMAC of it, so changing the address revokes old admin sessions) |
| `STATE_BACKEND` | Defaults to `file`. See [PostgreSQL migration and rollback](docs/postgres.md) before selecting `postgres`. |
| `STATE_DIR` | File mode only. An existing directory (a volume) where the owner's published layout (`/share`) and the share links (`shares/<id>.json`) are saved, so they survive restarts and deploys; unset keeps them in memory |
| `NEBIUS_API_KEY`, `NEBIUS_MODEL`, `NEBIUS_BASE_URL` | optional free-text editing through Nebius Token Factory (default model `openai/gpt-oss-120b`); used when set |
| `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` | optional free-text editing through Claude (default `claude-sonnet-5-5`), used when no Nebius key is set |
| `POLL_INTERVAL_S` | feed poll interval, at least 30 (default 60) |
| `FEED_FIXTURE`, `DEV_LOGIN` | development only; ignored in production |

Personal layouts and undo are in memory and lost on restart.

## Share links

A signed-in visitor can snapshot their layout (`POST /api/shares`, or `/sharelink`)
and get `/s/<id>`: anyone opens it read-only over the live feed, and "Make it
mine" copies it into the viewer's own layout (`/undo` restores the old one).
Each share stores the id (128 random bits), the validated surface, the author's
Google `sub` and `createdAt`, nothing else. Limits: 64 KB per share, 20 per
user per rolling 24 h (deleting does not refund, across restarts too: a delete leaves a `<id>.deleted` marker for a day), 2000 in total (new ones are
refused, nothing is evicted). Only the author can `DELETE /api/shares/<id>`.
An unknown or deleted id is a 404; a store that could not be read is a 503,
never a 404.
