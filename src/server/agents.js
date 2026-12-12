// Specialist agents + supervisor logic.
// Agents are bounded, read-only analysers that return schema-validated structured output. They NEVER write
// operational state: proposed actions go to the independent verification engine and a human approval gate.
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import {
  bedAssignments, bedReservations, beds, dischargeAuthorizations, dischargeTasks, equipment, equipmentMaintenance,
  equipmentReservations, staff, staffQualifications, staffShifts, transferApprovals, transferRequests, wards,
} from "../db/schema";
import { expireBedReservations, getSettings } from "./core";
import { computeMetrics } from "./metrics";

export const ACTION_TYPES = ["RESERVE_BED", "ASSIGN_BED", "RESERVE_EQUIPMENT", "ASSIGN_STAFF", "CREATE_TRANSFER", "ADVANCE_TRANSFER", "COMPLETE_DISCHARGE_LOGISTICS"];

const evidenceRef = z.object({ table: z.string(), id: z.string().nullable().optional(), field: z.string().nullable().optional(), value: z.any().optional(), count: z.number().optional() });

export const agentOutputSchema = z.object({
  agent: z.string(),
  summary: z.string().max(2000),
  confidence: z.number().min(0).max(1),
  uncertainty: z.string().max(1000),
  findings: z.array(z.object({ code: z.string(), severity: z.enum(["INFO", "WARNING", "CRITICAL"]), message: z.string(), evidence: z.array(evidenceRef) })),
  candidates: z.array(z.object({ id: z.string(), label: z.string(), score: z.number(), explanation: z.array(z.string()), warnings: z.array(z.string()).optional() })).default([]),
  proposedActions: z.array(z.object({ type: z.enum(ACTION_TYPES), params: z.record(z.string(), z.any()), rationale: z.string(), confidence: z.number().min(0).max(1) })).default([]),
});

export const AGENT_META = {
  supervisor: { name: "Supervisor Agent", role: "Interprets requests, delegates, tracks dependencies, requests approval" },
  bed_agent: { name: "Bed Allocation Agent", role: "Candidate beds, conflicts and capacity bottlenecks" },
  staff_agent: { name: "Staff Coordination Agent", role: "Roster coverage and eligible staff recommendations" },
  equipment_agent: { name: "Equipment Management Agent", role: "Availability, reservations and maintenance restrictions" },
  transfer_agent: { name: "Transfer Coordination Agent", role: "Administrative prerequisites and handoff status" },
  discharge_agent: { name: "Discharge Logistics Agent", role: "Administrative steps for clinician-authorized discharges" },
  ops_agent: { name: "Operations Intelligence Agent", role: "Evidence-backed bottlenecks and capacity forecast" },
};

/* ------------------------------------------------------------------- tools */
export function makeToolbox() {
  const calls = [];
  return {
    calls,
    async call(name, args, fn) {
      const t = Date.now();
      try {
        const r = await fn();
        calls.push({ name, args, ok: true, ms: Date.now() - t, result: Array.isArray(r) ? `${r.length} rows` : typeof r === "object" && r ? "object" : String(r) });
        return r;
      } catch (e) {
        calls.push({ name, args, ok: false, ms: Date.now() - t, error: String(e.message ?? e).slice(0, 200) });
        throw e;
      }
    },
  };
}

const noReservation = sql`not exists (select 1 from bed_reservations r where r.bed_id = ${beds.id} and r.status = 'ACTIVE')`;
const noAssignment = sql`not exists (select 1 from bed_assignments a where a.bed_id = ${beds.id} and a.status = 'ACTIVE')`;
const ref = (table, id, field, value) => ({ table, id: id ?? null, field: field ?? null, value: value ?? null });

