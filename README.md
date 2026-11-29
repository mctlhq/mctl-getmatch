# mctl-getmatch

Concept demo: the `@g_jobbot` Telegram vacancy feed as a live, prompt-editable
dashboard at <https://getmatch.mctl.ai>. Not affiliated with getmatch.

One A2UI v1.0 surface, rendered in two places:

- **The site.** Server-sent A2UI messages (`createSurface`, `updateComponents`,
  `updateDataModel`, `deleteSurface`) drive a small in-page renderer. Signed-in
  (Google) visitors change their own layout with slash commands or free text;
  free text goes to Claude with one tool, `apply_surface`, and never sees feed text.
- **An MCP App.** `https://getmatch.mctl.ai/mcp` (public, no auth) exposes
  `getmatch_feed_dashboard` and `getmatch_edit_dashboard`, both linked to
  `ui://mctl-getmatch/dashboard.html` (MCP Apps spec 2026-01-26). In Claude or
  ChatGPT the host model is the editor. The site's "Inside an MCP client" tab is
  a minimal host shim that shows the same view without installing anything.

The feed is read server to server from tg.mctl.ai with a read-only worker token
and one allowlisted peer. Only parsed vacancy fields leave `src/feed/parse.ts`;
the text of every other post is dropped. A feed that could not be read is shown
as unavailable or stale, never as zero vacancies.

## Run locally

```sh
npm ci
cp .env.example .env   # fixture feed + dev login
node --env-file=.env --watch src/server.ts
npm test
```

Catalog: `/a2ui/v1/catalog.json`. Health: `/healthz`.

## Configuration

| Variable | Purpose |
|---|---|
| `PUBLIC_URL` | `https://getmatch.mctl.ai` in production (https required) |
| `TG_WORKER_TOKEN` | tg.mctl.ai worker token, scope `telegram:messages:read` |
| `TG_MCP_URL` | defaults to `https://tg.mctl.ai/mcp` |
| `TRUST_CF_CONNECTING_IP` | `true` only when the host is reachable through Cloudflare alone; per-IP limits then use `CF-Connecting-IP`, otherwise the socket peer. `X-Forwarded-For` is never trusted |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth client, redirect `<PUBLIC_URL>/auth/callback` |
| `SESSION_SECRET` | at least 32 characters; required when sign-in is on |
| `ADMIN_GOOGLE_SUB` | may run `/share` (publish a layout as the shared default) |
| `ADMIN_GOOGLE_EMAIL` | same, matched by verified Google email; the owner signs in at `/auth/login?admin=1`, which alone asks Google for the email (compared once, never stored; the session keeps only an HMAC of it, so changing the address revokes old admin sessions) |
| `STATE_DIR` | directory (a volume) where the owner's published layout (`/share`) is saved, so it survives restarts and deploys; unset keeps it in memory |
| `NEBIUS_API_KEY`, `NEBIUS_MODEL`, `NEBIUS_BASE_URL` | optional free-text editing through Nebius Token Factory (default model `openai/gpt-oss-120b`); used when set |
| `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` | optional free-text editing through Claude (default `claude-opus-5-5`), used when no Nebius key is set |
| `POLL_INTERVAL_S` | feed poll interval, at least 30 (default 60) |
| `FEED_FIXTURE`, `DEV_LOGIN` | development only; ignored in production |

State (layouts, undo) is in memory and lost on restart.
