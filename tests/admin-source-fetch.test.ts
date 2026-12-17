import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceFetch, type FetchEvidence } from "../packages/backend/src/admin/source-fetch.ts";

const evidence: FetchEvidence = {
  status: "ok", started: new Date(1000), finished: new Date(2000), matches_source: true,
  valid_time: true, budget_wait: false, found: 15, added: 3, progress: "normal",
};

test("the overview projects only validated fields and leaves incomplete attempts uncounted", () => {
  assert.equal(sourceFetch(null), null);
  const extra = { ...evidence, error: "hidden", cursor: "hidden", detail: { query: "hidden" } };
  assert.deepEqual(sourceFetch(extra), {
    state: "ok", startedAt: evidence.started.toISOString(), finishedAt: evidence.finished!.toISOString(),
    counts: { found: 15, added: 3 }, pending: false,
  });
  for (const [fields, state] of [
    [{ started: new Date(NaN) }, "unverified"],
    [{ finished: new Date(NaN) }, "unverified"],
    [{ status: "running", finished: null }, "unfinished"],
    [{ status: "failed" }, "failed"],
    [{ status: "failed", budget_wait: true }, "budget"],
    [{ status: "skipped", budget_wait: true }, "budget"],
    [{ status: "skipped" }, "skipped"],
    [{ matches_source: false }, "unverified"],
    [{ matches_source: null }, "unverified"],
    [{ valid_time: false }, "unverified"],
    [{ status: "running" }, "unverified"],
    [{ finished: null }, "unverified"],
    [{ status: "failed", matches_source: false }, "unverified"],
    [{ status: "failed", progress: "partial", found: 16 }, "unverified"],
    [{ progress: "partial" }, "unverified"],
    [{ progress: "invalid" }, "unverified"],
    [{ found: 2 }, "unverified"],
    [{ added: -1 }, "unverified"],
  ] as const) {
    const run = sourceFetch({ ...extra, ...fields });
    assert.equal(run?.state, state);
    assert.ok(run && !("counts" in run) && !JSON.stringify(run).includes("hidden"));
  }
});