/* --------------------------------------------------------------- bed agent */
async function bedAgent({ hospitalId, params, faults }, tools) {
  const req = params.requirement ?? {};
  await expireBedReservations(db, hospitalId);
  const free = await tools.call("list_available_beds", { wardId: req.wardId ?? null }, () =>
    db.select({ bed: beds, ward: wards }).from(beds).innerJoin(wards, eq(wards.id, beds.wardId))
      .where(and(eq(beds.hospitalId, hospitalId), eq(beds.status, "AVAILABLE"), eq(beds.isActive, true), isNull(beds.deletedAt), noReservation, noAssignment)),
  );
  const reservations = await tools.call("list_active_reservations", {}, () =>
    db.select().from(bedReservations).where(and(eq(bedReservations.hospitalId, hospitalId), eq(bedReservations.status, "ACTIVE"))),
  );
  const candidates = [];
  for (const { bed, ward } of free) {
    const expl = [], warn = [];
    if (req.wardId && bed.wardId !== req.wardId) continue;
    if (req.bedType && bed.bedType !== req.bedType) continue;
    if (req.isolationRequired && !bed.hasIsolation) continue;
    if (req.monitoringRequired && !bed.hasMonitoring) continue;
    let score = 1;
    if (req.wardId) { score += 3; expl.push(`In requested ward ${ward.code}`); }
    if (req.bedType) { score += 2; expl.push(`Bed type ${bed.bedType} matches the recorded requirement`); }
    if (req.isolationRequired) expl.push("Has isolation capability (recorded requirement)");
    if (bed.bedType === "ICU" && req.bedType !== "ICU") { score -= 1; warn.push("Scarce ICU capacity not requested"); }
    candidates.push({ id: bed.id, label: `${ward.code}/${bed.label}`, score, explanation: expl.length ? expl : ["Available, active, unreserved"], warnings: warn });
  }
  candidates.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));

  const findings = [];
  const hasReq = Object.values(req).some(Boolean);
  if (!hasReq) findings.push({ code: "MISSING_REQUIREMENTS", severity: "WARNING", message: "No approved placement requirement supplied. The agent does not infer clinical needs; eligibility cannot be established.", evidence: [ref("bed_reservations", null, "request", params.requestRef ?? null)] });
  if (!candidates.length) findings.push({ code: "NO_CANDIDATE_BEDS", severity: "CRITICAL", message: "No available bed satisfies the recorded constraints (capacity bottleneck).", evidence: [{ table: "beds", field: "status=AVAILABLE", count: free.length }] });
  const wardCounts = {};
  for (const r of reservations) wardCounts[r.bedId] = r;
  const proposedId = faults?.proposalOverride?.bedId ?? params.proposedBedId ?? candidates[0]?.id;
  if (proposedId && wardCounts[proposedId]) {
    const r = wardCounts[proposedId];
    findings.push({ code: "RESERVATION_CONFLICT", severity: "WARNING", message: "The selected bed already has an active reservation.", evidence: [ref("bed_reservations", r.id, "status", "ACTIVE")] });
  }
  const proposedActions = proposedId
    ? [{ type: "RESERVE_BED", params: { bedId: proposedId, requestRef: params.requestRef ?? `REQ-${Date.now()}`, requirement: hasReq ? req : undefined }, rationale: candidates.find((c) => c.id === proposedId) ? "Highest-scoring eligible bed" : "Proposal not drawn from the agent's candidate list; relies on independent verification", confidence: !hasReq ? 0.4 : candidates.length > 1 ? 0.9 : 0.75 }]
    : [];
  return {
    agent: "bed_agent",
    summary: candidates.length ? `${candidates.length} eligible bed(s); top candidate ${candidates[0].label}.` : "No eligible beds found for the recorded constraints.",
    confidence: !hasReq ? 0.4 : candidates.length ? (candidates.length > 1 ? 0.9 : 0.75) : 0.2,
    uncertainty: hasReq ? "Eligibility limited to recorded operational attributes (type, ward, isolation/monitoring capability)." : "Requirement missing; confidence reduced.",
    findings, candidates: candidates.slice(0, 8), proposedActions,
  };
}

