import { test } from "node:test";
import assert from "node:assert/strict";
import { loadDailyMonth, updatedIndex, updateMonth } from "../app/features/report/archive-month.ts";

const month = "2026-11";
const old = [
  { key: "2026-12-01", title: "December" },
  { key: "2026-11-21", title: "Removed", count: 2, hasPublicItems: true },
  { key: "2026-11-08", title: "Old" },
  { key: "2026-10-03" },
];

test("each opening revalidates the month, including a cached or null title", async (t) => {
  const signal = new AbortController().signal;
  const entries = [{ key: "2026-11-08", title: null, count: 1 }];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    assert.equal(path, "/api/site/reports/daily/months/2026-11");
    assert.equal(init.cache, "no-cache");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    return Response.json({ items: ++calls === 1 ? old.slice(1, 3) : entries });
  });
  const first = updateMonth(old, {}, month, await loadDailyMonth(month, signal));
  assert.equal(updatedIndex(old, first)[1]?.title, "Removed");
  const pending = updateMonth(old, first, month, "loading");
  assert.deepEqual(updatedIndex(old, pending).slice(1, 3), [{ key: "2026-11-21" }, { key: "2026-11-08" }]);
  const second = updateMonth(old, pending, month, await loadDailyMonth(month, signal));
  assert.equal(calls, 2);
  assert.deepEqual(updatedIndex(old, second), [old[0], { ...entries[0], hasPublicItems: undefined }, old[3]]);
});

test("replacement preserves neighbouring months, including concurrent updates and an empty month", () => {
  assert.equal(updatedIndex(old, {}), old);
  const october = [{ key: "2026-10-03", title: "October" }];
  const before = updateMonth(old, {}, "2026-10", october);
  const removed = updateMonth(old, before, month, []);
  assert.deepEqual(updatedIndex(old, removed), [old[0], ...october]);
  const additions = [{ key: "2026-11-30", title: "New" }, { key: "2026-11-08", title: "Updated" }];
  const after = updateMonth(old, removed, month, additions);
  assert.deepEqual(updatedIndex(old, after), [old[0], ...additions, ...october]);
  for (const state of ["loading", "failed", "cancelled"] as const) {
    const masked = updateMonth(old, after, month, state);
    assert.deepEqual(updatedIndex(old, masked), [old[0], { key: "2026-11-30" }, { key: "2026-11-08" }, ...october]);
  }
  assert.equal(old[1]?.title, "Removed");
});

test("reject bad responses without partially displaying foreign, duplicate or invalid dates", async (t) => {
  const day = "2026-11-08";
  const valid = { key: day, title: "OK" };
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: payload }));
  for (payload of [null, {}, "bad", [null], [valid, valid], [valid, { ...valid, key: "2026-11-09" }], [valid, { ...valid, key: "2026-10-01" }],
    [{ ...valid, key: "2026-11-31" }], [{ ...valid, key: day + "/more" }], [{ key: day }],
    [{ ...valid, title: {} }], [{ ...valid, count: -1 }], [{ ...valid, hasPublicItems: "true" }]]) {
    await assert.rejects(loadDailyMonth(month, new AbortController().signal), /Invalid/);
  }
  payload = [];
  assert.deepEqual(await loadDailyMonth(month, new AbortController().signal), []);
});

test("a failed month request stays retryable and forwards cancellation", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return new Response(null, { status: 503 });
  });
  await assert.rejects(loadDailyMonth(month, controller.signal), /unavailable/);
  controller.abort();
  await assert.rejects(loadDailyMonth(month, controller.signal), (reason) => reason === controller.signal.reason);
});

test("cancelling during body decoding keeps late titles out of the archive", async (t) => {
  const outer = new AbortController();
  t.mock.method(globalThis, "fetch", async (_: string, init: RequestInit) => ({
    ok: true,
    json: async () => {
      outer.abort();
      assert.equal(init.signal?.aborted, true);
      return { items: old.slice(1, 3) };
    },
  }));
  await assert.rejects(loadDailyMonth(month, outer.signal), (reason) => reason === outer.signal.reason);
});
