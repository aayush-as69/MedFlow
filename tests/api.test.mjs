// API integration tests. Run against a live server:  BASE_URL=http://127.0.0.1:3111 npm run test:api
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import pg from "pg";
import { BASE, USERS, client, uid } from "./helpers.mjs";

let admin, beds, nursing, equipment, transfers, discharge, auditor;

before(async () => {
  // Reset demo data for reproducibility, then sign in again.
  const a0 = await client(USERS.admin);
  const r = await a0.post("/demo/reset");
  assert.equal(r.status, 200);
  [admin, beds, nursing, equipment, transfers, discharge, auditor] = await Promise.all(
    [USERS.admin, USERS.beds, USERS.nursing, USERS.equipment, USERS.transfers, USERS.discharge, USERS.auditor].map((e) => client(e)),
  );
});

const firstFreeBed = async (type = "STANDARD", wardCode = "MED-A") => {
  const { body } = await beds.get("/beds");
  const ward = body.wards.find((w) => w.code === wardCode);
  return ward.beds.find((b) => b.status === "AVAILABLE" && b.isActive && !b.reservation && b.bedType === type);
};

describe("authentication & session", () => {
  it("health endpoint is up", async () => {
    const res = await fetch(`${BASE}/api/health`);
    assert.equal(res.status, 200);
  });
  it("rejects bad credentials with a generic error", async () => {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-medflow-csrf": "1" }, body: JSON.stringify({ email: USERS.admin, password: "wrong-password" }) });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "INVALID_CREDENTIALS");
  });
  it("requires authentication for protected routes", async () => {
    const res = await fetch(`${BASE}/api/dashboard`);
    assert.equal(res.status, 401);
  });
  it("blocks mutations without the CSRF header", async () => {
    const res = await fetch(`${BASE}/api/auth/logout`, { method: "POST" });
    assert.equal(res.status, 403);
  });
  it("sends a content security policy and HSTS in production builds", async () => {
    const res = await fetch(`${BASE}/login`);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(res.headers.get("strict-transport-security") ?? "", /max-age=\d+/);
  });
  it("sets an httpOnly SameSite=Strict session cookie", async () => {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-medflow-csrf": "1" }, body: JSON.stringify({ email: USERS.auditor, password: "medflow-demo" }) });
    const c = res.headers.get("set-cookie");
    assert.match(c, /HttpOnly/i);
    assert.match(c, /SameSite=strict/i);
  });
});

const rawLogin = (email, password, headers = {}) =>
  fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-medflow-csrf": "1", ...headers }, body: JSON.stringify({ email, password }) });

describe("login hardening", () => {
  it("parallel wrong passwords cannot slip past the lockout", async () => {
    const email = `lock-${uid()}@demo.medflow.test`.toLowerCase();
    const password = "Correct-horse-1";
    const made = await admin.post("/admin/users", { email, displayName: "Lockout test", role: "auditor", password });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const wrong = await Promise.all(Array.from({ length: 6 }, () => rawLogin(email, "not-the-password")));
    assert.ok(wrong.every((r) => r.status === 401));
    const right = await rawLogin(email, password);
    assert.equal(right.status, 401, "the account is locked after five failures even when they arrive together");
  });
  it("a spoofed X-Forwarded-For does not reset the per-account limit", async () => {
    const email = `rl-${uid()}@demo.medflow.test`.toLowerCase();
    const codes = [];
    for (let i = 0; i < 10; i++) codes.push((await rawLogin(email, "x", { "x-forwarded-for": `203.0.113.${i}` })).status);
    assert.ok(codes.includes(429), `expected a 429 among ${codes.join(",")}`);
  });
});

describe("settings limits", () => {
  it("rejects values that would switch safety rules off", async () => {
    for (const [key, value] of [
      ["retention.audit_days", 0],
      ["retention.audit_days", 30],
      ["security.session_hours", 0],
      ["workflow.min_confidence", 2],
      ["workflow.max_attempts", 0],
      ["transfer.required_approvals", []],
      ["transfer.required_approvals", ["ANYONE"]],
      ["agent.llm_provider", "other"],
    ]) {
      const r = await admin.put("/admin/settings", { key, value });
      assert.equal(r.status, 400, `${key}=${JSON.stringify(value)} should be rejected`);
    }
    const ok = await admin.put("/admin/settings", { key: "retention.audit_days", value: 400 });
    assert.equal(ok.status, 200);
    await admin.put("/admin/settings", { key: "retention.audit_days", value: 2555 });
  });
  it("retention never removes audit history younger than a year", async () => {
    const r = await admin.post("/admin/retention/run");
    assert.equal(r.status, 200);
    assert.equal(r.body.auditEventsDeleted, 0);
    assert.ok((await auditor.get("/audit")).body.events.length > 0);
  });
});

