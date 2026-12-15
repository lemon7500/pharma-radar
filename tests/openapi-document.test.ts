import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Fastify from "fastify";
import { FEATURES } from "@aihot/industry/features";
import { registerStatic } from "../apps/api/src/routes/static.ts";
import { registerV1 } from "../apps/api/src/routes/v1.ts";

const url = "/openapi-v1.json";
const template = JSON.parse(readFileSync(new URL("../reference/public-v1.openapi.json", import.meta.url), "utf8"));

test("OpenAPI describes the public list independently of the industry", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  registerStatic(app);
  const response = await app.inject({ method: "GET", url });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().paths["/api/v1/items"].get.summary, "List recent public items");
});

test("OpenAPI lists only enabled routes and their models without dangling references", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  registerStatic(app);
  registerV1(app);
  const response = await app.inject({ method: "GET", url });
  assert.equal(response.statusCode, 200);
  const doc = response.json();
  const active = Object.keys(template.paths).filter((path) =>
    app.hasRoute({ method: "GET", url: path.replace(/\{(\w+)\}/g, ":$1") }));
  assert.deepEqual(Object.keys(doc.paths).sort(), active.sort());
  const enabled = FEATURES.codexResetMonitor;
  assert.equal(active.filter((path) => path.startsWith("/api/v1/codex-resets")).length, enabled ? 2 : 0);
  const expected = Object.keys(template.components.schemas).filter((key) => enabled || !key.startsWith("CodexReset"));
  assert.deepEqual(Object.keys(doc.components.schemas).sort(), expected.sort());
  if (enabled) assert.ok(doc.components.schemas.CodexResetsResponse);
  else assert.doesNotMatch(response.body, /CodexReset|codex-resets/i);
  for (const [, ref] of response.body.matchAll(/"\$ref"\s*:\s*"#\/([^"]+)"/g)) {
    let target = doc;
    for (const key of ref.split("/")) target = target?.[key.replaceAll("~1", "/").replaceAll("~0", "~")];
    assert.notEqual(target, undefined, ref);
  }
  assert.ok(response.headers.etag);
  const cached = await app.inject({ method: "GET", url, headers: { "if-none-match": response.headers.etag } });
  assert.equal(cached.statusCode, 304);
});
