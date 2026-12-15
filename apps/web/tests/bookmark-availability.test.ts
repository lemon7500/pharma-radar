import assert from "node:assert/strict";
import { test } from "node:test";
import { loadBookmarkAvailability } from "../app/lib/bookmark-availability.ts";

const longIds = (count: number) => Array.from({ length: count }, (_, i) => `item${String(i).padStart(3, "0")}${"x".repeat(73)}`);
const requestedIds = (input: string | URL | Request) => new URL(String(input), "http://localhost").searchParams.get("ids")!.split(",");

test("500 maximum-length saved IDs use ten bounded requests with at most two in flight", async () => {
  const ids = longIds(500), paths: string[] = [];
  let active = 0, peak = 0;
  const result = await loadBookmarkAvailability(ids, { fetcher: (async input => {
    paths.push(String(input)); active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 1));
    active--;
    const batch = requestedIds(input);
    assert.equal(batch.length, 50);
    assert.ok(String(input).length < 4_200, "URL fits comfortably inside the default 16 KiB HTTP header limit");
    return Response.json(Object.fromEntries(batch.map(id => [id, "public"])));
  }) as typeof fetch });
  assert.ok(paths.every(path => path.endsWith("&dates=1")));
  assert.equal(paths.length, 10); assert.equal(peak, 2);
  assert.deepEqual(Object.keys(result).sort(), ids.slice().sort());
  assert.ok(Object.values(result).every(value => value.status === "public"));
});

test("partial failures leave only confirmed states and never turn missing or invalid states into withdrawal", async () => {
  const ids = longIds(200);
  const result = await loadBookmarkAvailability(ids, { fetcher: (async input => {
    const batch = requestedIds(input), first = ids.indexOf(batch[0]!);
    if (first === 50) return new Response("busy", { status: 503 });
    if (first === 100) throw new TypeError("connection lost");
    if (first === 150) return new Response("not JSON");
    return Response.json({ [batch[0]!]: "unavailable", [batch[1]!]: "summary-only", [batch[2]!]: "public", [batch[3]!]: "bad-state", unexpected: "unavailable" });
  }) as typeof fetch });
  assert.deepEqual({ ...result }, { [ids[0]!]: {status:"unavailable"}, [ids[1]!]: {status:"summary-only"}, [ids[2]!]: {status:"public"} });
  for (const id of ids.slice(3)) assert.equal(result[id], undefined);
});

test("leaving the page cancels both active requests and schedules no later batches", async () => {
  const controller = new AbortController(), signals: AbortSignal[] = [];
  const result = loadBookmarkAvailability(longIds(500), { signal: controller.signal, fetcher: ((_input, init) => {
    const signal = init!.signal!; signals.push(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
  }) as typeof fetch });
  assert.equal(signals.length, 2);
  controller.abort();
  assert.deepEqual({ ...await result }, {});
  assert.ok(signals.every(signal => signal.aborted)); assert.equal(signals.length, 2);
});

test("each stalled request has a deadline and its unconfirmed articles stay unset", async () => {
  let aborted = false;
  const result = await loadBookmarkAvailability(longIds(1), { timeoutMs: 10, fetcher: ((_input, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => { aborted = true; reject(new DOMException("Timeout", "AbortError")); }, { once: true });
  })) as typeof fetch });
  assert.equal(aborted, true); assert.deepEqual({ ...result }, {});
});