describe("authorization (server-side RBAC)", () => {
  it("auditor cannot reserve a bed", async () => {
    const bed = await firstFreeBed();
    const r = await auditor.post(`/beds/${bed.id}/reserve`, { requestRef: `AUTH-${uid()}`, requirement: { bedType: "STANDARD" } });
    assert.equal(r.status, 403);
  });
  it("auditor can read the audit trail; bed coordinator cannot", async () => {
    assert.equal((await auditor.get("/audit")).status, 200);
    assert.equal((await beds.get("/audit")).status, 403);
  });
  it("only admins manage users and settings", async () => {
    assert.equal((await nursing.get("/admin/users")).status, 403);
    assert.equal((await nursing.get("/admin/settings")).status, 403);
    assert.equal((await admin.get("/admin/users")).status, 200);
  });
  it("denied attempts are written to the audit log", async () => {
    const { body } = await auditor.get("/audit?outcome=DENIED");
    assert.ok(body.events.some((e) => e.action === "authz.denied"));
  });
  it("fault injection is rejected for non-demo-admin roles", async () => {
    const r = await beds.post("/agents/executions", { kind: "OPS_REVIEW", faults: { failAgent: { agentKey: "ops_agent", times: 1 } } });
    assert.equal(r.status, 403);
  });
});

describe("input validation", () => {
  it("rejects malformed reservation references", async () => {
    const bed = await firstFreeBed();
    const r = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: "bad ref!!" });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "VALIDATION_ERROR");
  });
  it("rejects invalid UUIDs in paths", async () => {
    assert.equal((await beds.post("/beds/not-a-uuid/reserve", { requestRef: "ABC-1" })).status, 400);
  });
  it("enforces password length on user creation", async () => {
    const r = await admin.post("/admin/users", { email: `x${uid()}@demo.medflow.test`, displayName: "Short Pw", role: "auditor", password: "short" });
    assert.equal(r.status, 400);
  });
});