/* ------------------------------------------------------------- staff agent */
async function staffAgent({ hospitalId, params, faults }, tools) {
  const [shift] = await tools.call("get_shift", { shiftId: params.shiftId }, () => db.select().from(staffShifts).where(and(eq(staffShifts.id, params.shiftId), eq(staffShifts.hospitalId, hospitalId))));
  if (!shift) return { agent: "staff_agent", summary: "Shift not found.", confidence: 0, uncertainty: "Unknown shift", findings: [{ code: "SHIFT_NOT_FOUND", severity: "WARNING", message: "Shift does not exist", evidence: [ref("staff_shifts", params.shiftId, "id", null)] }], candidates: [], proposedActions: [] };
  const pool = await tools.call("list_staff", {}, () => db.select().from(staff).where(and(eq(staff.hospitalId, hospitalId), eq(staff.isAvailable, true), isNull(staff.deletedAt))));
  const quals = await tools.call("list_qualifications", {}, () => db.select().from(staffQualifications).where(or(isNull(staffQualifications.expiresAt), gt(staffQualifications.expiresAt, shift.startsAt))));
  const settings = await getSettings(hospitalId);
  const restMs = Number(settings["staff.min_rest_hours"]) * 3600_000;
  const busy = await tools.call("list_overlapping_or_adjacent_shifts", { start: shift.startsAt, minRestHours: settings["staff.min_rest_hours"] }, () =>
    db.select({ staffId: staffShifts.staffId }).from(staffShifts).where(and(eq(staffShifts.hospitalId, hospitalId), eq(staffShifts.status, "ASSIGNED"), lt(staffShifts.startsAt, new Date(shift.endsAt.getTime() + restMs)), gt(staffShifts.endsAt, new Date(shift.startsAt.getTime() - restMs)), ne(staffShifts.id, shift.id))),
  );
  const busySet = new Set(busy.map((b) => b.staffId));
  const candidates = [];
  for (const m of pool) {
    if (busySet.has(m.id)) continue;
    if (shift.requiredQualification && !quals.some((q) => q.staffId === m.id && q.code === shift.requiredQualification)) continue;
    candidates.push({ id: m.id, label: `${m.employeeCode} (${m.staffRole})`, score: 1, explanation: [shift.requiredQualification ? `Holds ${shift.requiredQualification}` : "No qualification required", "No overlapping or too-close shift found"], warnings: [] });
  }
  const findings = [];
  if (!candidates.length) findings.push({ code: "NO_ELIGIBLE_STAFF", severity: "CRITICAL", message: "No staff member passes the agent's pre-screen for this shift.", evidence: [ref("staff_shifts", shift.id, "status", shift.status)] });
  const staffId = faults?.proposalOverride?.staffId ?? candidates[0]?.id;
  return {
    agent: "staff_agent",
    summary: candidates.length ? `${candidates.length} pre-screened candidate(s) for the shift.` : "No eligible staff identified.",
    confidence: candidates.length ? 0.8 : 0.2,
    uncertainty: "Pre-screen covers qualification, availability, overlap and minimum rest; weekly-hour limits and approvals are enforced only by the verification engine.",
    findings, candidates: candidates.slice(0, 8),
    proposedActions: staffId ? [{ type: "ASSIGN_STAFF", params: { shiftId: shift.id, staffId }, rationale: candidates.find((c) => c.id === staffId) ? "First pre-screened eligible staff member" : "Proposal not drawn from the pre-screened list", confidence: 0.8 }] : [],
  };
}

