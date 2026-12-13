import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setSeoIndexed, setVisibility } from "@aihot/backend/admin/content";

const visibility = (input: unknown) => setVisibility("input-check", input as never, "test");
const seo = (input: unknown) => setSeoIndexed("input-check", input as never, "test");
const invalid = (request: Promise<unknown>) => assert.rejects(request,
  (error: Error & { statusCode?: number }) => error.statusCode === 400 && !error.message.includes("PRIVATE_MARKER"));

test("visibility and search indexing require nonblank audit reasons", async () => {
  for (const value of [null, undefined, [], "PRIVATE_MARKER"]) {
    await invalid(visibility(value));
    await invalid(seo(value));
  }
  for (const reason of [undefined, null, false, 1, {}, ["PRIVATE_MARKER"], "", "  \t"]) {
    await invalid(visibility({ visibility: "public", version: 0, reason }));
    await invalid(seo({ indexed: false, reason }));
  }
});

test("visibility accepts only a known scope and a nonnegative safe integer version", async () => {
  for (const value of [undefined, null, "", "PRIVATE_MARKER", "public ", ["public"], {}, false]) {
    await invalid(visibility({ visibility: value, version: 0, reason: "Review" }));
  }
  for (const version of [undefined, null, false, "0", -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await invalid(visibility({ visibility: "withdrawn", version, reason: "Review" }));
  }
});

test("search indexing rejects truthy or falsy substitutes for booleans", async () => {
  for (const indexed of [undefined, null, "false", "true", "PRIVATE_MARKER", 0, 1, [], {}]) {
    await invalid(seo({ indexed, reason: "Review" }));
  }
});