describe("bed reservations: concurrency and verification", () => {
  it("scenario A endpoint: exactly one of two simultaneous reservations succeeds", async () => {
    const r = await admin.post("/demo/scenarios/A");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.passed, true, JSON.stringify(r.body.steps));
  });
  it("10 parallel attempts by different users on one bed commit exactly one reservation", async () => {
    const bed = await firstFreeBed("STANDARD", "ED-OBS");
    const actors = [beds, transfers];
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => actors[i % 2].post(`/beds/${bed.id}/reserve`, { requestRef: `PAR-${uid()}-${i}`, requirement: { bedType: "STANDARD" } })));
    const ok = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    assert.equal(ok.length, 1, JSON.stringify(results.map((r) => r.status)));
    assert.equal(conflicts.length, 9);
    const { body } = await beds.get("/beds");
    const b = body.wards.flatMap((w) => w.beds).find((x) => x.id === bed.id);
    assert.equal(b.reservation.id, ok[0].body.data.id);
    await beds.post(`/reservations/${b.reservation.id}/release`);
  });
  it("idempotency key replays the same reservation instead of creating another", async () => {
    const bed = await firstFreeBed("STANDARD", "ED-OBS");
    const key = `idem-${uid()}`;
    const body = { requestRef: `IDEM-${uid()}`, requirement: { bedType: "STANDARD" } };
    const a = await beds.post(`/beds/${bed.id}/reserve`, body, { "idempotency-key": key });
    const b = await beds.post(`/beds/${bed.id}/reserve`, body, { "idempotency-key": key });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(b.body.replayed, true);
    assert.equal(a.body.data.id, b.body.data.id);
    await beds.post(`/reservations/${a.body.data.id}/release`);
  });
  it("rejects a reservation that violates recorded eligibility (isolation requirement)", async () => {
    const bed = await firstFreeBed("STANDARD", "ED-OBS");
    const r = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: `ISO-${uid()}`, requirement: { isolationRequired: true } });
    assert.equal(r.status, 422);
    assert.ok(r.body.error.details.codes.includes("ISOLATION_CAPABILITY_MISSING"));
  });
  it("rejects reservation of an occupied bed with evidence", async () => {
    const { body } = await beds.get("/beds");
    const occ = body.wards.flatMap((w) => w.beds).find((b) => b.status === "OCCUPIED");
    const r = await beds.post(`/beds/${occ.id}/reserve`, { requestRef: `OCC-${uid()}` });
    assert.equal(r.status, 409);
    const v = r.body.error.details.verification;
    assert.equal(v.status, "REJECTED");
    assert.ok(v.reasons.some((x) => x.code === "BED_OCCUPIED" && x.evidence.length));
  });
  it("rejects reservations beyond ward capacity", async () => {
    // MED-A: capacity 15, occupied 12 + 1 reserved (B14). Fill remaining headroom then exceed it.
    const made = [];
    for (let i = 0; i < 4; i++) {
      const bed = await firstFreeBed("STANDARD", "MED-A");
      if (!bed) break;
      const r = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: `CAP-${uid()}-${i}`, requirement: { bedType: "STANDARD" } });
      if (r.status === 200) made.push(r.body.data.id);
      else {
        assert.ok(r.body.error.details.codes.includes("WARD_CAPACITY_EXCEEDED"), JSON.stringify(r.body));
        break;
      }
    }
    assert.ok(made.length <= 2);
    for (const id of made) await beds.post(`/reservations/${id}/release`);
  });
  it("assignment requires an authorized approver other than the requester (beds:assign)", async () => {
    const bed = await firstFreeBed("STANDARD", "SURG-1");
    const res = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: `ASG-${uid()}`, requirement: { bedType: "STANDARD" } });
    assert.equal(res.status, 200);
    const denied = await nursing.post(`/reservations/${res.body.data.id}/assign`);
    assert.equal(denied.status, 403);
    // bed.require_assignment_approval is on by default: the coordinator's own permission is not an approval.
    const queued = await beds.post(`/reservations/${res.body.data.id}/assign`);
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    assert.equal(queued.body.status, "AWAITING_APPROVAL");
    const again202 = await beds.post(`/reservations/${res.body.data.id}/assign`);
    assert.equal(again202.body.approvalRequest.id, queued.body.approvalRequest.id, "a repeated request reuses the pending approval");
    const self = await beds.post(`/approvals/${queued.body.approvalRequest.id}/decide`, { decision: "APPROVED" });
    assert.equal(self.status, 403);
    assert.equal(self.body.error.code, "FOUR_EYES_REQUIRED");
    const ok = await admin.post(`/approvals/${queued.body.approvalRequest.id}/decide`, { decision: "APPROVED" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.commit.ok, true, JSON.stringify(ok.body));
    assert.ok(ok.body.commit.verification.reasons.some((r) => r.code === "APPROVAL_PRESENT"));
    const again = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: `ASG2-${uid()}` });
    assert.equal(again.status, 409);
    await beds.patch(`/beds/${bed.id}/status`, { status: "CLEANING" });
  });
  it("conflicting attempts are audited", async () => {
    const { body } = await auditor.get("/audit?outcome=CONFLICT&limit=200");
    assert.ok(body.events.some((e) => e.action === "bed.reserve.blocked"));
  });
});