test("current public dates replace stale saved times, including explicit unknowns, without exposing other fields", async () => {
  const day = { precision: "day", date: "2024-02-29", time: null };
  const exact = { ...day, precision: "time", time: "00:00" };
  const unknown = { precision: "unknown", date: null, time: null };
  const result = await loadBookmarkAvailability(["day", "clock", "missing", "legacy", "summary", "__proto__", "absent"], {
    fetcher: async () => Response.json({
      day: {status:"public", publicationTime:{...day, extra:"ignored"}},
      clock: {status:"public", publicationTime:exact}, missing: {status:"public", publicationTime:unknown},
      legacy: "public", summary: {status:"summary-only", publicationTime:day},
      ["__proto__"]: {status:"unavailable", publicationTime:day}, unrelated: {status:"public", publicationTime:day},
    }),
  });
  assert.deepEqual({...result}, {
    day: {status:"public", publicationTime:day}, clock: {status:"public", publicationTime:exact},
    missing: {status:"public", publicationTime:unknown}, legacy: {status:"public"},
    summary: {status:"summary-only"}, ["__proto__"]: {status:"unavailable"},
  });
});

test("invalid or future dates and clocks do not replace a saved date or negate valid status", async () => {
  const day = { precision: "day", date: "2024-01-02", time: null };
  const invalid = [null, [], {}, {...day,date:"2024-02-30"}, {...day,date:"9999-12-31"},
    {...day,time:"09:35"}, {...day,precision:"unknown"}, {...day,precision:"time",time:"24:00"}];
  const ids = longIds(invalid.length);
  const result = await loadBookmarkAvailability(ids, { fetcher:async () =>
    Response.json(Object.fromEntries(ids.map((id,i) => [id,{status:"public",publicationTime:invalid[i]}]))) });
  for (const id of ids) assert.deepEqual(result[id], {status:"public"});
});

test("a withdrawal is visible before a slower sibling finishes and only validated IDs are reported", async () => {
  const ids = longIds(51);
  const batches: unknown[] = [];
  let resume!: (r: Response) => void;
  const slow = new Promise<Response>(resolve => { resume = resolve; });
  const done = loadBookmarkAvailability(ids, {
    fetcher: async input => requestedIds(input).length === 1 ? slow : Response.json({
      [ids[0]!]: "unavailable", [ids[1]!]: "invalid", [ids[50]!]: "unavailable", other: "public",
    }),
    onBatch: batch => batches.push(batch),
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  const early = batches.slice();
  resume(Response.json({[ids[50]!]: "summary-only"}));
  const result = await done;
  assert.equal(early.length, 1);
  assert.deepEqual({...(early[0] as object)}, {[ids[0]!]: {status:"unavailable"}});
  assert.deepEqual({...(batches[1] as object)}, {[ids[50]!]: {status:"summary-only"}});
  assert.equal(batches.length, 2);
  assert.deepEqual({...result}, {[ids[0]!]: {status:"unavailable"}, [ids[50]!]: {status:"summary-only"}});
});

test("a late response after navigation cannot publish another batch or start more requests", async () => {
  const abort = new AbortController();
  const ids = longIds(112);
  const delivered: string[] = [];
  let calls = 0;
  const result = await loadBookmarkAvailability(ids, {
    signal: abort.signal,
    fetcher: async input => {
      calls++;
      return Response.json({[requestedIds(input)[0]!]: "public"});
    },
    onBatch: batch => { delivered.push(...Object.keys(batch)); abort.abort(); },
  });
  assert.equal(calls, 2);
  assert.deepEqual(delivered, [ids[0]!]);
  assert.deepEqual(Object.keys(result), delivered);
});

test("failed and empty batches leave the pending count intact and do not report a false update", async () => {
  const ids = longIds(103);
  const seen: string[] = [];
  let updates = 0;
  const result = await loadBookmarkAvailability(ids, {
    fetcher: async input => {
      const first = requestedIds(input)[0]!;
      if (first === ids[0]) return new Response(null, {status:503});
      if (first === ids[50]) return Response.json({});
      return Response.json({[first]: {status:"public", publicationTime:{precision:"unknown", date:null, time:null}}});
    },
    onBatch: batch => { updates++; seen.push(...Object.keys(batch)); },
  });
  assert.equal(updates, 1);
  assert.deepEqual(seen, [ids[100]!]);
  assert.deepEqual(result[ids[100]!]?.publicationTime, {precision:"unknown", date:null, time:null});
});
