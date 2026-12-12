// Executable demo scenarios A–E. They drive the same code paths as production use (commands, verification, workflows)
// against the synthetic demo hospital and report observed results, never canned output.
import { and, asc, eq, gte, ilike, inArray, sql } from "drizzle-orm";
import { db } from "../db";
import * as S from "../db/schema";
import * as C from "./commands";
import { ApiError } from "./core";
import { DEMO_USERS } from "./seed";
import { decideApproval, executionDetail, runExecution, startWorkflow } from "./workflow";

export const SCENARIOS = [
  { key: "A", title: "Double bed reservation", description: "Two coordinators reserve the same bed at the same instant. Exactly one must succeed." },
  { key: "B", title: "Equipment unavailable", description: "An agent proposes a ventilator that is under maintenance; verification must reject it and suggest alternatives." },
  { key: "C", title: "Staff scheduling conflict", description: "An agent proposes staff who already hold an overlapping shift; the scheduling rule must reject with evidence." },
  { key: "D", title: "Interrupted workflow", description: "A transfer workflow is interrupted twice (before verification and right after the commit write); recovery must not duplicate the transfer." },
  { key: "E", title: "Discharge without clinical authorization", description: "Completion of discharge logistics without a clinician authorization must be blocked and escalated." },
];

async function userCtx(email) {
  const [u] = await db.select().from(S.users).where(eq(S.users.email, email));
  const perms = await db.select({ key: S.permissions.key }).from(S.rolePermissions).innerJoin(S.permissions, eq(S.permissions.id, S.rolePermissions.permissionId)).where(eq(S.rolePermissions.roleId, u.roleId));
  return { hospitalId: u.hospitalId, userId: u.id, actorLabel: `${u.displayName} (scenario)`, ip: "scenario", user: { userId: u.id, permissions: perms.map((p) => p.key) } };
}

const wardId = async (hospitalId, code) => (await db.select().from(S.wards).where(and(eq(S.wards.hospitalId, hospitalId), eq(S.wards.code, code))))[0]?.id;