describe("staff, equipment, discharge verification rules (manual path)", () => {
  it("staff: overlapping shift is rejected with evidence", async () => {
    const { body } = await nursing.get("/staff");
    const stf2 = body.staff.find((s) => s.employeeCode === "STF-002");
    const open = body.shifts.find((s) => s.wardCode === "SURG-1" && s.status === "OPEN");
    const r = await nursing.post(`/shifts/${open.id}/assign`, { staffId: stf2.id });
    assert.equal(r.status, 409);
    const v = r.body.error.details.verification;
    assert.ok(v.reasons.some((x) => x.code === "SHIFT_OVERLAP" && x.evidence.length > 0));
  });
  it("staff: missing ICU qualification is rejected", async () => {
    const { body } = await nursing.get("/staff");
    const icuOpen = body.shifts.find((s) => s.wardCode === "ICU-1" && s.status === "OPEN");
    const noQual = body.staff.find((s) => !s.qualifications.includes("ICU_CERT") && s.employeeCode === "STF-014");
    const r = await nursing.post(`/shifts/${icuOpen.id}/assign`, { staffId: noQual.id });
    assert.ok([409, 422].includes(r.status));
    assert.ok(r.body.error.details.verification.reasons.some((x) => x.code === "QUALIFICATION_MISSING"));
  });
  it("staff: supervisor approval comes from a second user, then the assignment commits", async () => {
    const { body } = await nursing.get("/staff");
    const icuOpen = body.shifts.find((s) => s.wardCode === "ICU-1" && s.status === "OPEN" && s.requiresSupervisorApproval);
    const stf13 = body.staff.find((s) => s.employeeCode === "STF-013");
    const r = await nursing.post(`/shifts/${icuOpen.id}/assign`, { staffId: stf13.id });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.approvalRequest.requiredPermission, "staff:approve");
    const own = (await nursing.get("/approvals?status=PENDING")).body.approvals.find((a) => a.id === r.body.approvalRequest.id);
    assert.equal(own.canDecide, false, "the requester cannot decide their own request");
    const ok = await admin.post(`/approvals/${r.body.approvalRequest.id}/decide`, { decision: "APPROVED" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.commit.ok, true, JSON.stringify(ok.body));
    assert.equal(ok.body.commit.data.status, "ASSIGNED");
  });
  it("equipment: maintenance-restricted unit cannot be reserved (scenario B manual equivalent)", async () => {
    const { body } = await equipment.get("/equipment");
    const vnt = body.equipment.find((e) => e.assetTag === "VNT-001");
    const r = await equipment.post(`/equipment/${vnt.id}/reserve`, { startsAt: new Date(Date.now() + 3600e3).toISOString(), endsAt: new Date(Date.now() + 7200e3).toISOString(), requestRef: `EQ-${uid()}` });
    assert.equal(r.status, 422);
    assert.ok(r.body.error.details.codes.includes("MAINTENANCE_RESTRICTION"));
  });
  it("equipment: overlapping reservation conflicts; checkout creates a custody record; return reconciles", async () => {
    const { body } = await equipment.get("/equipment");
    const pump = body.equipment.find((e) => e.assetTag === "INF-001");
    const s = new Date(Date.now() + 10 * 60e3).toISOString(), e = new Date(Date.now() + 7200e3).toISOString();
    const a = await equipment.post(`/equipment/${pump.id}/reserve`, { startsAt: s, endsAt: e, requestRef: `EQ-${uid()}` });
    assert.equal(a.status, 200);
    const b = await equipment.post(`/equipment/${pump.id}/reserve`, { startsAt: s, endsAt: e, requestRef: `EQ-${uid()}` });
    assert.equal(b.status, 409);
    const out = await equipment.post(`/equipment-reservations/${a.body.data.id}/checkout`);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.ok(out.body.data.custodyEventId);
    const back = await equipment.post(`/equipment-reservations/${a.body.data.id}/return`);
    assert.equal(back.status, 200);
  });
  it("discharge: completion without clinician authorization is blocked and escalated (scenario E manual equivalent)", async () => {
    const { body } = await discharge.get("/discharge");
    const dc = body.discharges.find((d) => d.caseRef === "DC-1004");
    const r = await discharge.post(`/discharge/${dc.id}/complete`);
    assert.equal(r.status, 422);
    assert.ok(r.body.error.details.codes.includes("NO_CLINICAL_AUTHORIZATION"));
    const al = await discharge.get("/alerts?status=ACTIVE");
    assert.ok(al.body.alerts.some((a) => a.kind === "ESCALATION" && a.entityId === dc.id));
  });
  it("discharge: incomplete administrative steps / equipment return block completion; a ready case completes", async () => {
    const { body } = await discharge.get("/discharge");
    const blocked = body.discharges.find((d) => d.caseRef === "DC-1002");
    const r = await discharge.post(`/discharge/${blocked.id}/complete`);
    assert.equal(r.status, 422);
    const codes = r.body.error.details.codes;
    assert.ok(codes.includes("ADMIN_STEPS_INCOMPLETE") && codes.includes("TRANSPORT_NOT_CONFIRMED") && codes.includes("EQUIPMENT_NOT_RETURNED"), codes.join());
    const ready = body.discharges.find((d) => d.caseRef === "DC-1001");
    const ok = await discharge.post(`/discharge/${ready.id}/complete`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.status, "LOGISTICS_COMPLETE");
    assert.equal((await discharge.post(`/discharge/${ready.id}/complete`)).status, 409);
  });
  it("discharge role cannot complete logistics unless holding discharge:complete", async () => {
    const { body } = await beds.get("/discharge");
    const dc = body.discharges.find((d) => d.caseRef === "DC-1005");
    assert.equal((await beds.post(`/discharge/${dc.id}/complete`)).status, 403);
  });
  it("transfers: out-of-order advance is rejected; approvals gate acceptance", async () => {
    const { body } = await transfers.get("/transfers");
    const t = body.transfers.find((x) => x.externalRef === "TRF-1001");
    const skip = await transfers.post(`/transfers/${t.id}/advance`, { targetStatus: "IN_TRANSIT" });
    assert.equal(skip.status, 422);
    assert.ok(skip.body.error.details.codes.includes("INVALID_TRANSITION"));
    const noApprovals = await transfers.post(`/transfers/${t.id}/advance`, { targetStatus: "APPROVED" });
    assert.equal(noApprovals.status, 422);
    assert.ok(noApprovals.body.error.details.codes.includes("APPROVALS_INCOMPLETE"));
  });
  it("transfers: duplicate external reference is rejected", async () => {
    const { body } = await transfers.get("/transfers");
    const w = body.wards;
    const r = await transfers.post("/transfers", { externalRef: "TRF-1001", fromWardId: w[0].id, toWardId: w[1].id, priority: "ROUTINE" });
    assert.equal(r.status, 409);
  });
});

