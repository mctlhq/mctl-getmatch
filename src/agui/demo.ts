// One real model run for the hero: the server asks the editor to do a fixed edit
// on the default layout, records the steps, their durations and what the model
// actually produced, and serves that record to every visitor. Visitors never
// trigger a model call: the server refreshes the record itself, once at start
// and then when it is older than the TTL. A failed refresh keeps the last good
// record (it carries its own timestamp) until it is too old to show.

import { childIds, defaultSurface, type Surface } from "../a2ui/catalog.ts";
import type { EditStep, SurfaceEditor } from "../edit/llm.ts";

export const DEMO_PROMPT = "Put the vacancy list first and show only jobs with relocation";

export interface DemoBlock {
  id: string;
  component: string;
  /** The block is, or contains, the vacancy list. */
  hasList: boolean;
}

export interface DemoRecord {
  /** When the run finished, ISO. */
  at: string;
  model: string;
  prompt: string;
  steps: Array<{ name: EditStep; ms: number }>;
  reply: string;
  before: DemoBlock[];
  after: DemoBlock[];
  filters: Record<string, unknown>;
  /** The result is what the page's scene can draw: the same blocks reordered, the list first, relocation the only filter, at least one step. */
  usable: boolean;
}

/** The top-level blocks of a layout, in order. */
export function blocks(surface: Surface): DemoBlock[] {
  const byId = new Map(surface.components.map((c) => [c.id, c]));
  const hasList = (id: string, seen = new Set<string>()): boolean => {
    const c = byId.get(id);
    if (!c || seen.has(id)) return false;
    seen.add(id);
    return c.component === "VacancyList" || childIds(c).some((k) => hasList(k, seen));
  };
  const root = byId.get("root");
  return (root ? childIds(root) : []).flatMap((id) => {
    const c = byId.get(id);
    return c ? [{ id, component: c.component, hasList: hasList(id) }] : [];
  });
}

/** Same blocks, only reordered: the scene moves blocks, it cannot draw one the model wrapped, removed or added. */
export function isReordering(before: DemoBlock[], after: DemoBlock[]): boolean {
  if (before.length !== after.length) return false;
  const was = new Map(before.map((b) => [b.id, b]));
  return was.size === before.length && after.every((b) => was.get(b.id)?.component === b.component && was.get(b.id)?.hasList === b.hasList);
}

export function toRecord(surface: Surface, prompt: string, model: string, steps: DemoRecord["steps"], reply: string, at: number): DemoRecord {
  const after = blocks(surface);
  const before = blocks(defaultSurface("main"));
  const filters: Record<string, unknown> = { ...(surface.ui.filters ?? {}) };
  const keys = Object.keys(filters);
  return {
    at: new Date(at).toISOString(),
    model,
    prompt,
    steps,
    reply,
    before,
    after,
    filters,
    usable: steps.length > 0 && isReordering(before, after) && after[0]?.hasList === true && keys.length === 1 && keys[0] === "relocation" && filters.relocation === true,
  };
}

export interface DemoOptions {
  editor: SurfaceEditor;
  model: string;
  now?: () => number;
  ttlMs?: number;
  keepMs?: number;
  /** Wait after a failed refresh before the next try. */
  retryMs?: number;
  log?: (line: Record<string, unknown>) => void;
}

export class DemoRun {
  private readonly o: Required<Omit<DemoOptions, "editor" | "model">> & Pick<DemoOptions, "editor" | "model">;
  private last: DemoRecord | null = null;
  private lastFailure = -Infinity;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(o: DemoOptions) {
    this.o = {
      now: Date.now,
      ttlMs: 6 * 3600_000,
      keepMs: 24 * 3600_000,
      retryMs: 10 * 60_000,
      log: (l) => console.log(JSON.stringify(l)),
      ...o,
    };
  }

  /** The last good record, or null when there is none or it is too old to show. */
  record(): DemoRecord | null {
    return this.last && this.o.now() - Date.parse(this.last.at) <= this.o.keepMs ? this.last : null;
  }

  /** Runs if the record is missing or older than the TTL, and the last try is not too recent. One run at a time. */
  refresh(): Promise<void> {
    if (this.running) return this.running;
    const now = this.o.now();
    const age = this.last ? now - Date.parse(this.last.at) : Infinity;
    if (age < this.o.ttlMs || now - this.lastFailure < this.o.retryMs) return Promise.resolve();
    this.running = this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<void> {
    const steps: DemoRecord["steps"] = [];
    let open: { name: EditStep; at: number } | null = null;
    const close = (at: number) => { if (open) steps.push({ name: open.name, ms: at - open.at }); open = null; };
    try {
      const result = await this.o.editor.edit(defaultSurface("main"), DEMO_PROMPT, (name) => {
        const at = this.o.now();
        close(at);
        open = { name, at };
      });
      const done = this.o.now();
      close(done);
      this.last = toRecord(result.surface, DEMO_PROMPT, this.o.model, steps, result.reply, done);
      this.o.log({ level: "info", msg: "hero demo run recorded", usable: this.last.usable, steps: steps.map((s) => s.name).join(",") });
    } catch (err) {
      this.lastFailure = this.o.now();
      this.o.log({ level: "warn", msg: "hero demo run failed", error: (err as Error).message });
    }
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.o.retryMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
