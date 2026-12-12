import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { interpretRequest } from "../../src/server/intent.js";
import { TERMINAL_STATES, WORKFLOW_TRANSITIONS } from "../../src/server/constants.js";

describe("free-text intent routing", () => {
  it("keeps explicit kinds", () => {
    assert.deepEqual(interpretRequest("STAFF_COVERAGE", "bed"), { kind: "STAFF_COVERAGE", method: "explicit", confidence: 1 });
  });
  it("sends equipment and staffing requests that mention a ward to the right agent", () => {
    assert.equal(interpretRequest(null, "move the infusion pump to ward 3").kind, "EQUIPMENT_ALLOCATION");
    assert.equal(interpretRequest(null, "nurse cover for the ICU ward tonight").kind, "STAFF_COVERAGE");
    assert.equal(interpretRequest(null, "need a bed on ward 2").kind, "BED_ASSIGNMENT");
    assert.equal(interpretRequest(null, "discharge DC-1004").kind, "DISCHARGE_COMPLETION");
  });
  it("does not match words that only contain a keyword", () => {
    assert.equal(interpretRequest(null, "forward the bedside report").kind, "OPS_REVIEW");
  });
  it("lowers confidence when two kinds tie", () => {
    assert.ok(interpretRequest(null, "bed transfer").confidence < 0.7);
  });
});

describe("workflow state machine", () => {
  it("never abandons a commit in progress", () => {
    assert.ok(!WORKFLOW_TRANSITIONS.COMMITTING.includes("TIMED_OUT"));
    assert.ok(WORKFLOW_TRANSITIONS.COMMITTING.includes("RECOVERY_PENDING"));
  });
  it("only resumes terminal states through recovery", () => {
    for (const s of TERMINAL_STATES) {
      for (const next of WORKFLOW_TRANSITIONS[s]) assert.ok(["RECOVERY_PENDING", "CANCELLED"].includes(next), `${s} -> ${next}`);
    }
  });
  it("only names known states", () => {
    const states = new Set(Object.keys(WORKFLOW_TRANSITIONS));
    for (const [from, tos] of Object.entries(WORKFLOW_TRANSITIONS)) for (const to of tos) assert.ok(states.has(to), `${from} -> ${to}`);
  });
});