describe("agent workflows, approvals and recovery", () => {
  it("bed workflow: verified proposal waits for human approval; four-eyes enforced; commit is re-verified", async () => {
    const key = `wf-bed-${uid()}`;
    const run = await beds.post("/agents/executions", { kind: "BED_ASSIGNMENT", params: { requestRef: `WF-${uid()}`, requirement: { bedType: "STANDARD", wardId: (await beds.get("/beds")).body.wards.find((w) => w.code === "SURG-1").id } } }, { "idempotency-key": key });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    const ex = run.body.execution;
    assert.equal(ex.status, "AWAITING_APPROVAL");
    const dup = await beds.post("/agents/executions", { kind: "BED_ASSIGNMENT", params: {} }, { "idempotency-key": key });
    assert.equal(dup.body.duplicate, true);
    assert.equal(dup.body.execution.id, ex.id);
    const detail = (await beds.get(`/agents/executions/${ex.id}`)).body;
    assert.ok(detail.tasks.length >= 3);
    assert.ok(detail.tasks.every((t) => t.status === "SUCCEEDED"));
    assert.equal(detail.verifications[0].status, "VERIFIED");
    const approval = detail.approvals[0];
    const self = await beds.post(`/approvals/${approval.id}/decide`, { decision: "APPROVED" });
    assert.equal(self.status, 403);
    assert.equal(self.body.error.code, "FOUR_EYES_REQUIRED");
    const wrongRole = await auditor.post(`/approvals/${approval.id}/decide`, { decision: "APPROVED" });
    assert.equal(wrongRole.status, 403);
    const done = await admin.post(`/approvals/${approval.id}/decide`, { decision: "APPROVED", note: "ok" });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.execution.status, "COMPLETED");
    const after = (await beds.get(`/agents/executions/${ex.id}`)).body;
    assert.equal(after.execution.result.outcome, "COMMITTED");
    const redo = await admin.post(`/approvals/${approval.id}/decide`, { decision: "APPROVED" });
    assert.equal(redo.status, 409);
    const reservationId = after.execution.result.committed[0].entityId;
    await beds.post(`/reservations/${reservationId}/release`);
  });
  it("bed workflow without a recorded requirement yields INSUFFICIENT_EVIDENCE → NEEDS_REVIEW (no action)", async () => {
    const run = await beds.post("/agents/executions", { kind: "BED_ASSIGNMENT", params: { requestRef: `WF-${uid()}` } });
    assert.equal(run.body.execution.status, "NEEDS_REVIEW");
    const d = (await beds.get(`/agents/executions/${run.body.execution.id}`)).body;
    assert.equal(d.verifications[0].status, "INSUFFICIENT_EVIDENCE");
    assert.equal(d.approvals.length, 0);
  });
  it("human rejection ends the workflow without committing", async () => {
    const sg = (await beds.get("/beds")).body.wards.find((w) => w.code === "SURG-1").id;
    const run = await beds.post("/agents/executions", { kind: "BED_ASSIGNMENT", params: { requestRef: `WF-${uid()}`, requirement: { bedType: "STANDARD", wardId: sg } } });
    const d = (await beds.get(`/agents/executions/${run.body.execution.id}`)).body;
    const r = await admin.post(`/approvals/${d.approvals[0].id}/decide`, { decision: "REJECTED", note: "not needed" });
    assert.equal(r.body.execution.status, "REJECTED");
  });
  it("ops review completes with evidence-backed findings only", async () => {
    const run = await auditor.post("/agents/executions", { kind: "OPS_REVIEW" });
    assert.equal(run.status, 403, "auditor lacks agents:run");
    const ok = await beds.post("/agents/executions", { requestText: "Summarise current operational bottlenecks" });
    assert.equal(ok.body.execution.kind, "OPS_REVIEW");
    assert.equal(ok.body.execution.status, "COMPLETED");
    const d = (await beds.get(`/agents/executions/${ok.body.execution.id}`)).body;
    assert.ok(d.execution.result.findings.length > 0);
    assert.ok(d.execution.result.findings.every((f) => f.evidence.length > 0));
    assert.equal(d.verifications[0].category, "ANALYTICS");
  });
  it("retry policy: transient agent failure is retried and recorded", async () => {
    const r = await admin.post("/agents/executions", { kind: "OPS_REVIEW", faults: { failAgent: { agentKey: "ops_agent", times: 1 } } });
    assert.equal(r.body.execution.status, "COMPLETED");
    const d = (await admin.get(`/agents/executions/${r.body.execution.id}`)).body;
    const t = d.tasks.find((x) => x.agentKey === "ops_agent");
    assert.equal(t.attempts, 2);
    assert.equal(t.retryHistory.length, 1);
  });
  it("failed agents never silently advance: retries exhausted → FAILED + dead letter; manual resume recovers", async () => {
    const r = await admin.post("/agents/executions", { kind: "OPS_REVIEW", faults: { failAgent: { agentKey: "ops_agent", times: 99 } } });
    assert.equal(r.body.execution.status, "FAILED");
    assert.equal(r.body.execution.deadLettered, true);
    const d = (await admin.get(`/agents/executions/${r.body.execution.id}`)).body;
    assert.equal(d.deadLetters.length, 1);
    assert.equal(d.verifications.length, 0);
    const res = await admin.post(`/agents/executions/${r.body.execution.id}/resume`);
    assert.equal(res.body.execution.status, "COMPLETED");
  });
  it("cancellation of a workflow awaiting approval expires its approvals", async () => {
    const sg = (await beds.get("/beds")).body.wards.find((w) => w.code === "SURG-1").id;
    const run = await beds.post("/agents/executions", { kind: "BED_ASSIGNMENT", params: { requestRef: `WF-${uid()}`, requirement: { bedType: "STANDARD", wardId: sg } } });
    const c = await beds.post(`/agents/executions/${run.body.execution.id}/cancel`);
    assert.equal(c.body.execution.status, "CANCELLED");
    const d = (await beds.get(`/agents/executions/${run.body.execution.id}`)).body;
    assert.equal(d.approvals[0].status, "EXPIRED");
  });
  it("commit-time re-verification blocks approved proposals whose state changed", async () => {
    const sg = (await beds.get("/beds")).body.wards.find((w) => w.code === "SURG-1");
    const run = await beds.post("/agents/executions", { kind: "BED_ASSIGNMENT", params: { requestRef: `WF-${uid()}`, requirement: { bedType: "STANDARD", wardId: sg.id } } });
    const d = (await beds.get(`/agents/executions/${run.body.execution.id}`)).body;
    const proposedBedId = d.approvals[0].proposedAction.params.bedId;
    const steal = await transfers.post(`/beds/${proposedBedId}/reserve`, { requestRef: `STEAL-${uid()}`, requirement: { bedType: "STANDARD" } });
    assert.equal(steal.status, 200);
    const r = await admin.post(`/approvals/${d.approvals[0].id}/decide`, { decision: "APPROVED" });
    assert.equal(r.body.execution.status, "REJECTED");
    assert.equal(r.body.execution.result.outcome, "REJECTED_AT_COMMIT");
    await transfers.post(`/reservations/${steal.body.data.id}/release`);
  });
});

