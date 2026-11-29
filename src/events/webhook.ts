// Outbound webhooks for MCP Events: Standard Webhooks signatures and a POST
// that only ever reaches a public HTTPS address.
//
// The callback URL comes from whoever subscribes, so this is the one place the
// server makes requests to addresses it did not choose. The guard:
//   - https only, port 443, a DNS name (no IP literals, no localhost);
//   - every address the name resolves to must be public, and the connection
//     goes to the address that was checked (the lookup is the connection's
//     own, so a second, rebinding answer is never used);
//   - redirects are not followed (a 3xx is a failed delivery);
//   - a 10 s wall-clock deadline; the response body read up to 4096 characters.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export class CallbackUrlError extends Error {}

/** whsec_<base64>, 24-64 bytes once decoded (Standard Webhooks; OpenAI MCP Events). */
export function decodeSecret(secret: string): Buffer | null {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!m) return null;
  const key = Buffer.from(m[1]!, "base64");
  return key.length >= 24 && key.length <= 64 ? key : null;
}

/** `v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">`. */
export function sign(key: Buffer, id: string, timestamp: number, body: string): string {
  return "v1," + createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
}

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) is judged by its IPv4 address. Not a BlockList
    // rule: Node also matches plain IPv4 addresses against ::ffff:0:0/96.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (/^::ffff:/i.test(address)) return false;
    return !blocked.check(address, "ipv6");
  }
  return false;
}

/** Syntax checks that need no DNS. Throws CallbackUrlError. */
export function checkCallbackUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CallbackUrlError("callback url is not a URL");
  }
  if (u.protocol !== "https:") throw new CallbackUrlError("callback url must be https");
  if (u.port && u.port !== "443") throw new CallbackUrlError("callback url must use port 443");
  if (u.username || u.password) throw new CallbackUrlError("callback url must not carry credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) throw new CallbackUrlError("callback url must name a host, not an IP address");
  if (host === "localhost" || host.endsWith(".localhost") || !host.includes(".") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new CallbackUrlError("callback url must be a public host");
  }
  if (raw.length > 2048) throw new CallbackUrlError("callback url is too long");
  return u;
}

type Resolver = (hostname: string, options: { all: true; verbatim: true }, cb: (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void) => void;

/** Resolves every address and refuses the name if any of them is not public. */
export const makePublicLookup = (resolve: Resolver = dnsLookup as unknown as Resolver): LookupFunction => (hostname, options, callback) => {
  resolve(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) {
      return callback(Object.assign(new Error(`${hostname} resolves to a non-public address`), { code: "ENOTPUBLIC" }), "", 0);
    }
    const a = addresses[0]!;
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, [a]);
    callback(null, a.address, a.family);
  });
};

const publicLookup = makePublicLookup();

export interface PostResult {
  status: number;
  body: string;
}

export type WebhookSender = (url: string, headers: Record<string, string>, body: string) => Promise<PostResult>;

const MAX_BODY = 256 * 1024;

export const safePost: WebhookSender = (raw, headers, body) =>
  new Promise((resolve, reject) => {
    const u = checkCallbackUrl(raw);
    if (Buffer.byteLength(body) > MAX_BODY) return reject(new Error("payload over 256 KiB"));
    const req = request(
      u,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "user-agent": "mctl-jobfeed-events" },
        lookup: publicLookup,
        agent: false,
        timeout: 10_000,
      },
      (res) => {
        let got = "";
        const done = () => {
          clearTimeout(deadline);
          resolve({ status: res.statusCode ?? 0, body: got });
        };
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          got += c.slice(0, 4096 - got.length);
          // 4096 characters read (UTF-16 units, a cap rather than a byte count): stop, so a
          // callback cannot keep the socket busy with a long body.
          if (got.length >= 4096) {
            res.removeAllListeners("end");
            res.destroy();
            done();
          }
        });
        res.on("end", done);
        res.on("error", (err) => {
          clearTimeout(deadline);
          reject(err);
        });
      },
    );
    // Wall clock, not idle time: a callback that trickles bytes is cut off too.
    const deadline = setTimeout(() => req.destroy(new Error("callback timed out")), POST_DEADLINE_MS);
    req.on("timeout", () => req.destroy(new Error("callback timed out")));
    req.on("error", (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    req.end(body);
  });

const POST_DEADLINE_MS = 10_000;

/** Whatever the sender does, the caller has an answer within the deadline. */
export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new Error("callback timed out")), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

export function headersFor(key: Buffer, id: string, subscriptionId: string, body: string, now = Date.now()): Record<string, string> {
  const ts = Math.floor(now / 1000);
  return {
    "webhook-id": id,
    "webhook-timestamp": String(ts),
    "webhook-signature": sign(key, id, ts, body),
    "x-mcp-subscription-id": subscriptionId,
  };
}

export type VerifyFailure = "challenge_failed" | "timeout" | "unreachable" | "redirect" | "rejected";

/** Before any delivery: the callback must echo a single-use challenge. */
export async function verifyCallback(send: WebhookSender, url: string, key: Buffer, subscriptionId: string, deadlineMs = POST_DEADLINE_MS + 1_000): Promise<VerifyFailure | null> {
  const challenge = randomBytes(24).toString("base64url");
  const body = JSON.stringify({ type: "verification", challenge });
  let r: PostResult;
  try {
    r = await withDeadline(send(url, headersFor(key, `msg_verification_${randomBytes(8).toString("hex")}`, subscriptionId, body), body), deadlineMs);
  } catch (err) {
    return /timed out/.test((err as Error).message) ? "timeout" : "unreachable";
  }
  if (r.status >= 300 && r.status < 400) return "redirect";
  if (r.status < 200 || r.status >= 300) return "rejected";
  let echoed: unknown;
  try {
    echoed = (JSON.parse(r.body) as { challenge?: unknown }).challenge;
  } catch {
    return "challenge_failed";
  }
  if (typeof echoed !== "string") return "challenge_failed";
  const a = Buffer.from(echoed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b) ? null : "challenge_failed";
}
