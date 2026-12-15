// A2UI v1.0 surface model with a fixed, closed component catalog.
//
// A surface is the A2UI v1.0 flat component list ({id, component: "Type",
// ...props}, children by id) plus the view state that lives in the data model
// under /ui (filters, sort, host style). v1.0 removed `theme` from the
// protocol; colour scheme, accent and density are host styling, so they sit in
// the data model and the renderer maps them onto CSS.
//
// Everything that edits a surface (slash commands, the Claude editor on the
// site, the host model through MCP) goes through validateSurface, so no edit
// can introduce a component, prop, binding or function the renderer does not
// know. The renderer sets text with textContent only.

export const A2UI_VERSION = "1.0";
// An opaque identifier, not a URL anyone fetches by host: clients may have cached it,
// so it keeps the original gm.mctl.ai value after the move to jf.mctl.ai. Do not "fix" it.
export const CATALOG_ID = "https://gm.mctl.ai/a2ui/v1/catalog.json";

export const DATASETS = [
  "byStack", "byLocation", "byCity", "byCompany", "byFormat", "byCurrency", "byMonth", "byEnglish", "bySeniority",
] as const;
export const METRICS = [
  "count", "companies", "medianSalaryEUR", "medianSalaryRUB", "maxSalaryEUR", "relocationShare",
  "remoteShare", "topStack", "topLocation", "otherPosts", "lastPostAge", "newThisWeek", "openNow",
] as const;
export const VACANCY_FIELDS = [
  "salary", "location", "format", "stack", "english", "tasks", "about", "date", "relocation", "company",
] as const;
export const FILTER_FIELDS = ["stack", "location", "format", "company", "currency"] as const;
export const SIZES = ["s", "m", "l"] as const;
export const ACCENTS = ["indigo", "teal", "orange", "rose", "slate"] as const;
/** Data model paths a text value may bind to with {"@path": ...}. */
export const DATA_PATHS = ["/feed/source", "/feed/status", "/feed/fetchedAt"] as const;

type PropKind =
  | { kind: "text"; required?: boolean; description?: string }
  | { kind: "enum"; values: readonly string[]; required?: boolean; description?: string }
  | { kind: "int"; min: number; max: number; required?: boolean; description?: string }
  | { kind: "children"; required?: boolean; description?: string }
  | { kind: "ref"; required?: boolean; description?: string }
  | { kind: "enumList"; values: readonly string[]; max: number; required?: boolean; description?: string };

export interface ComponentSpec {
  description: string;
  props: Record<string, PropKind>;
}

const WEIGHT: PropKind = { kind: "int", min: 1, max: 4, description: "Relative width inside a Row." };

