import assert from "node:assert/strict";
import { HOLD_CONFIRM_MS, isCompletedHold } from "./ui-motion.tsx";
assert.equal(isCompletedHold(100, 100 + HOLD_CONFIRM_MS - 1, true), false);
assert.equal(isCompletedHold(100, 100 + HOLD_CONFIRM_MS, true), true);
assert.equal(isCompletedHold(100, 100 + HOLD_CONFIRM_MS * 2, false), false);
assert.equal(isCompletedHold(Number.NaN, 1000, true), false);
assert.equal(isCompletedHold(1100, 100, true), false);
console.log("Hold confirmation timing and cancellation passed");
