import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

/** Runs the view script against a stub DOM and a stub host. */
function load(language: string) {
  const handlers: Record<string, (ev: any) => void> = {};
  const elements: Record<string, any> = {};
  const el = (id: string) =>
    (elements[id] ??= {
      textContent: "", hidden: false, childElementCount: 0,
      classList: { toggle() {} }, replaceChildren() {}, appendChild() {},
      addEventListener: (type: string, fn: (ev: any) => void) => { handlers[`${id}:${type}`] = fn; },
    });
  const root = { dataset: {} as Record<string, string>, lang: "en", style: { setProperty() {} }, scrollWidth: 0 };
  const parent = { postMessage() {} };
  const ctx: Record<string, any> = {
    document: { getElementById: el, documentElement: root, body: { getBoundingClientRect: () => ({ height: 0 }) } },
    navigator: { language },
    GmA2UI: { create: () => ({ setLang() {}, reset() {}, process() {} }) },
    ResizeObserver: class { observe() {} },
    getComputedStyle: () => ({}),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    parent,
    addEventListener: (type: string, fn: (ev: any) => void) => { handlers[`window:${type}`] = fn; },
  };
  ctx.window = ctx;
  runInNewContext(readFileSync(new URL("../web/mcp-app.js", import.meta.url), "utf8"), ctx);
  const host = (locale: string) =>
    handlers["window:message"]!({ source: parent, data: { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { locale } } });
  return { root, host, toggle: () => handlers["lang:click"]!({}), button: () => el("lang").textContent as string };
}

test("the MCP view marks its language on the root, which shows the matching static text", () => {
  const ru = load("ru-RU");
  assert.equal(ru.root.dataset.lang, "ru");
  assert.equal(ru.root.lang, "ru");
  assert.equal(ru.button(), "EN");

  const view = load("en-US");
  assert.equal(view.root.dataset.lang, "en");
  view.toggle();
  assert.equal(view.root.dataset.lang, "ru");
  view.toggle();
  assert.equal(view.root.dataset.lang, "en");
  view.host("ru");
  assert.equal(view.root.dataset.lang, "ru", "the host's locale wins");
});