export const CATALOG: Record<string, ComponentSpec> = {
  Column: {
    description: "Vertical stack of children.",
    props: { children: { kind: "children", required: true }, gap: { kind: "enum", values: SIZES }, weight: WEIGHT },
  },
  Row: {
    description: "Horizontal row of children; wraps on narrow screens. Child `weight` sets relative width.",
    props: { children: { kind: "children", required: true }, gap: { kind: "enum", values: SIZES }, weight: WEIGHT },
  },
  Card: {
    description: "Bordered panel around one child, optional title.",
    props: { child: { kind: "ref", required: true }, title: { kind: "text" }, weight: WEIGHT },
  },
  Text: {
    description: "Text. variant picks the style.",
    props: {
      text: { kind: "text", required: true },
      variant: { kind: "enum", values: ["h1", "h2", "h3", "body", "caption"] },
      weight: WEIGHT,
    },
  },
  Divider: { description: "Horizontal rule.", props: {} },
  Callout: {
    description: "Highlighted note.",
    props: { text: { kind: "text", required: true }, tone: { kind: "enum", values: ["info", "accent", "warning"] }, weight: WEIGHT },
  },
  KpiTile: {
    description: "One big number computed from the filtered vacancies.",
    props: { metric: { kind: "enum", values: METRICS, required: true }, label: { kind: "text" }, weight: WEIGHT },
  },
  BarChart: {
    description: "Bar chart of vacancy counts grouped by a dataset.",
    props: {
      dataset: { kind: "enum", values: DATASETS, required: true },
      title: { kind: "text" },
      limit: { kind: "int", min: 3, max: 20 },
      orientation: { kind: "enum", values: ["horizontal", "vertical"] },
      size: { kind: "enum", values: SIZES },
      weight: WEIGHT,
    },
  },
  Histogram: {
    description: "Salary distribution (monthly, converted to EUR), optionally split by currency or work format.",
    props: {
      title: { kind: "text" },
      groupBy: { kind: "enum", values: ["none", "currency", "format"] },
      bins: { kind: "int", min: 4, max: 20 },
      size: { kind: "enum", values: SIZES },
      weight: WEIGHT,
    },
  },
  TagCloud: {
    description: "Weighted tags for a dataset.",
    props: {
      dataset: { kind: "enum", values: DATASETS, required: true },
      title: { kind: "text" },
      limit: { kind: "int", min: 3, max: 40 },
      weight: WEIGHT,
    },
  },
  VacancyList: {
    description: "The filtered, sorted vacancies.",
    props: {
      title: { kind: "text" },
      layout: { kind: "enum", values: ["cards", "table", "compact"] },
      limit: { kind: "int", min: 1, max: 50 },
      fields: { kind: "enumList", values: VACANCY_FIELDS, max: VACANCY_FIELDS.length },
      weight: WEIGHT,
    },
  },
  FilterBar: {
    description: "Clickable filter chips (viewer-local, not saved).",
    props: { fields: { kind: "enumList", values: FILTER_FIELDS, max: FILTER_FIELDS.length }, weight: WEIGHT },
  },
};

/**
 * A text value: a plain string (shown as is in both languages), a binding
 * {"@path": one of DATA_PATHS}, or the catalog function
 * {"@call": "localize", "args": {"en": "...", "ru": "..."}}.
 */
export type TextValue = string | { "@path": string } | { "@call": "localize"; args: { en: string; ru: string } };

export interface A2Component {
  id: string;
  component: string;
  [prop: string]: unknown;
}

export interface Filters {
  stack?: string[];
  location?: string;
  format?: "office" | "hybrid" | "remote";
  company?: string;
  currency?: "RUB" | "EUR" | "USD";
  relocation?: boolean;
  minSalaryEUR?: number;
  query?: string;
}

export interface HostStyle {
  scheme: "light" | "dark" | "auto";
  accent: (typeof ACCENTS)[number];
  density: "comfortable" | "compact";
}

/** View state, carried in the A2UI data model under /ui. */
export interface UiState {
  filters: Filters;
  sort: "date" | "salary";
  style: HostStyle;
}

export interface Surface {
  surfaceId: string;
  components: A2Component[];
  ui: UiState;
}

export const ROOT_ID = "root";
// UAX #31 identifiers, restricted further to lowercase ASCII for readability.
const ID = /^[a-z_][a-z0-9_]{0,39}$/;
const MAX_COMPONENTS = 60;
const MAX_CHILDREN = 24;
const MAX_TEXT = 160;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const shortString = (v: unknown, max = MAX_TEXT): v is string => typeof v === "string" && v.length <= max && !CONTROL.test(v);

function checkText(v: unknown, where: string, errs: string[]): void {
  if (typeof v === "string") {
    if (!shortString(v)) errs.push(`${where}: text must be up to ${MAX_TEXT} chars`);
    return;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    errs.push(`${where}: text must be a string, {"@path"} or {"@call":"localize"}`);
    return;
  }
  const t = v as Record<string, unknown>;
  const keys = Object.keys(t);
  if ("@path" in t) {
    if (keys.length !== 1 || !(DATA_PATHS as readonly unknown[]).includes(t["@path"])) {
      errs.push(`${where}: @path must be one of ${DATA_PATHS.join(", ")}`);
    }
    return;
  }
  if (t["@call"] !== "localize" || keys.some((k) => k !== "@call" && k !== "args")) {
    errs.push(`${where}: the only function is {"@call":"localize","args":{"en","ru"}}`);
    return;
  }
  const a = t.args as Record<string, unknown> | null;
  if (!a || typeof a !== "object" || Object.keys(a).some((k) => k !== "en" && k !== "ru") || !shortString(a.en) || !shortString(a.ru)) {
    errs.push(`${where}: localize args must be {en: string, ru: string} up to ${MAX_TEXT} chars`);
  }
}

