import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("Merch input panel has its own keyboard-accessible scroll area without changing the board", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/font-fix.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /<aside class="control-panel" tabindex="0" aria-label="Nguồn đầu vào Merch Spy">/);
  const panelRules = css.match(/#discover-view > \.control-panel \{([^}]+)\}/)[1];
  assert.match(panelRules, /overflow-y: auto/);
  assert.match(panelRules, /overscroll-behavior-y: contain/);
  assert.match(panelRules, /scrollbar-gutter: stable/);
  assert.match(panelRules, /max-height: var\(--merch-sidebar-height/);
  assert.match(css, /@media \(max-width: 760px\) \{\s*#discover-view > \.control-panel \{\s*position: static;\s*max-height: 70dvh;/);
  assert.match(app, /window.addEventListener\("scroll", queueMerchSidebarResize, \{ passive: true \}\)/);
  assert.match(app, /window.addEventListener\("resize", queueMerchSidebarResize, \{ passive: true \}\)/);
  assert.match(app, /if \(state.view !== "discover"\) return/);
  assert.match(app, /sidebar.style.setProperty\("--merch-sidebar-height"/);
});

test("include and exclude terms live inside the collapsed advanced query section", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const advanced = html.match(/<details id="query-advanced"([^>]*)>([\s\S]*?)<\/details>/);
  assert.ok(advanced);
  assert.doesNotMatch(advanced[1], /\bopen\b/);
  assert.match(advanced[2], /<summary>Mở rộng query<\/summary>/);
  for (const id of ["include", "exclude", "audience", "style", "occasion"]) {
    assert.match(advanced[2], new RegExp(`id="${id}"`));
    assert.equal([...html.matchAll(new RegExp(`id="${id}"`, "g"))].length, 1);
  }
});
