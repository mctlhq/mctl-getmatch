// Environment configuration. Optional integrations switch features off
// instead of failing the process: no Google client means read-only, no
// Anthropic key means slash commands only, no worker token means the feed
// reports "unavailable" (or serves FEED_FIXTURE in development).

export interface Config {
  port: number;
  publicUrl: string;
  /** Old host names answered with a 308 to publicUrl (same path and query). */
  redirectHosts: string[];
  /**
   * Extra host names served like publicUrl (not redirected): a fallback that
   * must keep working, e.g. an old primary. Sign-in still completes on publicUrl.
   */
  aliasHosts: string[];
  production: boolean;
  feed: { mcpUrl: string; token: string | null; fixture: string | null; pollSeconds: number };
  google: { clientId: string; clientSecret: string } | null;
  sessionSecret: string | null;
  adminSub: string | null;
  adminEmail: string | null;
  /** Directory for the published (/share) layout; null keeps it in memory only. */
  stateDir: string | null;
  anthropic: { apiKey: string; model: string } | null;
  nebius: { apiKey: string; model: string; baseUrl: string } | null;
  devLogin: boolean;
  trustCfConnectingIp: boolean;
}

const env = (k: string): string | null => {
  const v = process.env[k]?.trim();
  return v ? v : null;
};

export function loadConfig(): Config {
  const production = process.env.NODE_ENV === "production";
  const publicUrl = (env("PUBLIC_URL") ?? "http://localhost:8080").replace(/\/+$/, "");
  const clientId = env("GOOGLE_CLIENT_ID");
  const clientSecret = env("GOOGLE_CLIENT_SECRET");
  const apiKey = env("ANTHROPIC_API_KEY");
  const nebiusKey = env("NEBIUS_API_KEY");
  const devLogin = !production && env("DEV_LOGIN") === "1";
  const sessionSecret = env("SESSION_SECRET");
  const redirectHosts = (env("REDIRECT_HOSTS") ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  // A redirect to itself would loop on every page while /healthz stays green: refuse to start instead.
  if (redirectHosts.includes(new URL(publicUrl).hostname.toLowerCase())) throw new Error("REDIRECT_HOSTS must not contain the PUBLIC_URL host");
  // Each alias is canonicalised the way a browser sends it in a Host header: the URL parser
  // normalises numeric forms (127.1 -> 127.0.0.1) and the trailing dot of a fully qualified name is dropped.
  // A bare host name only: a scheme, port or path would never match and leave a silent 403.
  const aliasHosts = (env("ALIAS_HOSTS") ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean).map((h) => {
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.?$/.test(h)) throw new Error("ALIAS_HOSTS entries must be bare host names");
    try { return new URL(`http://${h}`).hostname.replace(/\.$/, ""); } catch { throw new Error("ALIAS_HOSTS entries must be bare host names"); }
  });
  // An alias equal to the primary is meaningless, and one that is also redirected is contradictory (served vs 308).
  if (aliasHosts.includes(new URL(publicUrl).hostname.toLowerCase())) throw new Error("ALIAS_HOSTS must not contain the PUBLIC_URL host");
  if (aliasHosts.some((h) => redirectHosts.includes(h))) throw new Error("ALIAS_HOSTS must not overlap REDIRECT_HOSTS");
  if (production && !publicUrl.startsWith("https://")) throw new Error("PUBLIC_URL must be https in production");
  if ((clientId || devLogin) && !sessionSecret) throw new Error("SESSION_SECRET is required when sign-in is enabled");
  return {
    port: Number(env("PORT") ?? 8080),
    publicUrl,
    redirectHosts,
    aliasHosts,
    production,
    feed: {
      mcpUrl: env("TG_MCP_URL") ?? "https://tg.mctl.ai/mcp",
      token: env("TG_WORKER_TOKEN"),
      fixture: production ? null : env("FEED_FIXTURE"),
      pollSeconds: Math.max(30, Number(env("POLL_INTERVAL_S") ?? 60)),
    },
    google: clientId && clientSecret ? { clientId, clientSecret } : null,
    sessionSecret,
    adminSub: env("ADMIN_GOOGLE_SUB"),
    adminEmail: env("ADMIN_GOOGLE_EMAIL"),
    stateDir: env("STATE_DIR"),
    anthropic: apiKey ? { apiKey, model: env("CLAUDE_MODEL") ?? "claude-sonnet-5-5" } : null,
    nebius: nebiusKey
      ? {
          apiKey: nebiusKey,
          model: env("NEBIUS_MODEL") ?? "openai/gpt-oss-120b",
          baseUrl: (env("NEBIUS_BASE_URL") ?? "https://api.tokenfactory.nebius.com/v1").replace(/\/+$/, ""),
        }
      : null,
    devLogin,
    trustCfConnectingIp: env("TRUST_CF_CONNECTING_IP") === "true",
  };
}
