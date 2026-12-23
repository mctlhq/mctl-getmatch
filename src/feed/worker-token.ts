// The read-only tg.mctl.ai worker token, renewed by this server before it expires.
//
// Worker tokens live 30 days. mctl-telegram's POST /api/mcp/worker-token/renew
// exchanges a still-valid token for a fresh one with the same identity, scopes
// and jti, and caps the chain at a year from the human mint, so renewing here
// cannot widen what the token grants or keep it alive forever.
//
// Two sources, the newer chain wins (same rule as mctl-claude-remote#82):
//   - the seed, TG_WORKER_TOKEN from Vault: a human re-mint lands here;
//   - the state file under STATE_DIR: renewals this server made itself, so
//     they survive a restart.
//
// Renewal is fail-open: it starts with a third of the lifetime left, so a
// failed attempt keeps a token that still works, and the next check retries.
// The token itself is never logged.

import { storage, type Location, type Storage } from "../state/storage.ts";

export interface WorkerToken {
  raw: string;
  exp: number;
  iat: number;
  /** First mint of the chain; renewals carry it forward. */
  origIat: number;
  jti: string | null;
}

/** Mirrors mctl-telegram's maxRenewalChain; only used for reporting. */
export const MAX_CHAIN_S = 365 * 86_400;
const RENEW_AT_FRACTION = 3;

const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);

/** Reads the claims without verifying them: the token is ours, tg.mctl.ai verifies it. */
export function parseToken(raw: string | null | undefined): WorkerToken | null {
  const t = (raw ?? "").trim();
  const parts = t.split(".");
  if (parts.length !== 3) return null;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const exp = int(body.exp);
  if (exp === null) return null;
  const iat = int(body.iat) ?? exp - 30 * 86_400;
  const orig = int(body.orig_iat);
  return { raw: t, exp, iat, origIat: orig && orig > 0 ? orig : iat, jti: typeof body.jti === "string" ? body.jti : null };
}

/** A human re-mint starts a newer chain and beats a renewal of the old one. */
function newer(a: WorkerToken | null, b: WorkerToken | null): WorkerToken | null {
  if (!a) return b;
  if (!b) return a;
  if (a.origIat !== b.origIat) return a.origIat > b.origIat ? a : b;
  return a.exp >= b.exp ? a : b;
}

export type RenewFetch = (url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface TokenStatus {
  expiresAt: string | null;
  chainEndsAt: string | null;
  lastRenewedAt: string | null;
  /** Set when the last renewal attempt failed; cleared by a successful one. */
  lastError: string | null;
  stateUnreadable: boolean;
}

const warn = (error: string) => console.error(JSON.stringify({ level: "warn", msg: "worker token", error }));

const iso = (s: number) => new Date(s * 1000).toISOString();

export class WorkerTokenKeeper {
  private tok: WorkerToken | null;
  /** A seed that is not a readable JWT is still sent as-is; it is just never renewed. */
  private readonly opaqueSeed: string | null;
  private readonly file: Storage | null;
  private readonly strict: boolean;
  private readonly renewUrl: string;
  private readonly fetchFn: RenewFetch;
  private lastRenewedAt: string | null = null;
  private stateUnreadable = false;
  private lastError: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(opts: { seed: string | null; stateDir: Location | null; mcpUrl: string; fetch?: RenewFetch }) {
    this.tok = parseToken(opts.seed);
    this.opaqueSeed = !this.tok && opts.seed?.trim() ? opts.seed.trim() : null;
    if (this.opaqueSeed) warn("TG_WORKER_TOKEN is not a readable JWT; it is used as-is and not renewed");
    this.strict = !!opts.stateDir && typeof opts.stateDir !== "string";
    this.file = opts.stateDir ? storage(opts.stateDir) : null;
    const u = new URL(opts.mcpUrl);
    this.renewUrl = `${u.protocol}//${u.host}/api/mcp/worker-token/renew`;
    this.fetchFn = opts.fetch ?? (globalThis.fetch as unknown as RenewFetch);
  }

  /** Picks up a renewal saved by an earlier run, unless the seed is a newer chain. */
  async load(): Promise<void> {
    if (!this.file) return;
    let saved: WorkerToken | null = null;
    try {
      const raw = await this.file.read("tg-worker-token");
      if (raw === null) return;
      saved = parseToken(raw);
      if (!saved) throw new Error("invalid saved worker token");
    } catch {
      if (this.strict) throw new Error("cannot restore worker token");
      this.stateUnreadable = true;
      warn("saved worker token unreadable; retaining seed and protecting saved state");
    }
    this.tok = newer(this.tok, saved);
  }

  token(): string {
    return this.tok?.raw ?? this.opaqueSeed ?? "";
  }

  status(): TokenStatus {
    return {
      expiresAt: this.tok ? iso(this.tok.exp) : null,
      chainEndsAt: this.tok ? iso(this.tok.origIat + MAX_CHAIN_S) : null,
      lastRenewedAt: this.lastRenewedAt,
      lastError: this.lastError,
      stateUnreadable: this.stateUnreadable,
    };
  }

  /** Renews when less than a third of the lifetime is left. Never throws. */
  check(now = Math.floor(Date.now() / 1000)): Promise<void> {
    this.running ??= this.renewIfDue(now).finally(() => (this.running = null));
    return this.running;
  }

  private async renewIfDue(now: number): Promise<void> {
    const cur = this.tok;
    if (!cur) return;
    if (cur.exp <= now) {
      this.fail(`worker token expired at ${iso(cur.exp)}; mint a new one into Vault`);
      return;
    }
    if (cur.exp - now >= Math.max(cur.exp - cur.iat, 1) / RENEW_AT_FRACTION) return;
    let next: WorkerToken | null;
    try {
      const res = await this.fetchFn(this.renewUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${cur.raw}`, "content-length": "0" },
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      // The error body is a short JSON message from the server, never a token.
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      next = parseToken((JSON.parse(text) as { worker_token?: string }).worker_token);
      if (!next) throw new Error("response carried no parseable worker_token");
      if (next.exp <= cur.exp) throw new Error("renewed token does not outlive the current one");
    } catch (err) {
      this.fail(`renewal failed, keeping the current token (expires ${iso(cur.exp)}): ${(err as Error).message}`);
      return;
    }
    let saveError: string | null = null;
    if (this.file) {
      // The server has issued it; without the file a restart would fall back to the
      // seed, which is still valid until its own expiry, so this is a warning, not a stop.
      try {
        if (this.stateUnreadable) throw new Error("unreadable saved state");
        await this.file.write("tg-worker-token", next.raw + "\n");
      } catch (err) {
        saveError = `renewed jti=${next.jti ?? "-"} but cannot save it: ${(err as Error).message}`;
        this.fail(saveError);
      }
    }
    this.tok = newer(this.tok, next);
    this.lastRenewedAt = new Date(now * 1000).toISOString();
    this.lastError = saveError;
    console.log(JSON.stringify({ level: "info", msg: "worker token renewed", jti: next.jti, expiresAt: iso(next.exp), chainEndsAt: iso(next.origIat + MAX_CHAIN_S) }));
  }

  private fail(message: string): void {
    this.lastError = message;
    warn(message);
  }

  start(intervalMs = 3_600_000): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
