import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetClock, budgetTiming, type ModelBudget } from "../app/features/admin/budget.ts";

const early = "2026-12-13T12:10:31.000Z";
const late = "2026-12-13T21:30:00.000+08:00";
test("Beijing estimates distinguish nearby seconds and work across a year boundary", () => {
  assert.equal(budgetClock(early), "2026-12-13 20:10:31");
  assert.equal(budgetClock(late), "2026-12-13 21:30:00");
  assert.equal(budgetClock("2026-12-31T16:00:02Z"), "2027-01-01 00:00:02");
  assert.equal(budgetClock("invalid"), "—");
});
const slots = { minute: 7, hour: 57, day: 104 };
const reserve: NonNullable<ModelBudget["reserve"]> = {
  recentHours: 48, reserved: { minute: 0, hour: 40, day: 200 },
  backgroundCaps: { minute: 20, hour: 160, day: 300 },
  remainingBackground: { minute: 7, hour: 57, day: 0 }, blockedWindow: "day", retryAt: late,
};
const shared: ModelBudget = {
  available: false, blockedReason: "budget", blockedWindow: "minute",
  remaining: { ...slots, minute: 0 }, retryAt: early,
};

test("background reserve does not imply a blocked shared budget", () => {
  assert.deepEqual(budgetTiming({available:false, blockedReason:"background-reserve", blockedWindow:"day", retryAt:late, remaining:slots, reserve}),
    {state:"waiting", sharedBlocked:false, sharedAt:null, backgroundAt:late});
});

test("background waits for both gates when the shared minute limit lifts first", () => {
  assert.deepEqual(budgetTiming({...shared, reserve}),
    {state:"waiting", sharedBlocked:true, sharedAt:early, backgroundAt:late});
});

test("a later shared limit also applies to background work across UTC offsets", () => {
  const last = "2026-12-13T13:45:00.000Z";
  assert.deepEqual(budgetTiming({...shared, retryAt:last, reserve}),
    {state:"waiting", sharedBlocked:true, sharedAt:last, backgroundAt:last});
});

test("an unknown release time on either active gate precludes a combined estimate", () => {
  for (const bad of [null, "invalid"]) {
    assert.deepEqual(budgetTiming({...shared, reserve:{...reserve,retryAt:bad}}),
      {state:"waiting", sharedBlocked:true, sharedAt:early, backgroundAt:null});
    assert.deepEqual(budgetTiming({...shared, reserve, retryAt:bad}),
      {state:"waiting", sharedBlocked:true, sharedAt:null, backgroundAt:null});
  }
});

test("legacy shared-only budgets keep their estimate, including with no reason code", () => {
  for(const b of [shared, {...shared, blockedReason:undefined}, {...shared, reserve:{...reserve,blockedWindow:null,retryAt:null}}]){
    assert.deepEqual(budgetTiming(b), {state:"waiting", sharedBlocked:true, sharedAt:early, backgroundAt:early});
  }
});

test("stopped overrides reserve, missing limits stay unreported", () => {
  assert.deepEqual(budgetTiming({...shared, blockedWindow:"stopped", retryAt:null, reserve}), {state:"stopped"});
  assert.deepEqual(budgetTiming({available:true, remaining:null, blockedWindow:null,retryAt:null}), {state:"unreported"});
  assert.deepEqual(budgetTiming({available:true, remaining:slots, blockedWindow:null,retryAt:null}), {state:"available"});
});
