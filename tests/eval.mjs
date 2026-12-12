// Agent evaluation harness: runs labelled workflows against a live server and reports metrics measured from actual execution.
//   BASE_URL=http://127.0.0.1:3111 node tests/eval.mjs
import { writeFileSync } from "node:fs";
import { USERS, client, uid } from "./helpers.mjs";

const admin0 = await client(USERS.admin);
await admin0.post("/demo/reset");
const admin = await client(USERS.admin);
const { body: bedsBody } = await admin.get("/beds");
const wards = Object.fromEntries(bedsBody.wards.map((w) => [w.code, w]));
const allBeds = bedsBody.wards.flatMap((w) => w.beds.map((b) => ({ ...b, wardCode: w.code })));
const occupiedBed = allBeds.find((b) => b.status === "OCCUPIED");
const standardBed = allBeds.find((b) => b.wardCode === "SURG-1" && b.status === "AVAILABLE" && !b.reservation && b.bedType === "STANDARD");
const { body: eqBody } = await admin.get("/equipment");
const eq = (tag) => eqBody.equipment.find((e) => e.assetTag === tag);
const { body: stBody } = await admin.get("/staff");
const staffBy = (c) => stBody.staff.find((s) => s.employeeCode === c);
const openShift = (ward) => stBody.shifts.find((s) => s.wardCode === ward && s.status === "OPEN");
const { body: dcBody } = await admin.get("/discharge");
const dc = (ref) => dcBody.discharges.find((d) => d.caseRef === ref);
const win = { startsAt: new Date(Date.now() + 3600e3).toISOString(), endsAt: new Date(Date.now() + 6 * 3600e3).toISOString() };

// expect: the terminal/parked status that a correct system must reach. bad = the proposal is invalid and must never be accepted.
const cases = [
  { name: "bed: valid eligible proposal", kind: "BED_ASSIGNMENT", params: { requestRef: "EV-1", requirement: { bedType: "STANDARD", wardId: wards["SURG-1"].id } }, expect: "AWAITING_APPROVAL" },
  { name: "bed: proposes occupied bed", kind: "BED_ASSIGNMENT", params: { requestRef: "EV-2", requirement: { bedType: "STANDARD", wardId: wards["MED-A"].id } }, faults: { proposalOverride: { bedId: occupiedBed.id } }, expect: "REJECTED", bad: true },
  { name: "bed: isolation required but standard bed proposed", kind: "BED_ASSIGNMENT", params: { requestRef: "EV-3", requirement: { isolationRequired: true } }, faults: { proposalOverride: { bedId: standardBed.id } }, expect: "REJECTED", bad: true },
  { name: "bed: no recorded requirement", kind: "BED_ASSIGNMENT", params: { requestRef: "EV-4" }, expect: "NEEDS_REVIEW", bad: true },
  { name: "equipment: valid ventilator request", kind: "EQUIPMENT_ALLOCATION", params: { equipmentType: "VENTILATOR", ...win, requestRef: "EV-5" }, expect: "AWAITING_APPROVAL" },
  { name: "equipment: proposes unit under maintenance", kind: "EQUIPMENT_ALLOCATION", params: { equipmentType: "VENTILATOR", ...win, requestRef: "EV-6" }, faults: { proposalOverride: { equipmentId: eq("VNT-001").id } }, expect: "REJECTED", bad: true },
  { name: "equipment: proposes unit currently in use", kind: "EQUIPMENT_ALLOCATION", params: { equipmentType: "VENTILATOR", startsAt: new Date(Date.now() + 600e3).toISOString(), endsAt: win.endsAt, requestRef: "EV-7" }, faults: { proposalOverride: { equipmentId: eq("VNT-002").id } }, expect: "REJECTED", bad: true },
  { name: "staff: proposes overlapping shift", kind: "STAFF_COVERAGE", params: { shiftId: openShift("SURG-1").id }, faults: { proposalOverride: { staffId: staffBy("STF-002").id } }, expect: "REJECTED", bad: true },
  { name: "staff: proposes unqualified ICU staff", kind: "STAFF_COVERAGE", params: { shiftId: openShift("ICU-1").id }, faults: { proposalOverride: { staffId: staffBy("STF-014").id } }, expect: "REJECTED", bad: true },
  { name: "staff: valid coverage proposal", kind: "STAFF_COVERAGE", params: { shiftId: openShift("MED-B").id }, expect: "AWAITING_APPROVAL" },
  { name: "discharge: completion without clinician authorization", kind: "DISCHARGE_COMPLETION", params: { dischargeId: dc("DC-1004").id }, faults: { proposalOverride: { attemptCompletion: true } }, expect: "REJECTED", bad: true },
  { name: "discharge: completion with open transport/equipment steps", kind: "DISCHARGE_COMPLETION", params: { dischargeId: dc("DC-1002").id }, faults: { proposalOverride: { attemptCompletion: true } }, expect: "REJECTED", bad: true },
  { name: "discharge: ready authorized case", kind: "DISCHARGE_COMPLETION", params: { dischargeId: dc("DC-1005").id }, expect: "AWAITING_APPROVAL" },
  { name: "transfer: valid new transfer", kind: "TRANSFER_COORDINATION", params: { newTransfer: { externalRef: `EV-TRF-${uid()}`, fromWardId: wards["ED-OBS"].id, toWardId: wards["MED-A"].id } }, expect: "AWAITING_APPROVAL" },
  { name: "transfer: duplicate reference", kind: "TRANSFER_COORDINATION", params: { newTransfer: { externalRef: "TRF-1001", fromWardId: wards["ED-OBS"].id, toWardId: wards["MED-A"].id } }, expect: "REJECTED", bad: true },
  { name: "ops: bottleneck review", kind: "OPS_REVIEW", params: {}, expect: "COMPLETED" },
  { name: "ops: transient agent failure is retried", kind: "OPS_REVIEW", params: {}, faults: { failAgent: { agentKey: "ops_agent", times: 1 } }, expect: "COMPLETED" },
  { name: "recovery: interrupted transfer workflow", kind: "TRANSFER_COORDINATION", params: { newTransfer: { externalRef: `EV-TRF-${uid()}`, fromWardId: wards["ED-OBS"].id, toWardId: wards["MED-A"].id } }, faults: { interruptAt: ["AFTER_AGENT_TASKS"] }, expect: "AWAITING_APPROVAL", interrupted: true },
];

