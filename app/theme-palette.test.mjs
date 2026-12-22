import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const route = readFileSync(new URL("./routes/app.campaigns.tsx", import.meta.url), "utf8");
const palette = selector => {
  const start = css.indexOf(selector + " {");
  assert.ok(start >= 0, "Missing theme " + selector);
  const block = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...block.matchAll(/(--bc-[a-z-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(m => [m[1].slice(5), m[2]]));
};
function luminance(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const channels = [1,3,5].map(i => parseInt(hex.slice(i,i+2),16)/255)
    .map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4);
  return channels[0]*.2126 + channels[1]*.7152 + channels[2]*.0722;
}
for(const selector of [":root", ':root[data-theme="dark"]']) {
  const tokens=palette(selector);
  for(const [foreground, background] of [
    ["text","surface"], ["heading","surface"], ["muted","surface"], ["text","bg"],
    ["placeholder","surface"], ["primary-contrast","primary"], ["success","success-bg"],
    ["danger","danger-bg"], ["danger-contrast","danger-solid"], ["disabled-text","disabled-bg"],
    ["link","surface"]
  ]) {
    const a=luminance(tokens[foreground]), b=luminance(tokens[background]);
    assert.ok((Math.max(a,b)+.05)/(Math.min(a,b)+.05) >= 4.5,
      selector + " contrast: " + foreground + " on " + background);
  }
}
const ui = route.slice(route.indexOf("  const style = {padding:10"));
assert.ok(ui.length > 1000);
assert.doesNotMatch(ui, /(?:background|color)\s*:\s*["'](?:white|black|#[0-9a-f]{3,8})["']/i,
  "Campaign UI must use semantic color tokens.");

// Ensure every modernized route adheres to the unified design system
for (const routeFile of [
  "./routes/app._index.tsx",
  "./routes/app.campaigns.tsx",
  "./routes/app.automations.tsx",
  "./routes/app.abandoned-checkouts.tsx",
  "./routes/app.inbox.tsx",
  "./routes/app.logs.tsx",
  "./routes/app.settings.tsx",
]) {
  const src = readFileSync(new URL(routeFile, import.meta.url), "utf8");
  assert.ok(src.includes('inlineSize="large"'), `${routeFile} uses large embedded width`);
  if (/<(select|textarea)\b/.test(src) || /<input\b(?![^>]*type="hidden")/.test(src)) {
    assert.ok(src.includes("bc-input"), `${routeFile} applies shared .bc-input styling`);
  }
}
assert.ok(css.includes(".bc-table-wrap thead th"), "Unified sticky table header styling exists");
console.log("Light/dark palette contrast, 7-route design-system contracts, and campaign semantic-color regressions passed");