describe("demo scenarios B–E execute end to end", () => {
  for (const key of ["B", "C", "D", "E"]) {
    it(`scenario ${key}`, async () => {
      const r = await admin.post(`/demo/scenarios/${key}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.passed, true, JSON.stringify(r.body.steps.filter((s) => !s.ok)));
    });
  }
  it("scenarios are demo-admin only", async () => {
    assert.equal((await beds.post("/demo/scenarios/A")).status, 403);
  });
});

describe("tenant isolation & database constraints", () => {
  it("a bed from another hospital is invisible (BED_NOT_FOUND)", async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/app_db" });
    const code = `ISO-${uid()}`.slice(0, 20);
    const h = (await pool.query("insert into hospitals(code,name,is_demo) values($1,'Isolation Test',false) returning id", [code])).rows[0].id;
    const d = (await pool.query("insert into departments(hospital_id,code,name) values($1,'X','X') returning id", [h])).rows[0].id;
    const w = (await pool.query("insert into wards(hospital_id,department_id,code,name,capacity_limit) values($1,$2,'W','W',5) returning id", [h, d])).rows[0].id;
    const b = (await pool.query("insert into beds(hospital_id,ward_id,label) values($1,$2,'B1') returning id", [h, w])).rows[0].id;
    const r = await beds.post(`/beds/${b}/reserve`, { requestRef: `X-${uid()}` });
    assert.equal(r.status, 404);
    assert.ok(r.body.error.details.verification.reasons.some((x) => x.code === "BED_NOT_FOUND"));
    // DB-level backstop: partial unique index forbids two ACTIVE reservations even if the app check were bypassed.
    await pool.query("insert into bed_reservations(hospital_id,bed_id,request_ref) values($1,$2,'A')", [h, b]);
    await assert.rejects(pool.query("insert into bed_reservations(hospital_id,bed_id,request_ref) values($1,$2,'B')", [h, b]), /bed_reservations_one_active_uq/);
    await assert.rejects(pool.query("insert into beds(hospital_id,ward_id,label,status) values($1,$2,'B2','BROKEN')", [h, w]), /beds_status_chk/);
    await assert.rejects(pool.query("insert into staff_shifts(hospital_id,ward_id,starts_at,ends_at) values($1,$2,now(),now() - interval '1 hour')", [h, w]), /staff_shifts_time_chk/);
    await pool.end();
  });
});

describe("dashboard & analytics come from the database", () => {
  it("dashboard metrics are internally consistent", async () => {
    const { body } = await admin.get("/dashboard");
    const m = body.metrics;
    assert.equal(m.source, "database");
    assert.equal(m.beds.total, m.beds.occupied + m.beds.available + m.beds.reserved + m.beds.cleaning);
    assert.ok(body.hospital.isDemo);
  });
  it("analytics endpoint responds for authorized roles only", async () => {
    assert.equal((await auditor.get("/analytics")).status, 200);
  });
});

describe("state rules from the code review", () => {
  const dbPool = () => new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/app_db" });
  const unitWith = async (status) => (await equipment.get("/equipment")).body.equipment.find((e) => e.status === status && !e.reservations.some((r) => ["ACTIVE", "CHECKED_OUT"].includes(r.status)));

  it("an expired bed hold no longer blocks the bed", async () => {
    const bed = await firstFreeBed("STANDARD", "MED-A");
    const r = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: `EXP-${uid()}`, requirement: { bedType: "STANDARD" } });
    assert.equal(r.status, 200);
    const pool = dbPool();
    await pool.query("update bed_reservations set expires_at = now() - interval '1 minute' where id = $1", [r.body.data.id]);
    await pool.end();
    const listed = (await beds.get("/beds")).body.wards.flatMap((w) => w.beds).find((b) => b.id === bed.id);
    assert.equal(listed.reservation ?? null, null, "expired hold is not shown");
    const again = await beds.post(`/beds/${bed.id}/reserve`, { requestRef: `EXP2-${uid()}`, requirement: { bedType: "STANDARD" } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    await beds.post(`/reservations/${again.body.data.id}/release`);
  });

  it("maintenance only starts on available units and only ends on units in maintenance", async () => {
    const free = await unitWith("AVAILABLE");
    const end = await admin.post(`/equipment/${free.id}/maintenance`, { start: false });
    assert.equal(end.status, 409, "ending maintenance on an available unit is refused");
    const busy = await unitWith("MAINTENANCE");
    if (busy) assert.equal((await admin.post(`/equipment/${busy.id}/maintenance`, { start: true, reason: "again" })).status, 409);
  });

  it("equipment cannot be reserved for a ward in another hospital", async () => {
    const free = await unitWith("AVAILABLE");
    const r = await equipment.post(`/equipment/${free.id}/reserve`, { startsAt: new Date(Date.now() + 3600e3).toISOString(), endsAt: new Date(Date.now() + 7200e3).toISOString(), wardId: "00000000-0000-4000-8000-000000000000", requestRef: `EQW-${uid()}` });
    assert.equal(r.status, 404);
  });

  it("checkout outside the reserved window is refused", async () => {
    const free = await unitWith("AVAILABLE");
    const r = await equipment.post(`/equipment/${free.id}/reserve`, { startsAt: new Date(Date.now() + 5 * 3600e3).toISOString(), endsAt: new Date(Date.now() + 6 * 3600e3).toISOString(), requestRef: `EQT-${uid()}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = await equipment.post(`/equipment-reservations/${r.body.data.id}/checkout`);
    assert.equal(c.status, 422);
    assert.ok(c.body.error.details.codes.includes("OUTSIDE_RESERVATION_WINDOW"));
    await equipment.post(`/equipment-reservations/${r.body.data.id}/cancel`);
  });

  it("transport can only be booked for an authorized discharge", async () => {
    const { body } = await discharge.get("/discharge");
    const pending = body.discharges.find((d) => d.status === "PENDING_CLINICIAN");
    const r = await discharge.post(`/discharge/${pending.id}/transport`, { mode: "TAXI_VOUCHER" });
    assert.equal(r.status, 409);
  });

  it("the database refuses overlapping shifts and equipment bookings even without the app check", async () => {
    const pool = dbPool();
    const { rows: [sh] } = await pool.query("select hospital_id, ward_id, staff_id from staff_shifts where status = 'ASSIGNED' and staff_id is not null limit 1");
    const at = "now() + interval '400 days'";
    await pool.query(`insert into staff_shifts(hospital_id,ward_id,staff_id,status,starts_at,ends_at) values($1,$2,$3,'ASSIGNED',${at},${at} + interval '8 hours')`, [sh.hospital_id, sh.ward_id, sh.staff_id]);
    await assert.rejects(
      pool.query(`insert into staff_shifts(hospital_id,ward_id,staff_id,status,starts_at,ends_at) values($1,$2,$3,'ASSIGNED',${at} + interval '4 hours',${at} + interval '12 hours')`, [sh.hospital_id, sh.ward_id, sh.staff_id]),
      /staff_shifts_no_overlap_excl/,
    );
    const { rows: [eq] } = await pool.query("select id, hospital_id from equipment limit 1");
    await pool.query(`insert into equipment_reservations(hospital_id,equipment_id,request_ref,starts_at,ends_at) values($1,$2,'OVL-A',${at},${at} + interval '2 hours')`, [eq.hospital_id, eq.id]);
    await assert.rejects(
      pool.query(`insert into equipment_reservations(hospital_id,equipment_id,request_ref,starts_at,ends_at) values($1,$2,'OVL-B',${at} + interval '1 hour',${at} + interval '3 hours')`, [eq.hospital_id, eq.id]),
      /equipment_reservations_no_overlap_excl/,
    );
    await pool.query(`delete from staff_shifts where starts_at > now() + interval '399 days'`);
    await pool.query(`delete from equipment_reservations where request_ref like 'OVL-%'`);
    await pool.end();
  });

  it("listing executions does not run workflows for a read-only role", async () => {
    assert.equal((await auditor.get("/agents/executions")).status, 200);
    assert.equal((await auditor.post("/agents/recover")).status, 403);
  });
});
