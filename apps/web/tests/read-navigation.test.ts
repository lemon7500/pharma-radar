import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = (view: string) => readFileSync(new URL("../app/" + view + ".tsx", import.meta.url), "utf8");

// Activating a title is only an intent. The loader may fail, a newer navigation
// may take over, or the user may open a different tab.
test("list, feed and saved-item links never mark a record read", () => {
  for (const view of [
    "features/research/ResearchRecord", "features/research/ResearchTimeline",
    "features/feed/FeedItem", "features/feed/DayList", "features/feed/Timeline", "routes/starred",
  ]) {
    assert.doesNotMatch(source(view), /\b(?:recordRead|markRead)\b/, view);
  }
});

test("both detail variants still save the displayed item after mount", () => {
  for (const view of ["features/research/ResearchDetail", "routes/item"]) {
    const code = source(view);
    assert.equal(code.match(/\brecordRead\(/g)?.length, 1, view);
    assert.match(code, /useEffect\(\(\) => \{[^{}]*?recordRead\(item\.id\)/, view);
  }
});
