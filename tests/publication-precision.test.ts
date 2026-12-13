import "./setup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSourcePublishedAt, sourcePublicationTime } from "@aihot/backend/editorial/publication-time";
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