function checkUi(ui: unknown, errs: string[]): void {
  if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
    errs.push("ui must be an object");
    return;
  }
  const u = ui as Record<string, unknown>;
  for (const k of Object.keys(u)) if (!["filters", "sort", "style"].includes(k)) errs.push(`ui: unknown key ${k}`);
  if (!["date", "salary"].includes(u.sort as string)) errs.push("ui.sort must be date|salary");
  const st = u.style as Record<string, unknown> | undefined;
  if (
    !st || typeof st !== "object" ||
    Object.keys(st).some((k) => !["scheme", "accent", "density"].includes(k)) ||
    !["light", "dark", "auto"].includes(st.scheme as string) ||
    !(ACCENTS as readonly unknown[]).includes(st.accent) ||
    !["comfortable", "compact"].includes(st.density as string)
  ) {
    errs.push("ui.style must be {scheme: light|dark|auto, accent: " + ACCENTS.join("|") + ", density: comfortable|compact}");
  }
  const f = u.filters;
  if (!f || typeof f !== "object" || Array.isArray(f)) {
    errs.push("ui.filters must be an object");
    return;
  }
  for (const [k, v] of Object.entries(f)) {
    switch (k) {
      case "stack":
        if (!Array.isArray(v) || v.length > 10 || v.some((s) => !shortString(s, 40))) errs.push("ui.filters.stack must be up to 10 strings");
        break;
      case "format":
        if (!["office", "hybrid", "remote"].includes(v as string)) errs.push("ui.filters.format must be office|hybrid|remote");
        break;
      case "currency":
        if (!["RUB", "EUR", "USD"].includes(v as string)) errs.push("ui.filters.currency must be RUB|EUR|USD");
        break;
      case "relocation":
        if (typeof v !== "boolean") errs.push("ui.filters.relocation must be boolean");
        break;
      case "minSalaryEUR":
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1_000_000) errs.push("ui.filters.minSalaryEUR must be 0..1000000");
        break;
      case "location":
      case "company":
      case "query":
        if (!shortString(v, 60)) errs.push(`ui.filters.${k} must be a string up to 60 chars`);
        break;
      default:
        errs.push(`ui.filters: unknown key ${k}`);
    }
  }
}

