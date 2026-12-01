// Free-text UI edits through Nebius Token Factory (OpenAI-compatible chat
// completions with function calling). Same contract as ClaudeEditor: the model
// sees the surface, the catalog and the data-model schema, never feed text, and
// every result goes through validateSurface with one corrective retry.
//
// Default model openai/gpt-oss-120b: in a 4-prompt bench against the real
// catalog (EN + RU, 2026-11-29) it produced a valid, on-request surface first
// try 4/4 in ~3 s, at the lowest price of the models that did.

import { validateSurface, type Surface } from "../a2ui/catalog.ts";
import { EditError, SYSTEM_PROMPT, type EditProgress, type EditResult, type SurfaceEditor } from "./llm.ts";
import { editRequest } from "./reply.ts";

const TOOL_NAME = "apply_surface";
const TOOL = {
  type: "function",
  function: {
    name: TOOL_NAME,
    description: "Replace the dashboard with this complete A2UI v1.0 surface.",
    parameters: {
      type: "object",
      properties: {
        surface: { type: "object", description: "The complete new surface: {surfaceId, components, ui}." },
        reply: { type: "string", description: "One short sentence about what changed." },
      },
      required: ["surface", "reply"],
    },
  },
} as const;

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
interface ChatResponse {
  choices?: Array<{ finish_reason?: string; message?: ChatMessage & { refusal?: string | null } }>;
}

export interface NebiusConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
}

export class NebiusEditor implements SurfaceEditor {
  private readonly cfg: NebiusConfig;
  private readonly timeoutMs: number;

  constructor(cfg: NebiusConfig, timeoutMs = 90_000) {
    this.cfg = cfg;
    this.timeoutMs = timeoutMs;
  }

  private async complete(messages: ChatMessage[]): Promise<ChatResponse> {
    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.cfg.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: this.cfg.model,
          messages,
          tools: [TOOL],
          tool_choice: { type: "function", function: { name: TOOL_NAME } },
          temperature: 0.2,
          max_tokens: 12_000,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new Error(`model request failed: ${(e as Error).name}`);
    }
    if (!res.ok) {
      // The body may echo request details; keep only the status.
      await res.body?.cancel();
      throw new Error(`model request failed: HTTP ${res.status}`);
    }
    return (await res.json()) as ChatResponse;
  }

  async edit(current: Surface, prompt: string, onStep?: EditProgress): Promise<EditResult> {
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: editRequest(current, prompt) },
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      onStep?.(attempt ? "retry" : "generate");
      const choice = (await this.complete(messages)).choices?.[0];
      const msg = choice?.message;
      if (msg?.refusal) throw new EditError("The model declined this request.");
      if (choice?.finish_reason === "length") throw new EditError("The edit was too large.");
      const call = msg?.tool_calls?.find((c) => c.function?.name === TOOL_NAME);
      if (!msg || !call) throw new EditError("The model did not produce a layout for this request.");
      onStep?.("validate");
      type ToolInput = { surface?: unknown; reply?: unknown };
      let input: ToolInput | null;
      try {
        input = JSON.parse(call.function.arguments) as ToolInput;
      } catch {
        input = null;
      }
      const candidate = input?.surface as Surface;
      if (candidate && typeof candidate === "object") candidate.surfaceId = "main";
      const problems = input ? validateSurface(candidate) : ["the tool arguments are not valid JSON"];
      if (!problems.length) {
        const reply = typeof input?.reply === "string" ? input.reply.slice(0, 300) : "Updated.";
        return { surface: candidate, reply };
      }
      messages.push(
        { role: "assistant", content: msg.content ?? null, tool_calls: [call] },
        {
          role: "tool",
          tool_call_id: call.id,
          content: "The surface is invalid. Fix these problems and call apply_surface again:\n" + problems.slice(0, 15).join("\n"),
        },
      );
    }
    throw new EditError("The model produced an invalid layout twice; nothing was changed.");
  }
}
