// Signed cookies (HMAC-SHA256). The session holds only the Google subject, a
// display name and, for the admin, a keyed digest of the matched admin address;
// nothing else about the person is stored.

import { createHmac, randomBytes, createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface Session {
  sub: string;
  name: string;
  /**
   * Set only by an admin sign-in whose verified email matched ADMIN_GOOGLE_EMAIL:
   * HMAC of that address, so changing the configured address revokes the session.
   */
  adminTag?: string;
  exp: number;
}

const SESSION_COOKIE = "gm_session";
const LOGIN_COOKIE = "gm_login";
const SESSION_TTL_S = 7 * 24 * 3600;
const LOGIN_TTL_S = 600;

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export class Signer {
  private readonly key: Buffer;
  constructor(secret: string) {
    if (secret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
    this.key = Buffer.from(secret, "utf8");
  }
  /** Keyed digest of a value (base64url HMAC-SHA256); reveals nothing without the secret. */
  digest(value: string): string {
    return createHmac("sha256", this.key).update("admin-email:" + value).digest("base64url");
  }
  sign(payload: object): string {
    const body = b64u(JSON.stringify(payload));
    const mac = createHmac("sha256", this.key).update(body).digest("base64url");
    return `${body}.${mac}`;
  }
  verify<T extends { exp: number }>(token: string | undefined): T | null {
    if (!token) return null;
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return null;
    const body = token.slice(0, dot);
    const mac = Buffer.from(token.slice(dot + 1), "base64url");
    const want = createHmac("sha256", this.key).update(body).digest();
    if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
    try {
      const v = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
      return typeof v.exp === "number" && v.exp > Date.now() / 1000 ? v : null;
    } catch {
      return null;
    }
  }
}

export function readCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // A malformed value (e.g. a stray "%") from another app on the domain:
      // skip the pair rather than fail the request.
    }
  }
  return out;
}

function cookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function appendCookie(res: ServerResponse, c: string): void {
  const prev = res.getHeader("set-cookie");
  const list = Array.isArray(prev) ? prev : prev ? [String(prev)] : [];
  res.setHeader("set-cookie", [...list, c]);
}

/**
 * Where to land after sign-in: only a shared-layout page, so a crafted
 * ?next= can never become an open redirect. Anything else means "/".
 */
export function safeNext(v: unknown): string | null {
  return typeof v === "string" && /^\/s\/[A-Za-z0-9_-]{22}$/.test(v) ? v : null;
}

export class Sessions {
  private readonly signer: Signer;
  private readonly secure: boolean;
  constructor(signer: Signer, secure: boolean) {
    this.signer = signer;
    this.secure = secure;
  }

  get(req: IncomingMessage): Session | null {
    return this.signer.verify<Session>(readCookies(req)[SESSION_COOKIE]);
  }

  /** The adminTag a session gets for this admin address (lowercased before hashing). */
  adminTag(email: string): string {
    return this.signer.digest(email.trim().toLowerCase());
  }

  /** True when the session was minted by an admin sign-in for exactly this address. */
  isAdminFor(s: Session | null, adminEmail: string | null): boolean {
    if (!s?.adminTag || !adminEmail) return false;
    const want = Buffer.from(this.adminTag(adminEmail));
    const got = Buffer.from(s.adminTag);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  start(res: ServerResponse, sub: string, name: string, adminEmail: string | null = null): void {
    const s: Session = { sub, name: name.slice(0, 80), exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S };
    if (adminEmail) s.adminTag = this.adminTag(adminEmail);
    appendCookie(res, cookie(SESSION_COOKIE, this.signer.sign(s), SESSION_TTL_S, this.secure));
  }

  end(res: ServerResponse): void {
    appendCookie(res, cookie(SESSION_COOKIE, "", 0, this.secure));
  }

  /** Begins a login: returns state + PKCE challenge, stores verifier in a short-lived signed cookie. */
  beginLogin(res: ServerResponse, admin = false, next: string | null = null): { state: string; challenge: string } {
    const state = b64u(randomBytes(24));
    const verifier = b64u(randomBytes(48));
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const exp = Math.floor(Date.now() / 1000) + LOGIN_TTL_S;
    appendCookie(res, cookie(LOGIN_COOKIE, this.signer.sign({ state, verifier, admin, next, exp }), LOGIN_TTL_S, this.secure));
    return { state, challenge };
  }

  finishLogin(req: IncomingMessage, res: ServerResponse, state: string): { verifier: string; admin: boolean; next: string | null } | null {
    const v = this.signer.verify<{ state: string; verifier: string; admin?: boolean; next?: unknown; exp: number }>(readCookies(req)[LOGIN_COOKIE]);
    appendCookie(res, cookie(LOGIN_COOKIE, "", 0, this.secure));
    if (!v || v.state !== state) return null;
    return { verifier: v.verifier, admin: v.admin === true, next: safeNext(v.next) };
  }
}