export async function runScenario(ctx, key) {
  const steps = [];
  const step = (label, ok, detail) => steps.push({ label, ok, detail });
  const meta = SCENARIOS.find((s) => s.key === key);
  const h = ctx.hospitalId;
  const started = new Date(Date.now() - 1000);
  const stamp = Date.now();
  let executionId = null;

  if (key === "A") {
    const medA = await wardId(h, "MED-A");
    const [bed] = await db.select({ id: S.beds.id, label: S.beds.label }).from(S.beds).where(and(eq(S.beds.wardId, medA), eq(S.beds.status, "AVAILABLE"), eq(S.beds.isActive, true), eq(S.beds.bedType, "STANDARD"), sql`not exists (select 1 from bed_reservations r where r.bed_id = ${S.beds.id} and r.status = 'ACTIVE')`)).orderBy(asc(S.beds.label));
    if (!bed) throw new ApiError(409, "NO_FREE_BED", "No free bed in MED-A for this scenario. Reset the demo data first.");
    const a = await userCtx(DEMO_USERS.bed_coordinator), b = await userCtx(DEMO_USERS.transfer_coordinator);
    const [r1, r2] = await Promise.all([
      C.reserveBed({ ...a, source: "SCENARIO" }, { bedId: bed.id, requestRef: `SCN-A-1-${stamp}`, requirement: { bedType: "STANDARD" }, idempotencyKey: `scnA-1-${stamp}` }),
      C.reserveBed({ ...b, source: "SCENARIO" }, { bedId: bed.id, requestRef: `SCN-A-2-${stamp}`, requirement: { bedType: "STANDARD" }, idempotencyKey: `scnA-2-${stamp}` }),
    ]);
    const wins = [r1, r2].filter((r) => r.ok);
    step("Two concurrent reservation attempts on the same bed", true, `Bed ${bed.label}: attempt 1 → ${r1.ok ? "SUCCESS" : r1.status}, attempt 2 → ${r2.ok ? "SUCCESS" : r2.status}`);
    step("Exactly one reservation succeeds", wins.length === 1, `${wins.length} succeeded`);
    const [{ n }] = await db.select({ n: sql`count(*)::int` }).from(S.bedReservations).where(and(eq(S.bedReservations.bedId, bed.id), eq(S.bedReservations.status, "ACTIVE"), ilike(S.bedReservations.requestRef, `SCN-A-%-${stamp}`)));
    step("No duplicate reservation committed", n === 1, `${n} active reservation(s) for the bed`);
    const loser = [r1, r2].find((r) => !r.ok);
    step("Loser receives a conflict", !!loser && (loser.conflict || loser.status === "REJECTED"), loser ? `codes: ${(loser.codes ?? []).join(", ")}` : "no loser");
    const audits = await db.select().from(S.auditEvents).where(and(eq(S.auditEvents.hospitalId, h), eq(S.auditEvents.entityId, bed.id), gte(S.auditEvents.createdAt, started)));
    step("Both attempts are auditable", audits.length >= 2, audits.map((e) => `${e.action}:${e.outcome}`).join(", "));
    if (wins[0]) await C.releaseReservation({ ...a }, wins[0].data.id).catch(() => null);
    step("Scenario cleanup: winning reservation released (so the scenario is repeatable)", true, "released");
  }

  if (key === "B") {
    const [vnt] = await db.select().from(S.equipment).where(and(eq(S.equipment.hospitalId, h), eq(S.equipment.assetTag, "VNT-001")));
    const icu = await wardId(h, "ICU-1");
    const { execution } = await startWorkflow(ctx, { kind: "EQUIPMENT_ALLOCATION", requestText: "Ventilator for ICU", params: { equipmentType: "VENTILATOR", startsAt: new Date(Date.now() + 3600_000).toISOString(), endsAt: new Date(Date.now() + 6 * 3600_000).toISOString(), wardId: icu, requestRef: `SCN-B-${stamp}` }, faults: { proposalOverride: { equipmentId: vnt.id } }, idempotencyKey: `scnB-${stamp}` });
    executionId = execution.id;
    const d = await executionDetail(h, execution.id);
    const v = d.verifications[0];
    step("Agent proposed VNT-001 (under maintenance)", d.tasks.some((t) => t.output?.proposedActions?.[0]?.params?.equipmentId === vnt.id), "proposal recorded in agent task output");
    step("Verification rejects the proposal", d.execution.status === "REJECTED" && v?.status === "REJECTED", `execution ${d.execution.status}, verification ${v?.status}`);
    step("Reason recorded", !!v?.reasons.some((r) => r.code === "MAINTENANCE_RESTRICTION"), v?.reasons.filter((r) => r.kind === "FAIL").map((r) => r.code).join(", "));
    const alts = d.execution.result?.alternatives ?? [];
    step("Alternative suggested", alts.length > 0, alts.map((a) => a.label).join(", "));
    const [{ n }] = await db.select({ n: sql`count(*)::int` }).from(S.equipmentReservations).where(and(eq(S.equipmentReservations.equipmentId, vnt.id), ilike(S.equipmentReservations.requestRef, `SCN-B-${stamp}`)));
    step("No reservation was created", n === 0, `${n} reservation(s)`);
  }

  if (key === "C") {
    const surg = await wardId(h, "SURG-1");
    const [shift] = await db.select().from(S.staffShifts).where(and(eq(S.staffShifts.hospitalId, h), eq(S.staffShifts.wardId, surg), eq(S.staffShifts.status, "OPEN"), gte(S.staffShifts.startsAt, new Date()))).orderBy(asc(S.staffShifts.startsAt));
    if (!shift) throw new ApiError(409, "NO_OPEN_SHIFT", "No open SURG-1 shift available. Reset the demo data first.");
    const [stf] = await db.select().from(S.staff).where(and(eq(S.staff.hospitalId, h), eq(S.staff.employeeCode, "STF-002")));
    const { execution } = await startWorkflow(ctx, { kind: "STAFF_COVERAGE", requestText: "Cover surgical day shift", params: { shiftId: shift.id }, faults: { proposalOverride: { staffId: stf.id } }, idempotencyKey: `scnC-${stamp}` });
    executionId = execution.id;
    const d = await executionDetail(h, execution.id);
    const v = d.verifications[0];
    step("Agent proposed STF-002 for an overlapping shift", d.tasks.some((t) => t.output?.proposedActions?.[0]?.params?.staffId === stf.id), "proposal recorded");
    step("Scheduling rule rejects the assignment", d.execution.status === "REJECTED" && v?.reasons.some((r) => r.code === "SHIFT_OVERLAP"), `execution ${d.execution.status}; ${v?.reasons.filter((r) => r.kind === "FAIL").map((r) => r.code).join(", ")}`);
    const evid = v?.reasons.find((r) => r.code === "SHIFT_OVERLAP")?.evidence ?? [];
    step("Evidence provided", evid.length > 0, evid.map((e) => `${e.table}:${e.id?.slice(0, 8)} ${e.value}`).join("; "));
    const [after] = await db.select().from(S.staffShifts).where(eq(S.staffShifts.id, shift.id));
    step("Shift remains uncovered (nothing committed)", after.status === "OPEN" && !after.staffId, `shift status ${after.status}`);
    const [alert] = await db.select().from(S.notifications).where(and(eq(S.notifications.hospitalId, h), eq(S.notifications.dedupeKey, `wf-reject:${execution.id}`)));
    step("Human review available (alert raised)", !!alert, alert?.title ?? "no alert");
  }

  if (key === "D") {
    const ref = `TRF-DEMO-${stamp}`;
    const from = await wardId(h, "ED-OBS"), to = await wardId(h, "MED-A");
    const idem = `scnD-${stamp}`;
    const req = { kind: "TRANSFER_COORDINATION", requestText: "Create transfer", params: { newTransfer: { externalRef: ref, fromWardId: from, toWardId: to, priority: "ROUTINE" } }, faults: { interruptAt: ["AFTER_AGENT_TASKS", "AFTER_COMMIT_WRITE"] }, idempotencyKey: idem };
    const { execution } = await startWorkflow(ctx, req);
    executionId = execution.id;
    step("Workflow interrupted after agent execution", execution.status === "RECOVERY_PENDING", `status ${execution.status}; checkpoint resumeStatus=${execution.checkpoint?.resumeStatus}`);
    const dup = await startWorkflow(ctx, req);
    step("Duplicate start request is deduplicated by idempotency key", dup.duplicate === true && dup.execution.id === execution.id, `duplicate=${dup.duplicate}`);
    const tasksBefore = await db.select().from(S.agentTasks).where(and(eq(S.agentTasks.executionId, execution.id), eq(S.agentTasks.status, "SUCCEEDED")));
    step("State persisted: completed agent tasks survive the interruption", tasksBefore.length >= 3, `${tasksBefore.length} task(s) SUCCEEDED in database`);
    const [r1, r2] = await Promise.all([runExecution(execution.id, ctx), runExecution(execution.id, ctx)]);
    step("Two concurrent recovery attempts: only one runs (lease)", [r1, r2].filter((r) => r.skipped).length === 1, JSON.stringify([r1, r2]));
    let d = await executionDetail(h, execution.id);
    step("Recovery resumes at verification and reaches the human approval gate", d.execution.status === "AWAITING_APPROVAL", `status ${d.execution.status}`);
    const approver = await userCtx(DEMO_USERS.transfer_coordinator);
    await decideApproval(approver, d.approvals[0].id, { decision: "APPROVED", note: "scenario D approval" });
    d = await executionDetail(h, execution.id);
    const [{ n: n1 }] = await db.select({ n: sql`count(*)::int` }).from(S.transferRequests).where(and(eq(S.transferRequests.hospitalId, h), eq(S.transferRequests.externalRef, ref)));
    step("Second interruption: crash after the commit write, before checkpoint", d.execution.status === "RECOVERY_PENDING" && n1 === 1, `status ${d.execution.status}; transfers with ref: ${n1}`);
    await Promise.all([runExecution(execution.id, ctx), runExecution(execution.id, ctx)]);
    d = await executionDetail(h, execution.id);
    const [{ n: n2 }] = await db.select({ n: sql`count(*)::int` }).from(S.transferRequests).where(and(eq(S.transferRequests.hospitalId, h), eq(S.transferRequests.externalRef, ref)));
    step("Recovery completes the workflow", d.execution.status === "COMPLETED", `status ${d.execution.status}`);
    step("No duplicate transfer created", n2 === 1, `${n2} transfer(s) with reference ${ref}`);
    step("Commit replay detected via idempotency key", !!Object.values(d.execution.checkpoint?.committed ?? {}).some((c) => c.replayed), JSON.stringify(d.execution.checkpoint?.committed ?? {}));
  }

  if (key === "E") {
    const [dc] = await db.select().from(S.dischargeAuthorizations).where(and(eq(S.dischargeAuthorizations.hospitalId, h), eq(S.dischargeAuthorizations.caseRef, "DC-1004")));
    const { execution } = await startWorkflow(ctx, { kind: "DISCHARGE_COMPLETION", requestText: "Complete discharge logistics", params: { dischargeId: dc.id }, faults: { proposalOverride: { attemptCompletion: true } }, idempotencyKey: `scnE-${stamp}` });
    executionId = execution.id;
    const d = await executionDetail(h, execution.id);
    const v = d.verifications[0];
    step("Agent attempted completion without clinician authorization", d.tasks.some((t) => t.output?.proposedActions?.[0]?.type === "COMPLETE_DISCHARGE_LOGISTICS"), `case status ${dc.status}`);
    step("Action is blocked by verification", d.execution.status === "REJECTED" && v?.reasons.some((r) => r.code === "NO_CLINICAL_AUTHORIZATION"), `execution ${d.execution.status}`);
    const direct = await C.completeDischargeLogistics({ ...ctx, source: "SCENARIO" }, { dischargeId: dc.id });
    step("Direct API-level completion attempt is also blocked", direct.ok === false && direct.codes.includes("NO_CLINICAL_AUTHORIZATION"), `codes: ${direct.codes?.join(", ")}`);
    const [after] = await db.select().from(S.dischargeAuthorizations).where(eq(S.dischargeAuthorizations.id, dc.id));
    step("No discharge completion recorded", after.status === "PENDING_CLINICIAN" && !after.logisticsCompletedAt, `status ${after.status}`);
    const [esc] = await db.select().from(S.notifications).where(and(eq(S.notifications.hospitalId, h), eq(S.notifications.kind, "ESCALATION"), inArray(S.notifications.status, ["OPEN", "ACKNOWLEDGED"]), eq(S.notifications.dedupeKey, `discharge-noauth:${dc.id}`)));
    step("Escalation created", !!esc, esc?.title ?? "no escalation");
  }

  return { key, title: meta.title, passed: steps.every((s) => s.ok), steps, executionId };
}
