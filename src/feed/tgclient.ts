// MCP client for tg.mctl.ai, server to server, on the official TypeScript SDK v2.
//
// The worker token is not scoped to a chat, so this client is: it can only
// read the peers in ALLOWED_PEERS, and the peer is never taken from a request.

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { RawPost } from "./parse.ts";

export const ALLOWED_PEERS = new Set(["@g_jobbot"]);

export class FeedReadError extends Error {}

export interface MessagesPage {
  posts: RawPost[];
  nextBeforeId: number | null;
}

export interface TgFeedSource {
  getMessages(peer: string, limit: number, beforeId?: number): Promise<MessagesPage>;
}

export class TgMcpClient implements TgFeedSource {
  private client: Client | null = null;
  private readonly url: URL;
  private readonly token: () => string;

  constructor(url: string, token: () => string) {
    this.url = new URL(url);
    this.token = token;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const client = new Client({ name: "mctl-jobfeed", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(this.url, {
      authProvider: { token: async () => this.token() },
    });
    await client.connect(transport);
    this.client = client;
    return client;
  }

  private async reset(): Promise<void> {
    const c = this.client;
    this.client = null;
    await c?.close().catch(() => undefined);
  }

  async getMessages(peer: string, limit: number, beforeId?: number): Promise<MessagesPage> {
    if (!ALLOWED_PEERS.has(peer)) throw new FeedReadError("peer is not allowlisted");
    const args: Record<string, unknown> = { peer, limit };
    if (beforeId !== undefined) args.before_id = beforeId;
    let result: unknown;
    try {
      const client = await this.connect();
      result = await client.callTool({ name: "get_messages", arguments: args }, { timeout: 30_000 });
    } catch (err) {
      // Drop the session so the next poll starts clean; this poll is a failed read.
      await this.reset();
      throw new FeedReadError(`upstream call failed: ${(err as Error).message}`);
    }
    return parseToolResult(result);
  }
}

/** Reads a get_messages tool result. Anything unexpected is a failed read, never an empty page. */
export function parseToolResult(result: unknown): MessagesPage {
  if (!result || typeof result !== "object") throw new FeedReadError("empty tool result");
  const r = result as { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
  if (r.isError) throw new FeedReadError("get_messages returned an error");
  let payload: unknown = r.structuredContent;
  if (!payload) {
    const text = r.content?.find((c) => c.type === "text")?.text;
    if (!text) throw new FeedReadError("tool result has no payload");
    try {
      payload = JSON.parse(text);
    } catch {
      throw new FeedReadError("tool result payload is not JSON");
    }
  }
  const p = payload as { messages?: unknown; next_before_id?: unknown };
  if (!Array.isArray(p.messages)) throw new FeedReadError("tool result has no messages array");
  const posts: RawPost[] = [];
  for (const m of p.messages) {
    if (!m || typeof m !== "object") throw new FeedReadError("malformed message");
    const msg = m as { id?: unknown; date?: unknown; text?: unknown; links?: unknown };
    if (typeof msg.id !== "number" || typeof msg.date !== "string") throw new FeedReadError("malformed message");
    const post: RawPost = { id: msg.id, date: msg.date, text: typeof msg.text === "string" ? msg.text : "" };
    // A link is an extra, not the post: a malformed one is dropped, never fails the read.
    if (Array.isArray(msg.links)) {
      const links = msg.links
        .filter((l): l is { text: string; url: string } => !!l && typeof l === "object" && typeof (l as { url?: unknown }).url === "string" && typeof (l as { text?: unknown }).text === "string")
        .map((l) => ({ text: l.text, url: l.url }));
      if (links.length) post.links = links;
    }
    posts.push(post);
  }
  const next = typeof p.next_before_id === "number" ? p.next_before_id : null;
  return { posts, nextBeforeId: next };
}
