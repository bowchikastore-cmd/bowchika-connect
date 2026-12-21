import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HOLD_CONFIRM_MS, isCompletedHold, MOTION_PROPS, MAGNETIC_PROPS } from "./ui-motion.tsx";

assert.equal(isCompletedHold(100, 100 + HOLD_CONFIRM_MS - 1, true), false);
assert.equal(isCompletedHold(100, 100 + HOLD_CONFIRM_MS, true), true);
assert.equal(isCompletedHold(100, 100 + HOLD_CONFIRM_MS * 2, false), false);
assert.equal(isCompletedHold(Number.NaN, 1000, true), false);
assert.equal(isCompletedHold(1100, 100, true), false);
assert.equal(typeof MOTION_PROPS.onPointerMove, "function");
assert.equal(typeof MAGNETIC_PROPS.onPointerMove, "function");

// Verify all 10 motion interactions & design system primitives exist cleanly in CSS and TSX
const css = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const masterControl = readFileSync(new URL("./AutomationMasterControl.tsx", import.meta.url), "utf8");
const appShell = readFileSync(new URL("./routes/app.tsx", import.meta.url), "utf8");

for (const selector of [
  ".bc-squash-switch",
  ".bc-hold-confirm",
  ".bc-magnetic",
  ".wa-tabs",
  ".bc-route-handoff",
  ".bc-progress-button",
  ".bc-origin-menu",
  ".bc-search-expand",
  ".bc-velocity-tilt",
  ".bc-liquid-heart",
  ".bc-toast",
  "prefers-reduced-motion: reduce",
]) {
  assert.ok(css.includes(selector), "Expected motion/design rule: " + selector);
}
assert.ok(masterControl.includes("aria-busy={masterBusy}") && masterControl.includes("aria-busy={audienceBusy}"), "AutomationMasterControl provides loading feedback on master & audience controls");
assert.ok(appShell.includes("<ToastProvider>") && appShell.includes("HeaderThemeToggle"), "Root shell wraps ToastProvider and header theme switcher");

console.log("Hold confirmation timing, 10 motion primitives, master loading feedback, and shell checks passed");