/** Returns a list of problems; empty means the surface is safe to render and store. */
export function validateSurface(s: unknown): string[] {
  const errs: string[] = [];
  if (!s || typeof s !== "object" || Array.isArray(s)) return ["surface must be an object"];
  const surface = s as Surface;
  for (const k of Object.keys(surface)) if (!["surfaceId", "components", "ui"].includes(k)) errs.push(`surface: unknown key ${k}`);
  if (!shortString(surface.surfaceId, 64)) errs.push("surfaceId invalid");
  checkUi(surface.ui, errs);
  if (!Array.isArray(surface.components)) return [...errs, "components must be an array"];
  if (surface.components.length === 0 || surface.components.length > MAX_COMPONENTS) {
    errs.push(`components must have 1..${MAX_COMPONENTS} entries`);
  }

  const ids = new Map<string, A2Component>();
  for (const [i, c] of surface.components.entries()) {
    const where = `components[${i}]`;
    if (!c || typeof c !== "object" || typeof c.id !== "string" || !ID.test(c.id)) {
      errs.push(`${where}: id must match ${ID}`);
      continue;
    }
    if (ids.has(c.id)) errs.push(`${where}: duplicate id ${c.id}`);
    ids.set(c.id, c);
    const type = c.component;
    const spec = typeof type === "string" ? CATALOG[type] : undefined;
    if (!spec) {
      errs.push(`${where}: unknown component ${String(type)}; the catalog has ${Object.keys(CATALOG).join(", ")}`);
      continue;
    }
    for (const k of Object.keys(c)) {
      if (k !== "id" && k !== "component" && !spec.props[k]) errs.push(`${where} ${type}: unknown prop ${k}`);
    }
    for (const [name, kind] of Object.entries(spec.props)) {
      const v = c[name];
      const at = `${where} ${type}.${name}`;
      if (v === undefined) {
        if (kind.required) errs.push(`${at}: required`);
        continue;
      }
      switch (kind.kind) {
        case "text":
          checkText(v, at, errs);
          break;
        case "enum":
          if (!kind.values.includes(v as string)) errs.push(`${at}: must be one of ${kind.values.join("|")}`);
          break;
        case "int":
          if (typeof v !== "number" || !Number.isInteger(v) || v < kind.min || v > kind.max) errs.push(`${at}: integer ${kind.min}..${kind.max}`);
          break;
        case "enumList":
          if (!Array.isArray(v) || v.length === 0 || v.length > kind.max || v.some((x) => !kind.values.includes(x as string)) || new Set(v).size !== v.length) {
            errs.push(`${at}: unique list of ${kind.values.join("|")}`);
          }
          break;
        case "children":
          if (!Array.isArray(v) || v.length > MAX_CHILDREN || v.some((x) => typeof x !== "string")) errs.push(`${at}: array of up to ${MAX_CHILDREN} component ids`);
          break;
        case "ref":
          if (typeof v !== "string") errs.push(`${at}: component id`);
          break;
      }
    }
  }
  if (errs.length) return errs;

  // Tree check: root exists, every reference resolves, each node has one parent, no cycles.
  if (!ids.has(ROOT_ID)) return [`a component with id "${ROOT_ID}" is required`];
  const parent = new Map<string, string>();
  for (const c of surface.components) {
    for (const child of childIds(c)) {
      if (!ids.has(child)) errs.push(`${c.id}: child ${child} not found`);
      else if (child === ROOT_ID) errs.push(`${c.id}: root cannot be a child`);
      else if (parent.has(child)) errs.push(`${child} has two parents`);
      else parent.set(child, c.id);
    }
  }
  if (errs.length) return errs;
  const seen = new Set<string>();
  const stack = [ROOT_ID];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) return ["cycle detected"];
    seen.add(id);
    stack.push(...childIds(ids.get(id)!));
  }
  return errs;
}

export function childIds(c: A2Component): string[] {
  if (c.component === "Card") return typeof c.child === "string" ? [c.child] : [];
  return Array.isArray(c.children) ? (c.children as string[]) : [];
}

const t = (en: string, ru: string): TextValue => ({ "@call": "localize", args: { en, ru } });

export function defaultUi(): UiState {
  return { filters: {}, sort: "date", style: { scheme: "auto", accent: "indigo", density: "comfortable" } };
}