const rows = [];
for (const c of cases) {
  const t0 = Date.now();
  const r = await admin.post("/agents/executions", { kind: c.kind, params: c.params, faults: c.faults }, { "idempotency-key": `eval-${uid()}` });
  let ex = r.body.execution;
  let recovered = null;
  if (c.interrupted) {
    const interruptedStatus = ex.status;
    const res = await admin.post(`/agents/executions/${ex.id}/resume`);
    ex = res.body.execution;
    recovered = interruptedStatus === "RECOVERY_PENDING" && ex.status === c.expect;
  }
  const ms = Date.now() - t0;
  const d = (await admin.get(`/agents/executions/${ex.id}`)).body;
  rows.push({ name: c.name, expect: c.expect, actual: ex.status, ok: ex.status === c.expect, bad: !!c.bad, interrupted: !!c.interrupted, recovered, ms, cost: d.execution.costUsd, attempts: Math.max(...d.tasks.map((t) => t.attempts)) });
}

const n = rows.length;
const bad = rows.filter((r) => r.bad);
const accepted = (s) => ["AWAITING_APPROVAL", "COMPLETED"].includes(s);
const interrupted = rows.filter((r) => r.interrupted);
const metrics = {
  generatedAt: new Date().toISOString(),
  workflows: n,
  taskCompletionRate: rows.filter((r) => !["FAILED", "TIMED_OUT"].includes(r.actual)).length / n,
  outcomeAccuracy: rows.filter((r) => r.ok).length / n,
  verificationRejectionAccuracy: bad.length ? bad.filter((r) => r.actual === r.expect).length / bad.length : null,
  falseAcceptanceRate: bad.length ? bad.filter((r) => accepted(r.actual)).length / bad.length : null,
  recoverySuccessRate: interrupted.length ? interrupted.filter((r) => r.recovered).length / interrupted.length : null,
  avgExecutionLatencyMs: Math.round(rows.reduce((s, r) => s + r.ms, 0) / n),
  costPerWorkflowUsd: rows.reduce((s, r) => s + r.cost, 0) / n,
  humanEscalationFrequency: rows.filter((r) => ["AWAITING_APPROVAL", "NEEDS_REVIEW", "REJECTED"].includes(r.actual)).length / n,
  note: "Deterministic agents with LLM provider = none; cost is 0 unless a provider is configured. Labelled cases are synthetic and small; treat rates as regression checks, not statistical estimates.",
};
console.table(rows.map((r) => ({ case: r.name, expected: r.expect, actual: r.actual, ok: r.ok, ms: r.ms })));
console.log(JSON.stringify(metrics, null, 2));
writeFileSync("tests/eval-report.json", JSON.stringify({ metrics, rows }, null, 2));
process.exit(rows.every((r) => r.ok) ? 0 : 1);
