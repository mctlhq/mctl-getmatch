// Free-text UI edits on the site: Claude rewrites the A2UI surface.
//
// The model sees the current surface, the component catalog and the data
// model *schema*. It never sees Telegram text, so feed content cannot steer
// the editor. Its output goes through validateSurface like any other edit.

import Anthropic from "@anthropic-ai/sdk";
import { ACCENTS, CATALOG_ID, catalogList, DATA_PATHS, DATASETS, FILTER_FIELDS, METRICS, VACANCY_FIELDS, validateSurface, type Surface } from "../a2ui/catalog.ts";
import { editRequest } from "./reply.ts";

export interface EditResult {
  surface: Surface;
  reply: string;
}

/** What the editor is doing now. "retry" is the second model call, after a failed validation. */
export type EditStep = "generate" | "validate" | "retry";
export type EditProgress = (step: EditStep) => void;

export interface SurfaceEditor {
  edit(current: Surface, prompt: string, onStep?: EditProgress): Promise<EditResult>;
}

export class EditError extends Error {}

export const SYSTEM_PROMPT = `You edit a dashboard described in A2UI v1.0 (the Agent-to-UI protocol). The dashboard shows IT vacancies parsed from a Telegram job feed. A person asks for a change in plain language (English or Russian); you return the complete new surface by calling the apply_surface tool exactly once.

Surface shape (the A2UI v1.0 flat component list plus the view state the renderer keeps in data model /ui):
{"surfaceId":"main","components":[{"id":"root","component":"Column","children":["a","b"]},{"id":"a","component":"Text","text":"..."}],"ui":{"sort":"date|salary","filters":{...},"style":{"scheme":"light|dark|auto","accent":"${ACCENTS.join("|")}","density":"comfortable|compact"}}}

Component catalog ${CATALOG_ID} (closed: no other components, props or functions exist):
${catalogList()}

Text value: a plain string; or {"@call":"localize","args":{"en":"English text","ru":"Russian text"}} (always use this for new titles); or a binding {"@path":"..."} where the path is one of ${DATA_PATHS.join(", ")}.
Datasets: ${DATASETS.join(", ")} (byLocation groups by country, byCity by city). Metrics: ${METRICS.join(", ")} (computed from the filtered vacancies posted in the last 12 months and not past their deadline; newThisWeek counts the last 7 days, openNow the last 30; salaries are monthly, converted to EUR where a metric says EUR). Charts use the same 12-month window. VacancyList shows roles posted in the last 30 days and offers older ones behind a toggle.
Vacancy fields: ${VACANCY_FIELDS.join(", ")}. FilterBar fields: ${FILTER_FIELDS.join(", ")}.
ui.filters keys (all optional): stack (list of strings, e.g. ["Go","Python"]), location (a country or city as the chips show it, e.g. Кипр, Лимассол; English names such as Cyprus are mapped; substring), format (office|hybrid|remote), company (substring), currency (RUB|EUR|USD), relocation (boolean), minSalaryEUR (number), query (substring over the title).

Rules:
- Exactly one component has id "root". Keep ids of components you keep. New ids: lowercase letters, digits and underscores, starting with a letter (no hyphens).
- The tree must be valid: every child id exists, each component has one parent, no cycles. Remove components you no longer reference.
- At most 60 components. Do the smallest change that satisfies the request.
- Colour scheme, accent and density are ui.style (A2UI v1.0 has no theme property).
- You cannot add data, links, images, scripts, HTML or styles beyond the catalog. If the request needs something the catalog cannot express, do the closest thing it can and say so in reply.
- reply: one short sentence in the language of the request saying what you changed.`;

const TOOL = {
  name: "apply_surface",
  description: "Replace the dashboard with this complete A2UI v1.0 surface.",
  input_schema: {
    type: "object" as const,
    properties: {
      surface: { type: "object", description: "The complete new surface." },
      reply: { type: "string", description: "One short sentence about what changed." },
    },
    required: ["surface", "reply"],
  },
};

export class ClaudeEditor implements SurfaceEditor {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(apiKey: string, model: string) {
    this.client = new Anthropic({ apiKey, timeout: 90_000, maxRetries: 1 });
    this.model = model;
  }

  async edit(current: Surface, prompt: string, onStep?: EditProgress): Promise<EditResult> {
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: "user",
        content: editRequest(current, prompt),
      },
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      onStep?.(attempt ? "retry" : "generate");
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low" },
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        tools: [TOOL],
        tool_choice: { type: "auto" },
        messages,
      } as Anthropic.Beta.MessageCreateParamsNonStreaming);
      if (res.stop_reason === "refusal") throw new EditError("The model declined this request.");
      if (res.stop_reason === "max_tokens") throw new EditError("The edit was too large.");
      const call = res.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use" && b.name === TOOL.name);
      if (!call) throw new EditError("The model did not produce a layout for this request.");
      onStep?.("validate");
      const input = call.input as { surface?: unknown; reply?: unknown };
      const candidate = input.surface as Surface;
      if (candidate && typeof candidate === "object") candidate.surfaceId = "main";
      const problems = validateSurface(candidate);
      if (!problems.length) {
        const reply = typeof input.reply === "string" ? input.reply.slice(0, 300) : "Updated.";
        return { surface: candidate, reply };
      }
      messages.push({ role: "assistant", content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: call.id,
            is_error: true,
            content: "The surface is invalid. Fix these problems and call apply_surface again:\n" + problems.slice(0, 15).join("\n"),
          },
        ],
      });
    }
    throw new EditError("The model produced an invalid layout twice; nothing was changed.");
  }
}
