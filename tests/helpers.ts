import { readFileSync } from "node:fs";
import type { RawPost } from "../src/feed/parse.ts";
import type { MessagesPage, TgFeedSource } from "../src/feed/tgclient.ts";

export const FIXTURE = new URL("./fixtures/feed.json", import.meta.url);
export const SENTINEL = "FIXTURE-PERSONAL-SENTINEL";

export function fixturePosts(): RawPost[] {
  return (JSON.parse(readFileSync(FIXTURE, "utf8")) as { messages: RawPost[] }).messages;
}

/** A feed source whose next answers are scripted: posts, or an Error to throw. */
export class ScriptedSource implements TgFeedSource {
  calls = 0;
  private readonly script: Array<RawPost[] | Error>;
  constructor(script: Array<RawPost[] | Error>) {
    this.script = script;
  }
  async getMessages(): Promise<MessagesPage> {
    const step = this.script[Math.min(this.calls++, this.script.length - 1)]!;
    if (step instanceof Error) throw step;
    return { posts: step, nextBeforeId: null };
  }
}
