// Google sign-in: OAuth 2.0 auth-code flow with PKCE and state, no ID token
// (so no nonce). The access token is spent once on the userinfo endpoint and then dropped; only `sub` and the name survive.
// The email scope is asked for only on the owner's admin sign-in (/auth/login?admin=1); the
// address is compared once to ADMIN_GOOGLE_EMAIL and never stored.

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";
const MAX_BODY = 64 * 1024;

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export class GoogleAuthError extends Error {}

export function authorizeUrl(cfg: GoogleConfig, state: string, challenge: string, withEmail = false): string {
  const u = new URL(AUTHORIZE);
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", withEmail ? "openid profile email" : "openid profile");
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("prompt", "select_account");
  return u.toString();
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (text.length > MAX_BODY) throw new GoogleAuthError("identity provider response too large");
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GoogleAuthError("identity provider sent malformed JSON");
  }
}

export async function exchangeCode(cfg: GoogleConfig, code: string, verifier: string): Promise<{ sub: string; name: string; email: string | null }> {
  const tokenRes = await fetch(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: cfg.redirectUri,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const token = await readJson(tokenRes);
  if (!tokenRes.ok || typeof token.access_token !== "string" || token.access_token === "") {
    throw new GoogleAuthError("Google did not issue a token");
  }
  const infoRes = await fetch(USERINFO, {
    headers: { authorization: `Bearer ${token.access_token}`, accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const info = await readJson(infoRes);
  if (!infoRes.ok || typeof info.sub !== "string" || info.sub === "") throw new GoogleAuthError("Google returned no subject");
  const name = typeof info.given_name === "string" ? info.given_name : typeof info.name === "string" ? info.name : "Google user";
  // Only an address Google has verified counts; an unverified one is treated as absent.
  const email = info.email_verified === true && typeof info.email === "string" ? info.email : null;
  return { sub: info.sub, name, email };
}

/** True when a verified address equals the configured admin address (case-insensitive). */
export function isAdminEmail(email: string | null, adminEmail: string | null): boolean {
  if (!email || !adminEmail) return false;
  return email.trim().toLowerCase() === adminEmail.trim().toLowerCase();
}
