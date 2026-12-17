import assert from "node:assert/strict";
import { test } from "node:test";
import { editorPublicationClock, sourcePublicationClock } from "@aihot/backend/admin/publication-clock";
import { sourcePublicationTime } from "@aihot/backend/editorial/publication-time";

const now = new Date("2025-03-01T03:00:00Z");
const row = { visibility: "public", source_mode: "editorial", published_at: null, publication_date: null };
const clock = (fields: Partial<Parameters<typeof editorPublicationClock>[0]>) =>
  editorPublicationClock({ ...row, ...fields }, now);
const sourced = (value: string) => {
  const published_at = new Date(value);
  return { published_at, source_publication_time: sourcePublicationTime(value, published_at) };
};
const boundary = sourced("2025-02-28T11:37:48-05:00");
const day = (date: string) => ({ date, time: null, precision: "day" });

test("both reader scopes expose only the verified Beijing date, minute and precision", () => {
  for (const visibility of ["public", "summary-only"]) {
    assert.deepEqual(clock({ ...boundary, visibility }), { date: "2025-03-01", time: "00:37", precision: "time" });
  }
  assert.equal(clock({ ...boundary, visibility: "withdrawn" }), null);
  assert.equal(clock({ ...boundary, visibility: "unrecognized" }), null);
  for (const source_mode of ["external", "hot_signal", "isolated", null]) {
    assert.equal(clock({ ...boundary, source_mode }), null);
  }
});

test("only a proven clock can display Beijing midnight", () => {
  const midnight = sourced("2025-02-28T16:00:00Z");
  assert.deepEqual(clock(midnight), { date: "2025-03-01", time: "00:00", precision: "time" });
  assert.deepEqual(clock({ published_at: midnight.published_at }), day("2025-03-01"));
  assert.deepEqual(clock(sourced("2025-02-28")), day("2025-02-28"));
  assert.deepEqual(clock({ publication_date: "2025-02-28" }), day("2025-02-28"));
});

test("legacy instants and unsupported or mismatched claims cannot establish a clock", () => {
  const { published_at, source_publication_time } = boundary;
  assert.deepEqual(clock({ published_at }), day("2025-03-01"));
  for (const value of ["PRIVATE_MARKER", "2025-02-28T16:38:48Z"]) {
    assert.deepEqual(clock({ published_at, source_publication_time: { ...source_publication_time, value } }), day("2025-03-01"));
  }
  const unzoned = { ...source_publication_time, value: "2025-02-28 16:37:48" };
  assert.deepEqual(clock({ published_at, source_publication_time: unzoned }), day("2025-02-28"));
});

test("a corrected date never borrows the clock of a different Beijing day", () => {
  assert.deepEqual(clock({ ...boundary, publication_date: "2025-02-28" }), day("2025-02-28"));
  assert.deepEqual(clock({ ...boundary, publication_date: "2025-03-01" }),
    { date: "2025-03-01", time: "00:37", precision: "time" });
});

test("missing, impossible or future publication values remain unknown on reader pages", () => {
  const unknown = { date: null, time: null, precision: "unknown" };
  for (const publication_date of [null, "2025-02-29", "2025-03-02"]) {
    assert.deepEqual(clock({ publication_date }), unknown);
  }
  assert.deepEqual(clock({ published_at: new Date(NaN) }), unknown);
  assert.deepEqual(sourcePublicationClock(new Date(NaN), boundary.source_publication_time, now), unknown);
  assert.deepEqual(clock(sourced("2025-03-01T03:00:01Z")), unknown);
});
