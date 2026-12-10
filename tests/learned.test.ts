import assert from "node:assert/strict";
import { test } from "node:test";
import type { Node } from "../src/data.ts";
import { learned } from "../src/learned.ts";

const review = (round: number, start: boolean, other = true) => ({ role: "skeptic", round, output: { checks: [{ name: "Start versus duration", pass: start, note: "No logs of when episodes stop." }, { name: "Balance", pass: other, note: "" }] } }) as unknown as Node;
const learner = { role: "learner", round: 1, output: { lessons: ["Balance the groups first.", "Keep start and stop logs for episodes."] } } as unknown as Node;

test("shows the check that improved and the rule about it", () => {
  const r = learned([review(1, false), review(1, false), learner, review(2, true), review(2, true, false)]);
  assert.equal(r?.name, "Start versus duration");
  assert.deepEqual([r?.before, r?.after], [{ pass: 0, of: 2 }, { pass: 2, of: 2 }]);
  assert.equal(r?.rule, "Keep start and stop logs for episodes.");
});
test("claims nothing when the lab had one cycle or did not improve", () => {
  assert.equal(learned([]), null);
  assert.equal(learned([review(1, true)]), null);
  assert.equal(learned([review(1, false), learner, review(2, false)]), null);
});