/* ---------------------------------------------------------- equipment agent */
async function equipmentAgent({ hospitalId, params, faults }, tools) {
  const s = new Date(params.startsAt), e = new Date(params.endsAt);
  const items = await tools.call("list_equipment", { type: params.equipmentType }, () =>
    db.select().from(equipment).where(and(eq(equipment.hospitalId, hospitalId), eq(equipment.equipmentType, params.equipmentType), isNull(equipment.deletedAt))),
  );
  const ids = items.map((i) => i.id);
  const maint = ids.length ? await tools.call("list_maintenance", {}, () => db.select().from(equipmentMaintenance).where(and(inArray(equipmentMaintenance.equipmentId, ids), inArray(equipmentMaintenance.status, ["SCHEDULED", "IN_PROGRESS"])))) : [];
  const res = ids.length ? await tools.call("list_reservations", {}, () => db.select().from(equipmentReservations).where(and(inArray(equipmentReservations.equipmentId, ids), inArray(equipmentReservations.status, ["ACTIVE", "CHECKED_OUT"]), lt(equipmentReservations.startsAt, e), gt(equipmentReservations.endsAt, s)))) : [];
  const candidates = [], findings = [];
  for (const it of items) {
    const m = maint.filter((x) => x.equipmentId === it.id), r = res.filter((x) => x.equipmentId === it.id);
    if (it.status === "AVAILABLE" && !m.length && !r.length) candidates.push({ id: it.id, label: it.assetTag, score: 1, explanation: ["Available, no maintenance or reservation in window"], warnings: [] });
    else if (it.status === "MAINTENANCE" || m.length) findings.push({ code: "EXCLUDED_MAINTENANCE", severity: "INFO", message: `${it.assetTag} excluded: maintenance restriction`, evidence: [ref("equipment", it.id, "status", it.status)] });
    else if (r.length) findings.push({ code: "EXCLUDED_RESERVED", severity: "INFO", message: `${it.assetTag} excluded: reserved in window`, evidence: r.map((x) => ref("equipment_reservations", x.id, "status", x.status)) });
  }
  if (!candidates.length) findings.push({ code: "NO_AVAILABLE_EQUIPMENT", severity: "CRITICAL", message: `No ${params.equipmentType} available in the window`, evidence: [{ table: "equipment", field: "equipment_type", value: params.equipmentType, count: items.length }] });
  const equipmentId = faults?.proposalOverride?.equipmentId ?? candidates[0]?.id;
  return {
    agent: "equipment_agent",
    summary: candidates.length ? `${candidates.length} unit(s) of ${params.equipmentType} available.` : `No ${params.equipmentType} available.`,
    confidence: candidates.length ? 0.9 : 0.3,
    uncertainty: "Based on recorded status, maintenance and reservations only.",
    findings, candidates: candidates.slice(0, 8),
    proposedActions: equipmentId ? [{ type: "RESERVE_EQUIPMENT", params: { equipmentId, startsAt: s.toISOString(), endsAt: e.toISOString(), wardId: params.wardId ?? null, requestRef: params.requestRef ?? `EQ-${Date.now()}`, dischargeId: params.dischargeId ?? null }, rationale: candidates.find((c) => c.id === equipmentId) ? "First available unit" : "Proposal not drawn from the available list", confidence: 0.85 }] : [],
  };
}

