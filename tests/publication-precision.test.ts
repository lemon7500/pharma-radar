import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { editorialPublicationTime, parseSourcePublishedAt, sourcePublicationTime, storedSourcePublicationTime } from "@aihot/backend/editorial/publication-time";
import { europePmcBibliography, normalizeBibliography } from "@aihot/backend/research/profile";
import { jsonListCandidates } from "@aihot/backend/sources/json-list";
import { publicationTime } from "@aihot/contracts/publication-time";

const now = new Date("2026-12-15T01:00:00Z");
const incomplete = [
  "2024", "2024Z", "2024-02", "2024/2", "2024.02", "2024-02-", "2024/02/", "2024 08:15",
  "Feb 2024", "2024 Feb", "29 Feb", "Feb 2024 08:15 GMT", "2024-02T08:15:00Z", "2024-02 08:15:00 +0800",
  "2023-02-29Z", "2023-02-29t03:04:05z", "Fri, 31 Feb 2024 03:04:05 GMT",
  "2024-02-29garbage", "2024-02-29T", "2024-02-29T29:71:00Z", "2024-02-29T03:04:05+34:56",
];

test("missing days and calendar rollover do not enter source publication timestamps", () => {
  for (const value of incomplete) assert.equal(parseSourcePublishedAt(value), null, value);
  assert.equal(parseSourcePublishedAt(2024), null);
  assert.equal(sourcePublicationTime("2024-02T08:15:00Z", new Date("2024-02-01T08:15:00Z")), null);
});

test("a date prefix alone cannot turn malformed upstream metadata into a bibliographic day", () => {
  for (const value of incomplete) {
    assert.equal(normalizeBibliography({ publishedDate: value }).publishedDate, null, value);
    assert.equal(europePmcBibliography({ firstPublicationDate: value }).publishedDate, null, value);
  }
  for (const day of ["2024-02-29", " 2024-02-29 ", "2024-02-29T23:35:18.280Z", "2024-02-29 18:30:00-0700"]) {
    assert.equal(normalizeBibliography({ publishedDate: day }).publishedDate, "2024-02-29");
  }
});

test("untrusted partial clocks never create a day on public surfaces or override verified dates", () => {
  for (const value of incomplete) {
    assert.deepEqual(publicationTime({ publishedAt: value, sourcePrecision: "time" }, now),
      { date: null, time: null, precision: "unknown" }, value);
    assert.deepEqual(publicationTime({ publishedAt: value, sourcePrecision: "time", publishedDate: "2024-02-01" }, now),
      { date: "2024-02-01", time: null, precision: "day" }, value);
  }
});

test("partial dates still allow indexing without invented article or arrival days", () => {
  const source = { config: {
    url: "https://www.ebi.ac.uk/europepmc/webservices/rest/search", titlePaths: ["title"],
    urlTemplate: "https://example.org/{id}", publishedAtPath: "firstPublicationDate",
  } } as never;
  const rows = jsonListCandidates(source, incomplete.map((date, i) => ({
    id: i, title: "Date fixture", firstPublicationDate: date, firstIndexDate: "2024-03-01",
  })));
  assert.equal(rows.length, incomplete.length);
  for (const item of rows) {
    assert.equal(item.publishedAt, null);
    assert.equal(item.bibliography?.publishedDate, null);
    assert.equal((item.raw as { publicationTime: unknown }).publicationTime, null);
  }
});

test("complete source dates, explicit units and time zones retain their precision", () => {
  const day = "2024-02-29";
  for (const input of [day, "2024/02/29", "2024.02.29", "2024-2-9", "29 Feb 2024", "February 29, 2024"]) {
    assert.ok(parseSourcePublishedAt(input), input);
  }
  for (const value of ["Thu, 29 Feb 2024 03:04:05 GMT", "29 Feb 2024 11:04:05 +0800", "2024-02-29T03:04:05Z"]) {
    const instant = parseSourcePublishedAt(value);
    assert.equal(instant?.toISOString(), "2024-02-29T03:04:05.000Z");
    assert.equal(sourcePublicationTime(value, instant)?.precision, "time");
  }
  assert.equal(parseSourcePublishedAt(20240229, "yyyymmdd")?.toISOString().slice(0, 10), day);
  assert.equal(parseSourcePublishedAt(0, "epoch_ms")?.getTime(), 0);
  assert.equal(parseSourcePublishedAt(2024, "epoch_s")?.getTime(), 2024000);
  assert.deepEqual(publicationTime({ publishedAt: "2024-02-29T23:35:00Z", sourcePrecision: "time" }, now),
    { date: "2024-03-01", time: "07:35", precision: "time" });
});

