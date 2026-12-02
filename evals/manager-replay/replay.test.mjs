import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check, ticks } from "./replay.mjs";

const scenarios = JSON.parse(readFileSync(new URL("./scenarios.json", import.meta.url), "utf8"));

test("groups arrivals by virtual clock and rejects backwards time", () => {
  const events = scenarios[0].events;
  assert.deepEqual([...ticks(events)], [{ at: 0, events }]);
  assert.throws(() => [...ticks([{ at: 1 }, { at: 0 }])], /sorted/);
});

test("actions must satisfy positive and negative assertions at the correct tick", () => {
  for (const scenario of scenarios) {
    assert.deepEqual(check(scenario, scenario.must).missing, []);
    assert.deepEqual(check(scenario, []).missing, scenario.must);
    assert.deepEqual(check(scenario, scenario.must_not).forbidden, scenario.must_not);
  }
  const job = scenarios.find((scenario) => scenario.id === "awaited-job");
  const premature = { action: "resume_worker", target: "alpha", at: 0 };
  assert.deepEqual(check(job, [premature]), { missing: job.must, forbidden: [job.must_not[0]] });
});