/* ----------------------------------------------------------- transfer agent */
const NEXT = { REQUESTED: "APPROVED", APPROVED: "ACCEPTED", ACCEPTED: "IN_TRANSIT", IN_TRANSIT: "COMPLETED" };
async function transferAgent({ hospitalId, params }, tools) {
  const findings = [];
  if (params.newTransfer) {
    const n = params.newTransfer;
    const [to] = await tools.call("get_receiving_ward", { wardId: n.toWardId }, () => db.select().from(wards).where(and(eq(wards.id, n.toWardId), eq(wards.hospitalId, hospitalId))));
    if (to) {
      const [{ c }] = await db.select({ c: sql`count(*)::int` }).from(beds).where(and(eq(beds.wardId, to.id), eq(beds.status, "AVAILABLE"), eq(beds.isActive, true), noReservation));
      findings.push({ code: c ? "RECEIVING_CAPACITY_OK" : "RECEIVING_CAPACITY_LOW", severity: c ? "INFO" : "WARNING", message: `Receiving ward ${to.code} has ${c} free bed(s)`, evidence: [{ table: "beds", field: `free_in_ward:${to.code}`, count: c }] });
    }
    return {
      agent: "transfer_agent", summary: `Proposing creation of transfer ${n.externalRef}.`, confidence: 0.85,
      uncertainty: "Administrative request only; clinical suitability is outside MedFlow's scope.", findings, candidates: [],
      proposedActions: [{ type: "CREATE_TRANSFER", params: { externalRef: n.externalRef, fromWardId: n.fromWardId, toWardId: n.toWardId, priority: n.priority ?? "ROUTINE" }, rationale: "Approved transfer request supplied by coordinator", confidence: 0.85 }],
    };
  }
  const [t] = await tools.call("get_transfer", { id: params.transferId }, () => db.select().from(transferRequests).where(and(eq(transferRequests.id, params.transferId), eq(transferRequests.hospitalId, hospitalId))));
  if (!t) return { agent: "transfer_agent", summary: "Transfer not found.", confidence: 0, uncertainty: "Unknown transfer", findings: [{ code: "TRANSFER_NOT_FOUND", severity: "WARNING", message: "Transfer does not exist", evidence: [ref("transfer_requests", params.transferId, "id", null)] }], candidates: [], proposedActions: [] };
  const approvals = await tools.call("list_approvals", {}, () => db.select().from(transferApprovals).where(eq(transferApprovals.transferId, t.id)));
  const settings = await getSettings(hospitalId);
  const missing = settings["transfer.required_approvals"].filter((r) => !approvals.some((a) => a.approvalType === r));
  const age = Math.floor((Date.now() - t.requestedAt.getTime()) / 60000);
  if (age > t.slaMinutes && !["COMPLETED", "CANCELLED"].includes(t.status)) findings.push({ code: "TRANSFER_DELAYED", severity: "CRITICAL", message: `Transfer ${t.externalRef} is ${age} min old (SLA ${t.slaMinutes} min)`, evidence: [ref("transfer_requests", t.id, "requested_at", t.requestedAt.toISOString())] });
  if (missing.length) findings.push({ code: "MISSING_APPROVALS", severity: "WARNING", message: `Missing administrative approvals: ${missing.join(", ")}`, evidence: [ref("transfer_approvals", null, "missing", missing.join(","))] });
  if (t.status === "APPROVED" && !t.receivingAckAt) findings.push({ code: "AWAITING_RECEIVING_ACK", severity: "WARNING", message: "Receiving unit acknowledgement pending", evidence: [ref("transfer_requests", t.id, "receiving_ack_at", null)] });
  if (t.status === "IN_TRANSIT" && !t.handoffRecordedAt) findings.push({ code: "HANDOFF_NOT_RECORDED", severity: "WARNING", message: "Handoff record not yet created", evidence: [ref("transfer_requests", t.id, "handoff_recorded_at", null)] });
  const target = NEXT[t.status];
  const blockers = findings.filter((f) => ["MISSING_APPROVALS", "HANDOFF_NOT_RECORDED"].includes(f.code) && ((f.code === "MISSING_APPROVALS" && target) || (f.code === "HANDOFF_NOT_RECORDED" && target === "COMPLETED")));
  const propose = target && !blockers.length;
  return {
    agent: "transfer_agent", summary: propose ? `Transfer ${t.externalRef}: ${t.status} → ${target} proposed.` : `Transfer ${t.externalRef} (${t.status}) has ${findings.length} open item(s).`,
    confidence: propose ? 0.85 : 0.6, uncertainty: "Prerequisite analysis uses recorded approvals and acknowledgements only.", findings, candidates: [],
    proposedActions: propose ? [{ type: "ADVANCE_TRANSFER", params: { transferId: t.id, targetStatus: target }, rationale: `Prerequisites for ${target} appear recorded`, confidence: 0.85 }] : [],
  };
}

/* ---------------------------------------------------------- discharge agent */
async function dischargeAgent({ hospitalId, params, faults }, tools) {
  const [d] = await tools.call("get_discharge", { id: params.dischargeId }, () => db.select().from(dischargeAuthorizations).where(and(eq(dischargeAuthorizations.id, params.dischargeId), eq(dischargeAuthorizations.hospitalId, hospitalId))));
  if (!d) return { agent: "discharge_agent", summary: "Discharge record not found.", confidence: 0, uncertainty: "Unknown record", findings: [{ code: "DISCHARGE_NOT_FOUND", severity: "WARNING", message: "Record does not exist", evidence: [ref("discharge_authorizations", params.dischargeId, "id", null)] }], candidates: [], proposedActions: [] };
  const tasks = await tools.call("list_tasks", {}, () => db.select().from(dischargeTasks).where(eq(dischargeTasks.dischargeId, d.id)));
  const findings = [];
  const authorized = d.status === "AUTHORIZED";
  if (!authorized) findings.push({ code: "NO_CLINICIAN_AUTHORIZATION", severity: "CRITICAL", message: `No clinician authorization recorded (status ${d.status}). Logistics cannot proceed; clinical decisions are outside MedFlow.`, evidence: [ref("discharge_authorizations", d.id, "status", d.status)] });
  for (const t of tasks.filter((x) => x.status !== "DONE")) findings.push({ code: `TASK_${t.status}`, severity: t.status === "BLOCKED" ? "WARNING" : "INFO", message: `${t.taskType} is ${t.status}${t.blockedReason ? `: ${t.blockedReason}` : ""}`, evidence: [ref("discharge_tasks", t.id, "status", t.status)] });
  const open = tasks.filter((t) => t.status !== "DONE").length;
  const ready = authorized && open === 0;
  const attempt = faults?.proposalOverride?.attemptCompletion === true;
  return {
    agent: "discharge_agent", summary: ready ? "All administrative steps recorded; completion acknowledgement requested." : `${open} administrative step(s) open${authorized ? "" : "; no clinician authorization"}.`,
    confidence: ready ? 0.9 : 0.5, uncertainty: "Equipment return and transport are checked again by the verification engine.", findings, candidates: [],
    proposedActions: ready || attempt ? [{ type: "COMPLETE_DISCHARGE_LOGISTICS", params: { dischargeId: d.id }, rationale: ready ? "Administrative steps complete" : "Completion attempted despite open blockers (fault injection)", confidence: ready ? 0.9 : 0.3 }] : [],
  };
}