test("RSS zone comments and UT retain a verified clock without accepting arbitrary suffixes", () => {
  for (const input of [
    "Thu, 29 Feb 2024 03:04:05 UT", "Thu,29 Feb 2024 03:04:05 GMT",
    "Thu, 29 Feb 2024 03:04:05 +0000 (UTC)", "Thu, 29 Feb 2024 11:04:05 +0800 (CST)",
    "Thu, 29 Feb 2024 03:04:05 GMT\r\n (UTC)", "2024-02-29 03:04:05+00",
  ]) {
    assert.equal(parseSourcePublishedAt(input)?.toISOString(), "2024-02-29T03:04:05.000Z", input);
  }
  for (const input of [
    "Thursdayish, 29 Feb 2024 03:04:05 GMT", "29 Feb 2024 (UTC)", "29 Feb 2024 03:04 (UTC)", "29 Feb 2024 03:04 GMT (UTC) text",
    "29 Feb 2024 03:04 GMT (UTC) (GMT)", "2024-02-29 03:04 +0000 (UTC)", "2024-02-29 03:04:05+34:56",
  ]) assert.equal(parseSourcePublishedAt(input), null, input);
  assert.deepEqual(publicationTime({ publishedAt: "2024-02-29", sourcePrecision: "time" }, now),
    { date: "2024-02-29", time: null, precision: "day" });
});

test("calendar days and clocks without a zone never depend on the collector's time zone", () => {
  const previous = process.env.TZ;
  try {
    for (const tz of ["UTC", "Asia/Shanghai", "America/Los_Angeles", "Pacific/Kiritimati"]) {
      process.env.TZ = tz;
      for (const raw of ["2024/02/29", "2024.2.29", "02/29/2024", "Thu, 29 Feb 2024", "February 29, 2024",
        "2024-02-29T23:35:00", "Thu, 29 Feb 2024 23:35:00", "2024/02/29 23:35", "2024-02-29T00:00"]) {
        const publishedAt = parseSourcePublishedAt(raw);
        assert.equal(publishedAt?.toISOString(), "2024-02-29T00:00:00.000Z", tz + raw);
        const proof = sourcePublicationTime(raw, publishedAt);
        assert.equal(proof?.precision, "day");
        assert.equal(editorialPublicationTime({ publishedAt, sourcePublicationTime: proof }, now), "2024-02-29");
        assert.deepEqual(publicationTime({ publishedAt: raw, sourcePrecision: "time" }, now),
          { date: "2024-02-29", time: null, precision: "day" });
      }
      assert.deepEqual(publicationTime({ publishedAt: "2024-02-29T23:35:00-07:00", sourcePrecision: "time" }, now),
        { date: "2024-03-01", time: "14:35", precision: "time" });
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
  for (const raw of ["2024-02-29T1:35", "2024-02-29T23:35:00.000?", "2024-02-29 03:35 -", "29 Feb 2024T01:00", "2024-02-29T10:30+"]) {
    assert.equal(parseSourcePublishedAt(raw), null);
  }
});

test("a verified calendar day is valid at Beijing dawn, but a real future instant stays hidden", () => {
  const dawn = new Date("2024-02-29T00:05:00+08:00");
  for (const [value, unit] of [["20240229", "yyyymmdd"], ["2024-02-29"], ["2024-02-29T23:35:00"]] as const) {
    const publishedAt = parseSourcePublishedAt(value, unit);
    const proof = sourcePublicationTime(value, publishedAt, unit);
    assert.equal(editorialPublicationTime({ publishedAt, sourcePublicationTime: proof }, dawn), "2024-02-29");
  }
  for (const raw of ["2024-03-01", "2024-02-29T00:00:00Z", "2024-02-29T00:05:00.001+08:00"]) {
    const publishedAt = parseSourcePublishedAt(raw);
    assert.equal(editorialPublicationTime({ publishedAt, sourcePublicationTime: sourcePublicationTime(raw, publishedAt) }, dawn), null);
    assert.equal(publicationTime({ publishedAt: raw, sourcePrecision: "time" }, dawn).precision, "unknown");
  }
  assert.equal(publicationTime({ publishedAt: "2024-02-29" }, dawn).date, "2024-02-29");
});

test("old UTC collectors need an exact wall-clock match to recover only the source day", () => {
  const placeholder = new Date("2024-02-29");
  for (const value of ["2024-02-29T00:00:00.123", "2024-02-29T23:35:00"]) {
    const old = { value, at: placeholder.toISOString(), precision: "time" };
    assert.equal(storedSourcePublicationTime(old, placeholder), null);
    assert.equal(storedSourcePublicationTime({ ...old, precision: "day" }, placeholder)?.precision, "day");
  }
  const publishedAt = new Date("2024-02-29T23:35:00.123Z");
  for (const value of ["Thu, 29 Feb 2024 23:35:00.123", "2024-02-29T23:35:00.123"]) {
    const old = { value, at: publishedAt.toISOString(), date: "2024-03-01", precision: "time" as const };
    const proof = storedSourcePublicationTime(old, publishedAt);
    assert.equal(proof?.date, "2024-02-29");
    assert.equal(proof?.precision, "day");
    assert.equal(editorialPublicationTime({ publishedAt, sourcePublicationTime: proof }, now), "2024-02-29");
    assert.equal(storedSourcePublicationTime({ ...old, value: "2024-02-29T23:35:00.124" }, publishedAt), null);
    assert.equal(storedSourcePublicationTime({ ...old, at: "2024-02-29T23:35:00.122Z" }, publishedAt), null);
  }
});
