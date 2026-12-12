// Unit tests for the settings limits. Run with: npm test
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS, SETTING_LIMITS, checkSettingValue } from "../../src/server/constants.js";

describe("setting limits", () => {
  it("cover every default setting, and every default is allowed", () => {
    assert.deepEqual(Object.keys(SETTING_LIMITS).sort(), Object.keys(DEFAULT_SETTINGS).sort());
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) assert.equal(checkSettingValue(key, value), null, key);
  });
  it("keep at least a year of audit history", () => {
    assert.ok(checkSettingValue("retention.audit_days", 0));
    assert.ok(checkSettingValue("retention.audit_days", 364));
    assert.equal(checkSettingValue("retention.audit_days", 365), null);
  });
  it("reject wrong types, fractions, out-of-range numbers and NaN", () => {
    assert.ok(checkSettingValue("security.session_hours", "8"));
    assert.ok(checkSettingValue("security.session_hours", 0));
    assert.ok(checkSettingValue("security.session_hours", 25));
    assert.ok(checkSettingValue("workflow.max_attempts", 1.5));
    assert.ok(checkSettingValue("workflow.min_confidence", Number.NaN));
    assert.ok(checkSettingValue("workflow.min_confidence", -0.1));
  });
  it("require a non-empty list of known transfer approvals without repeats", () => {
    assert.ok(checkSettingValue("transfer.required_approvals", []));
    assert.ok(checkSettingValue("transfer.required_approvals", ["SOMEONE"]));
    assert.ok(checkSettingValue("transfer.required_approvals", ["SENDING_UNIT", "SENDING_UNIT"]));
    assert.equal(checkSettingValue("transfer.required_approvals", ["RECEIVING_UNIT"]), null);
  });
  it("only let four-eyes be turned off in demo mode", () => {
    assert.ok(checkSettingValue("workflow.four_eyes", false));
    assert.equal(checkSettingValue("workflow.four_eyes", false, { isDemo: true }), null);
    assert.equal(checkSettingValue("workflow.four_eyes", true), null);
  });
  it("reject unknown keys and providers", () => {
    assert.ok(checkSettingValue("nope", 1));
    assert.ok(checkSettingValue("agent.llm_provider", "other"));
  });
});
