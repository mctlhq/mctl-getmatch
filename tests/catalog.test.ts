import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToRendererMessageSchema } from "@a2ui/web_core/v1_0";
import {
  CATALOG_ID, catalogDocument, createSurfaceMessage, defaultSurface, feedMessages, transitionMessages, validateSurface, type Surface,
} from "../src/a2ui/catalog.ts";
import { runCommand } from "../src/edit/commands.ts";
import { feedData } from "../src/feed/data.ts";
import { FeedStore } from "../src/feed/store.ts";
import { fixturePosts, ScriptedSource } from "./helpers.ts";

const clone = (s: Surface) => structuredClone(s) as Surface & Record<string, unknown>;

test("the default surface is valid", () => {
  assert.deepEqual(validateSurface(defaultSurface("main")), []);
});

test("the validator rejects what A2UI v1.0 does not allow", () => {
  const withTheme = clone(defaultSurface("main"));
  (withTheme as Record<string, unknown>).theme = { primaryColor: "#000" };
  assert.notDeepEqual(validateSurface(withTheme), []);

  const hyphen = clone(defaultSurface("main"));
  hyphen.components.find((c) => c.id === "title")!.id = "page-title";
  assert.notDeepEqual(validateSurface(hyphen), []);

  const v08 = { surfaceUpdate: { surfaceId: "main", components: [] } };
  assert.notDeepEqual(validateSurface(v08), []);

  const unknown = clone(defaultSurface("main"));
  unknown.components.push({ id: "x", component: "Iframe", src: "https://evil.example" });
  assert.notDeepEqual(validateSurface(unknown), []);

  const html = clone(defaultSurface("main"));
  html.components.find((c) => c.id === "title")!.text = { "@call": "eval", args: { code: "1" } };
  assert.notDeepEqual(validateSurface(html), []);

  const cycle = clone(defaultSurface("main"));
  const kpis = cycle.components.find((c) => c.id === "kpis")!;
  (kpis.children as string[]).push("root");
  assert.notDeepEqual(validateSurface(cycle), []);

  const noRoot = clone(defaultSurface("main"));
  noRoot.components = noRoot.components.filter((c) => c.id !== "root");
  assert.notDeepEqual(validateSurface(noRoot), []);
});

test("every message we emit is valid A2UI v1.0 per @a2ui/web_core", async () => {
  const store = new FeedStore(new ScriptedSource([fixturePosts()]), "@g_jobbot", 1);
  await store.refresh();
  const data = feedData(store.get());
  const a = defaultSurface("main");
  const filtered = runCommand("/filter stack:Go", a, { isAdmin: false });
  assert.equal(filtered.kind, "surface");
  const hidden = runCommand("/hide c_loc", a, { isAdmin: false });
  assert.equal(hidden.kind, "surface");
  const msgs = [
    createSurfaceMessage(a, data),
    ...transitionMessages(a, (filtered as { surface: Surface }).surface, data),
    ...transitionMessages(a, (hidden as { surface: Surface }).surface, data),
    ...feedMessages("main", data),
  ];
  assert.ok(msgs.some((m) => "deleteSurface" in m), "removing a component recreates the surface");
  for (const m of msgs) {
    const r = AgentToRendererMessageSchema.safeParse(m);
    assert.ok(r.success, JSON.stringify(r.error?.issues?.slice(0, 3)));
  }
});

test("the published catalog follows the v1.0 catalog layout", () => {
  const doc = catalogDocument();
  const allowed = new Set(["$schema", "$id", "protocolVersion", "title", "description", "catalogId", "instructions", "metadata", "components", "functions", "$defs"]);
  for (const k of Object.keys(doc)) assert.ok(allowed.has(k), `unexpected key ${k}`);
  assert.equal(doc.$id, CATALOG_ID);
  const defs = doc.$defs as Record<string, unknown>;
  assert.ok(defs.anyComponent && defs.anyFunction);
});