export function defaultSurface(surfaceId: string): Surface {
  return {
    surfaceId,
    ui: defaultUi(),
    components: [
      { id: "root", component: "Column", children: ["title", "kpis", "filters", "charts", "jobs"], gap: "m" },
      { id: "title", component: "Text", text: t("IT job feed, live", "IT-вакансии, в реальном времени"), variant: "h1" },
      { id: "kpis", component: "Row", children: ["k_new", "k_count", "k_salary", "k_stack"], gap: "m" },
      { id: "k_new", component: "KpiTile", metric: "newThisWeek", label: t("New this week", "Новых за неделю") },
      { id: "k_count", component: "KpiTile", metric: "count", label: t("Vacancies, 12 months", "Вакансий за 12 мес") },
      { id: "k_salary", component: "KpiTile", metric: "medianSalaryEUR", label: t("Median salary, €/mo", "Медиана, €/мес") },
      { id: "k_stack", component: "KpiTile", metric: "topStack", label: t("Top stack", "Топ стек") },
      { id: "filters", component: "FilterBar", fields: ["stack", "location", "format"] },
      { id: "charts", component: "Row", children: ["c_salary", "c_stack", "c_loc"], gap: "m" },
      { id: "c_salary", component: "Card", child: "salary_hist", title: t("Salaries, last 12 months", "Зарплаты за 12 месяцев"), weight: 2 },
      { id: "salary_hist", component: "Histogram", groupBy: "currency", bins: 8, size: "m" },
      { id: "c_stack", component: "Card", child: "stack_bar", title: t("Stack, last 12 months", "Стек за 12 месяцев"), weight: 1 },
      { id: "stack_bar", component: "BarChart", dataset: "byStack", limit: 10, orientation: "horizontal", size: "m" },
      { id: "c_loc", component: "Card", child: "loc_bar", title: t("Countries, last 12 months", "Страны за 12 месяцев"), weight: 1 },
      { id: "loc_bar", component: "BarChart", dataset: "byLocation", limit: 8, orientation: "horizontal", size: "m" },
      {
        id: "jobs",
        component: "VacancyList",
        title: t("Vacancies", "Вакансии"),
        layout: "cards",
        limit: 24,
        fields: ["company", "salary", "location", "format", "stack", "english"],
      },
    ],
  };
}

/** One line per component, for model prompts and tool descriptions. */
export function catalogList(): string {
  const lines: string[] = [];
  for (const [name, spec] of Object.entries(CATALOG)) {
    const props = Object.entries(spec.props)
      .map(([p, k]) => {
        const req = k.required ? " (required)" : "";
        switch (k.kind) {
          case "enum":
          case "enumList":
            return `${p}${req}: ${k.kind === "enumList" ? "list of " : ""}${k.values.join("|")}`;
          case "int":
            return `${p}${req}: integer ${k.min}..${k.max}`;
          case "children":
            return `${p}${req}: array of component ids`;
          case "ref":
            return `${p}${req}: component id`;
          case "text":
            return `${p}${req}: text value`;
        }
      })
      .join("; ");
    lines.push(`- ${name}: ${spec.description}${props ? " Props: " + props : ""}`);
  }
  return lines.join("\n");
}

/** Catalog plus value vocabulary, for an MCP tool description. */
export function catalogSummary(): string {
  return [
    `Component catalog ${CATALOG_ID} (closed):`,
    catalogList(),
    `Text value: a string, {"@call":"localize","args":{"en":"...","ru":"..."}} or {"@path": ${DATA_PATHS.join("|")}}.`,
    `Datasets: ${DATASETS.join(", ")} (byLocation groups by country, byCity by city). Metrics: ${METRICS.join(", ")}.`,
    `Vacancy fields: ${VACANCY_FIELDS.join(", ")}. FilterBar fields: ${FILTER_FIELDS.join(", ")}.`,
    "ui.filters keys: stack (string list), location, format (office|hybrid|remote), company, currency (RUB|EUR|USD), relocation (boolean), minSalaryEUR (number), query.",
  ].join("\n");
}

// ---- A2UI v1.0 messages ------------------------------------------------------

export interface FeedData {
  feed: { source: string; status: string; fetchedAt: string | null; otherPosts: Record<string, number> };
  vacancies: unknown[];
  fx: Record<string, number>;
  /** Lowercased place alias -> canonical name; lets the renderer match "Cyprus" to "Кипр". */
  placeAliases: Readonly<Record<string, string>>;
}

type Msg = Record<string, unknown> & { version: typeof A2UI_VERSION };

/** Full surface in one message: v1.0 createSurface with inline components and data model. */
export function createSurfaceMessage(surface: Surface, data: FeedData | null): Msg {
  return {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: surface.surfaceId,
      catalogId: CATALOG_ID,
      components: surface.components,
      dataModel: { ui: surface.ui, ...(data ?? {}) },
    },
  };
}

/**
 * Messages that move a renderer from `prev` to `next`. updateComponents only
 * adds or replaces components, so a removal recreates the surface instead of
 * leaving stale definitions in the renderer's map.
 */
