import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSurface, validateSurface, type Surface } from "../src/a2ui/catalog.ts";
import { runCommand } from "../src/edit/commands.ts";

const s = () => defaultSurface("main");
const surf = (r: ReturnType<typeof runCommand>): Surface => {
  assert.equal(r.kind, "surface", JSON.stringify(r));
  return (r as { surface: Surface }).surface;
};

test("slash commands produce valid surfaces", () => {
  for (const cmd of ["/filter stack:Go", "/filter location:Berlin format:remote", "/sort salary", "/theme dark", "/theme auto", "/accent teal", "/density compact", "/layout table", "/hide c_stack"]) {
    assert.deepEqual(validateSurface(surf(runCommand(cmd, s(), { isAdmin: false }))), [], cmd);
  }
});

test("filters and style land in ui, not in a theme property", () => {
  const a = surf(runCommand("/filter stack:Go", s(), { isAdmin: false }));
  assert.deepEqual(a.ui.filters.stack, ["Go"]);
  const b = surf(runCommand("/theme dark", s(), { isAdmin: false }));
  assert.equal(b.ui.style.scheme, "dark");
  assert.ok(!("theme" in b));
});

test("/hide removes the subtree and its now empty card", () => {
  const out = surf(runCommand("/hide stack_bar", s(), { isAdmin: false }));
  assert.ok(!out.components.some((c) => c.id === "stack_bar" || c.id === "c_stack"));
  assert.equal(runCommand("/hide root", s(), { isAdmin: false }).kind, "error");
});

test("/share is admin only; bad input is an error", () => {
  assert.equal(runCommand("/share", s(), { isAdmin: false }).kind, "error");
  assert.equal(runCommand("/share", s(), { isAdmin: true }).kind, "share");
  assert.equal(runCommand("/theme purple", s(), { isAdmin: false }).kind, "error");
  assert.equal(runCommand("/nope", s(), { isAdmin: false }).kind, "error");
});
