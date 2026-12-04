import { test } from "node:test";
import assert from "node:assert/strict";
import { AI_OPERATOR_SEED, validateOperators } from "../src/operators.ts";

test("seed is valid, 10 female + 10 male", () => {
  assert.deepEqual(validateOperators(AI_OPERATOR_SEED), []);
  assert.equal(AI_OPERATOR_SEED.length, 20);
  assert.equal(AI_OPERATOR_SEED.filter((o) => o.voiceGender === "female").length, 10);
  assert.equal(AI_OPERATOR_SEED.filter((o) => o.voiceGender === "male").length, 10);
});
test("every seed operator is draft with no fake SIP identity", () => {
  for (const o of AI_OPERATOR_SEED) {
    assert.equal(o.status, "draft");
    assert.equal(o.sip, null);
    assert.equal(o.aiDisclosure, true);
  }
});
test("all four roles are covered, each with both voices", () => {
  for (const role of ["general", "services", "followup", "support"] as const) {
    const g = new Set(AI_OPERATOR_SEED.filter((o) => o.role === role).map((o) => o.voiceGender));
    assert.equal(g.size, 2, role);
  }
});
test("cannot be active without real connections", () => {
  const bad = [{ ...AI_OPERATOR_SEED[0], status: "active" as const }];
  assert.ok(validateOperators(bad).some((e) => e.includes("active requires")));
});
