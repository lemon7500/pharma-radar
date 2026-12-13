import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "cheerio";
import { createElement, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { runnerImport } from "vite";

test("theme controls do not invite clicks or claim a preference before hydration", async () => {
  const file = fileURLToPath(new URL("../apps/web/app/components/shell/ThemeSwitch.tsx", import.meta.url));
  const { module: { ThemeSwitch } } = await runnerImport<{ ThemeSwitch: ComponentType<{ className?: string }> }>(file);
  const $ = load(renderToString(createElement(ThemeSwitch, { className: "phone-width" })));
  assert.equal($("button, [role=radio], [aria-checked], [tabindex]").length, 0);
  assert.match($(".phone-width[role=status]").text(), /外观/);
});
