import { test } from "node:test";
import assert from "node:assert/strict";
import { byteRange } from "../src/server.ts";

test("byteRange: plain, open-ended and suffix ranges", () => {
  assert.deepEqual(byteRange("bytes=0-1", 10), { start: 0, end: 1 });
  assert.deepEqual(byteRange("bytes=4-", 10), { start: 4, end: 9 });
  assert.deepEqual(byteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(byteRange("bytes=-30", 10), { start: 0, end: 9 });
  assert.deepEqual(byteRange("bytes=8-100", 10), { start: 8, end: 9 }, "an end past the body is clamped");
});

test("byteRange: absent or unusable headers mean the whole body", () => {
  assert.equal(byteRange(undefined, 10), null);
  assert.equal(byteRange("bytes=-", 10), null);
  assert.equal(byteRange("bytes=0-1,4-5", 10), null, "multi-range is ignored, not half-served");
  assert.equal(byteRange("items=0-1", 10), null);
  assert.equal(byteRange("bytes=5-2", 10), null);
});

test("byteRange: a range starting past the end is unsatisfiable", () => {
  assert.equal(byteRange("bytes=10-", 10), "unsatisfiable");
  assert.equal(byteRange("bytes=12-20", 10), "unsatisfiable");
  assert.equal(byteRange("bytes=-0", 10), "unsatisfiable");
});