/* ------------------------------------------------------- operations intel */
export async function opsAgent({ hospitalId }, tools) {
  const m = await tools.call("compute_metrics", {}, () => computeMetrics(hospitalId));
  const f = [];
  const pct = m.beds.occupancyPct;
  f.push({ code: "OCCUPANCY", severity: pct >= 95 ? "CRITICAL" : pct >= 85 ? "WARNING" : "INFO", message: `Bed occupancy ${pct}% (${m.beds.occupied}/${m.beds.total} active beds)`, evidence: [{ table: "beds", field: "status=OCCUPIED", count: m.beds.occupied }, { table: "beds", field: "active_total", count: m.beds.total }] });
  for (const w of m.wards) if (w.occupied + w.reserved >= w.capacity_limit) f.push({ code: "WARD_AT_CAPACITY", severity: "WARNING", message: `Ward ${w.code} at operational limit (${w.occupied} occupied + ${w.reserved} reserved of ${w.capacity_limit})`, evidence: [ref("wards", w.id, "capacity_limit", w.capacity_limit), { table: "beds", field: `occupied:${w.code}`, count: w.occupied }] });
  if (m.transfers.delayed) f.push({ code: "DELAYED_TRANSFERS", severity: "CRITICAL", message: `${m.transfers.delayed} transfer(s) past SLA`, evidence: m.transfers.delayedList.map((t) => ref("transfer_requests", t.id, "age_minutes", t.age_minutes)) });
  if (m.discharge.delayed) f.push({ code: "DELAYED_DISCHARGE_LOGISTICS", severity: "WARNING", message: `${m.discharge.delayed} authorized discharge(s) past expected time`, evidence: m.discharge.delayedList.map((d) => ref("discharge_authorizations", d.id, "open_tasks", d.open_tasks)) });
  if (m.discharge.blockedTasks) f.push({ code: "BLOCKED_DISCHARGE_TASKS", severity: "WARNING", message: `${m.discharge.blockedTasks} blocked administrative discharge task(s)`, evidence: [{ table: "discharge_tasks", field: "status=BLOCKED", count: m.discharge.blockedTasks }] });
  if (m.staffing.gaps_48h) f.push({ code: "STAFFING_GAPS", severity: "WARNING", message: `${m.staffing.gaps_48h} uncovered shift(s) in the next 48h`, evidence: m.staffing.openShifts.slice(0, 10).map((s) => ref("staff_shifts", s.id, "ward", s.ward_code)) });
  if (m.equipment.maintenance) f.push({ code: "EQUIPMENT_IN_MAINTENANCE", severity: "INFO", message: `${m.equipment.maintenance} equipment unit(s) in maintenance`, evidence: [{ table: "equipment", field: "status=MAINTENANCE", count: m.equipment.maintenance }] });
  if (m.workflows.failed) f.push({ code: "FAILED_WORKFLOWS", severity: "WARNING", message: `${m.workflows.failed} failed or dead-lettered workflow(s)`, evidence: [{ table: "agent_executions", field: "status=FAILED", count: m.workflows.failed }] });
  f.push({ code: "CAPACITY_FORECAST", severity: m.forecast.projectedOccupancyPct >= 90 ? "WARNING" : "INFO", message: `Projected occupancy ~${m.forecast.projectedOccupancyPct}% (${m.forecast.method})`, evidence: [{ table: "discharge_authorizations", field: "authorized_due_24h", count: m.forecast.inputs.dueDischarges24h }, { table: "transfer_requests", field: "pending", count: m.forecast.inputs.pendingTransfers }, { table: "beds", field: "status=OCCUPIED", count: m.forecast.inputs.occupied }] });
  return {
    agent: "ops_agent", summary: `Occupancy ${pct}%, ${m.transfers.delayed} delayed transfer(s), ${m.staffing.gaps_48h} staffing gap(s) in 48h, ${m.beds.available} bed(s) available.`,
    confidence: 0.95, uncertainty: "Forecast is a simple heuristic from authorized discharges and pending transfers; it is not clinical.", findings: f, candidates: [], proposedActions: [], metricsSnapshot: undefined,
  };
}