export function transitionMessages(prev: Surface | null, next: Surface, data: FeedData | null): Msg[] {
  const id = next.surfaceId;
  if (!prev || prev.surfaceId !== id) return [createSurfaceMessage(next, data)];
  const keep = new Set(next.components.map((c) => c.id));
  if (prev.components.some((c) => !keep.has(c.id))) {
    return [{ version: A2UI_VERSION, deleteSurface: { surfaceId: id } }, createSurfaceMessage(next, data)];
  }
  return [
    { version: A2UI_VERSION, updateComponents: { surfaceId: id, components: next.components } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId: id, path: "/ui", value: next.ui } },
  ];
}

/** Feed refresh: replaces the feed parts of the data model, leaves /ui alone. */
export function feedMessages(surfaceId: string, data: FeedData): Msg[] {
  return [
    { version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/feed", value: data.feed } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/vacancies", value: data.vacancies } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/fx", value: data.fx } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId, path: "/placeAliases", value: data.placeAliases } },
  ];
}

// ---- Catalog document (served at CATALOG_ID) --------------------------------

function propSchema(k: PropKind): Record<string, unknown> {
  const d = k.description ? { description: k.description } : {};
  switch (k.kind) {
    case "text":
      return { ...d, $ref: "#/$defs/TextValue" };
    case "enum":
      return { ...d, type: "string", enum: k.values };
    case "int":
      return { ...d, type: "integer", minimum: k.min, maximum: k.max };
    case "enumList":
      return { ...d, type: "array", items: { type: "string", enum: k.values }, uniqueItems: true, minItems: 1, maxItems: k.max };
    case "children":
      return { ...d, type: "array", items: { $ref: "common_types.json#/$defs/ComponentId" }, maxItems: MAX_CHILDREN };
    case "ref":
      return { ...d, $ref: "common_types.json#/$defs/Child" };
  }
}

/** The catalog as a v1.0 catalog.json document, for agents and inspectors. */
export function catalogDocument(): Record<string, unknown> {
  const components: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(CATALOG)) {
    const props: Record<string, unknown> = { component: { const: name } };
    for (const [p, k] of Object.entries(spec.props)) props[p] = propSchema(k);
    components[name] = {
      type: "object",
      description: spec.description,
      properties: props,
      required: ["component", ...Object.entries(spec.props).filter(([, k]) => k.required).map(([p]) => p)],
      additionalProperties: false,
    };
  }
  const str = { type: "string", maxLength: MAX_TEXT };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: CATALOG_ID,
    protocolVersion: A2UI_VERSION,
    title: "IT job feed dashboard",
    description: "Read-only dashboard components over a parsed job feed. No inputs, links, images or HTML.",
    catalogId: CATALOG_ID,
    instructions:
      "Compose a dashboard from these components. Every component needs a unique UAX #31 id; one has id root. " +
      "Give new titles in both languages with localize. View state (filters, sort, host style) is data model /ui, not components.",
    components,
    functions: {
      localize: {
        type: "object",
        description: "Bilingual text; the renderer picks the viewer's language.",
        returnType: "string",
        allowedCallers: "rendererOnly",
        properties: {
          "@call": { const: "localize" },
          args: { type: "object", properties: { en: str, ru: str }, required: ["en", "ru"], additionalProperties: false },
        },
        required: ["@call", "args"],
        unevaluatedProperties: false,
      },
    },
    $defs: {
      anyComponent: {
        oneOf: Object.keys(CATALOG).map((n) => ({ $ref: `#/components/${n}` })),
        discriminator: { propertyName: "component" },
      },
      anyFunction: { oneOf: [{ $ref: "#/functions/localize" }] },
      TextValue: {
        description: `A string, a binding to ${DATA_PATHS.join(", ")}, or a localize call.`,
        oneOf: [
          str,
          { type: "object", properties: { "@path": { type: "string", enum: DATA_PATHS } }, required: ["@path"], additionalProperties: false },
          { $ref: "common_types.json#/$defs/FunctionCall", description: "Only localize is accepted." },
        ],
      },
    },
  };
}