export const AGENTS = { bed_agent: bedAgent, staff_agent: staffAgent, equipment_agent: equipmentAgent, transfer_agent: transferAgent, discharge_agent: dischargeAgent, ops_agent: opsAgent };

/* --------------------------------------------------------------- supervisor */
// Specific resource words come before the generic "bed/ward" words, and the kind with the most matching words
// wins. Before, "move the infusion pump to ward 3" or "nurse cover for the ICU ward" went to bed assignment
// because "ward" was tested first.
const KEYWORDS = [
  [/discharg/gi, "DISCHARGE_COMPLETION"],
  [/transfer|handoff/gi, "TRANSFER_COORDINATION"],
  [/equipment|ventilator|pump|wheelchair|monitor|infusion/gi, "EQUIPMENT_ALLOCATION"],
  [/staff|shift|roster|coverage|cover\b|nurse/gi, "STAFF_COVERAGE"],
  [/\bbeds?\b|\bwards?\b|admission/gi, "BED_ASSIGNMENT"],
];

export function interpretRequest(kind, text) {
  if (kind) return { kind, method: "explicit", confidence: 1 };
  const scored = KEYWORDS.map(([re, k], order) => ({ kind: k, order, hits: (String(text ?? "").match(re) ?? []).length })).filter((x) => x.hits > 0);
  scored.sort((a, b) => b.hits - a.hits || a.order - b.order);
  if (scored.length) return { kind: scored[0].kind, method: "keyword", confidence: scored.length > 1 && scored[1].hits === scored[0].hits ? 0.55 : 0.7 };
  return { kind: "OPS_REVIEW", method: "default", confidence: 0.5 };
}

const PRIMARY = { BED_ASSIGNMENT: "bed_agent", EQUIPMENT_ALLOCATION: "equipment_agent", STAFF_COVERAGE: "staff_agent", TRANSFER_COORDINATION: "transfer_agent", DISCHARGE_COMPLETION: "discharge_agent" };

// Task graph with explicit dependencies. Independent tasks run in parallel.
export function planTasks(kind) {
  if (kind === "OPS_REVIEW") return [{ taskKey: "ops_analysis", agentKey: "ops_agent", dependsOn: [] }, { taskKey: "consolidate", agentKey: "supervisor", dependsOn: ["ops_analysis"] }];
  const primary = PRIMARY[kind];
  const tasks = [
    { taskKey: `${primary}_analysis`, agentKey: primary, dependsOn: [] },
    { taskKey: "ops_context", agentKey: "ops_agent", dependsOn: [] },
  ];
  const deps = tasks.map((t) => t.taskKey);
  if (kind === "TRANSFER_COORDINATION") {
    tasks.push({ taskKey: "bed_capacity", agentKey: "bed_agent", dependsOn: [] });
    deps.push("bed_capacity");
  }
  tasks.push({ taskKey: "consolidate", agentKey: "supervisor", dependsOn: deps });
  return tasks;
}

export function agentInputFor(task, kind, params) {
  if (task.agentKey === "bed_agent" && kind === "TRANSFER_COORDINATION") {
    const to = params.newTransfer?.toWardId;
    return { requirement: to ? { wardId: to } : {}, requestRef: "capacity-probe" };
  }
  return params;
}
