// Independent, deterministic verification engine.
// It never trusts agent claims: every check re-reads authoritative rows from the database.
// Agents and API handlers call verifyAction(); the engine has no dependency on agent code.
import { and, eq, gt, inArray, lt, ne, or, isNull, sql } from "drizzle-orm";
import {
  approvalRequests,
  bedAssignments,
  bedReservations,
  beds,
  dischargeAuthorizations,
  dischargeTasks,
  equipment,
  equipmentCustodyEvents,
  equipmentMaintenance,
  equipmentReservations,
  staff,
  staffQualifications,
  staffShifts,
  transferApprovals,
  transferRequests,
  transportRequests,
  verificationResults,
  wards,
} from "../db/schema";
import { expireBedReservations, getSettings, liveBedReservation, userHasPermission } from "./core";

export const VERIFIER_ID = "medflow-verification-engine/1.0";

export const APPROVAL_PERMISSION = {
  RESERVE_BED: "beds:assign",
  ASSIGN_BED: "beds:assign",
  RESERVE_EQUIPMENT: "equipment:reserve",
  ASSIGN_STAFF: "staff:assign",
  CREATE_TRANSFER: "transfers:manage",
  ADVANCE_TRANSFER: "transfers:manage",
  COMPLETE_DISCHARGE_LOGISTICS: "discharge:complete",
};

export const ev = (table, id, field, value) => ({ table, id: id ?? null, field: field ?? null, value: value ?? null });

class Report {
  constructor() {
    this.reasons = [];
    this.evidence = [];
  }
  add(kind, code, message, evidence = []) {
    this.reasons.push({ kind, code, message, evidence });
    for (const e of evidence) this.evidence.push(e);
    return this;
  }
  pass(code, message, evidence) { return this.add("PASS", code, message, evidence); }
  info(code, message, evidence) { return this.add("INFO", code, message, evidence); }
  fail(code, message, evidence) { return this.add("FAIL", code, message, evidence); }
  review(code, message, evidence) { return this.add("REVIEW", code, message, evidence); }
  missing(code, message, evidence) { return this.add("MISSING", code, message, evidence); }
  get status() {
    const kinds = new Set(this.reasons.map((r) => r.kind));
    if (kinds.has("FAIL")) return "REJECTED";
    if (kinds.has("MISSING")) return "INSUFFICIENT_EVIDENCE";
    if (kinds.has("REVIEW")) return "NEEDS_REVIEW";
    return "VERIFIED";
  }
  get halted() { return this.reasons.some((r) => r.kind === "FAIL" && r.halt); }
  haltFail(code, message, evidence) {
    this.add("FAIL", code, message, evidence);
    this.reasons[this.reasons.length - 1].halt = true;
    return this;
  }
  toJSON() {
    return { status: this.status, reasons: this.reasons.map(({ halt, ...r }) => r), evidence: this.evidence };
  }
}

/* --------------------------------------------------------------- approvals */
async function resolveApprover(executor, hospitalId, approval) {
  if (!approval) return { kind: "none" };
  if (approval.deferred) return { kind: "deferred" };
  if (approval.approvalRequestId) {
    const [a] = await executor
      .select()
      .from(approvalRequests)
      .where(and(eq(approvalRequests.id, approval.approvalRequestId), eq(approvalRequests.hospitalId, hospitalId)));
    if (!a) return { kind: "invalid", message: "Approval request not found", evidence: [ev("approval_requests", approval.approvalRequestId, "id", null)] };
    if (a.status !== "APPROVED" || !a.decidedBy) {
      return { kind: "invalid", message: `Approval request status is ${a.status}`, evidence: [ev("approval_requests", a.id, "status", a.status)] };
    }
    return { kind: "approved", userId: a.decidedBy, evidence: [ev("approval_requests", a.id, "status", "APPROVED"), ev("users", a.decidedBy, "decided_by", null)], approvalRequest: a };
  }
  // Approvals are only accepted from a decided approval request. A bare user id is never trusted as an approval.
  return { kind: "none" };
}

async function checkApproval(rep, executor, hospitalId, approval, permission, { required, label = "approval" }) {
  if (!required) return rep.info("APPROVAL_NOT_REQUIRED", `No ${label} required for this action`);
  const who = await resolveApprover(executor, hospitalId, approval);
  if (who.kind === "deferred") return rep.info("APPROVAL_DEFERRED", `Human ${label} is enforced at the approval gate and re-verified at commit`);
  if (who.kind === "none") return rep.review("APPROVAL_MISSING", `Required ${label} (${permission}) is not present`);
  if (who.kind === "invalid") return rep.review("APPROVAL_INVALID", who.message, who.evidence);
  const ok = await userHasPermission(executor, who.userId, permission);
  if (!ok) return rep.fail("APPROVER_NOT_AUTHORIZED", `Approving user lacks permission ${permission}`, who.evidence);
  rep.approverUserId = who.userId;
  return rep.pass("APPROVAL_PRESENT", `${label} recorded by user holding ${permission}`, who.evidence);
}

/* -------------------------------------------------------------------- beds */
export async function verifyBed(executor, p) {
  const rep = new Report();
  const { hospitalId, bedId, action = "RESERVE", requirement, requireConstraints = false, approval, approvalRequired = false, reservationId, lock = false } = p;

  const [bedProbe] = await executor.select({ wardId: beds.wardId }).from(beds).where(and(eq(beds.id, bedId), eq(beds.hospitalId, hospitalId)));
  if (!bedProbe) return rep.haltFail("BED_NOT_FOUND", "Bed does not exist in this hospital", [ev("beds", bedId, "id", null)]);

  // Lock order: ward -> bed. Serialises capacity checks per ward and assignments per bed.
  let wardQ = executor.select().from(wards).where(eq(wards.id, bedProbe.wardId));
  if (lock) wardQ = wardQ.for("update");
  const [ward] = await wardQ;
  let bedQ = executor.select().from(beds).where(and(eq(beds.id, bedId), eq(beds.hospitalId, hospitalId)));
  if (lock) bedQ = bedQ.for("update");
  const [bed] = await bedQ;
  if (lock) await expireBedReservations(executor, hospitalId, { wardId: ward.id });
  rep.pass("BED_EXISTS", `Bed ${bed.label} exists`, [ev("beds", bed.id, "id", bed.id)]);

  if (!bed.isActive || bed.deletedAt) rep.fail("BED_INACTIVE", "Bed is not active", [ev("beds", bed.id, "is_active", bed.isActive)]);
  else rep.pass("BED_ACTIVE", "Bed is active", [ev("beds", bed.id, "is_active", true)]);

  if (bed.status !== "AVAILABLE") {
    rep.fail(bed.status === "OCCUPIED" ? "BED_OCCUPIED" : "BED_NOT_AVAILABLE", `Bed status is ${bed.status}`, [ev("beds", bed.id, "status", bed.status)]);
  } else rep.pass("BED_AVAILABLE", "Bed status is AVAILABLE", [ev("beds", bed.id, "status", "AVAILABLE")]);

  const [activeAssign] = await executor.select().from(bedAssignments).where(and(eq(bedAssignments.bedId, bed.id), eq(bedAssignments.status, "ACTIVE")));
  if (activeAssign) rep.fail("BED_ALREADY_ASSIGNED", "Bed already has an active assignment", [ev("bed_assignments", activeAssign.id, "status", "ACTIVE")]);

  const [activeRes] = await executor.select().from(bedReservations).where(and(eq(bedReservations.bedId, bed.id), liveBedReservation()));
  if (action === "RESERVE") {
    if (activeRes) rep.fail("BED_ALREADY_RESERVED", "Bed already has an active reservation", [ev("bed_reservations", activeRes.id, "status", "ACTIVE")]);
    else rep.pass("NO_CONFLICTING_RESERVATION", "No active reservation on this bed");
  } else {
    if (!activeRes || (reservationId && activeRes.id !== reservationId)) {
      rep.fail("RESERVATION_MISSING", "Assignment requires the bed's active reservation", [ev("bed_reservations", reservationId, "status", activeRes?.status ?? null)]);
    } else rep.pass("RESERVATION_PRESENT", "Active reservation found for assignment", [ev("bed_reservations", activeRes.id, "status", "ACTIVE")]);
  }

  // Operational eligibility: only against constraints recorded in the request (never inferred clinically).
  const hasReq = requirement && (requirement.bedType || requirement.isolationRequired || requirement.wardId || requirement.monitoringRequired);
  if (!hasReq) {
    if (requireConstraints) rep.missing("ELIGIBILITY_CONSTRAINTS_MISSING", "No recorded operational placement requirement was supplied; eligibility cannot be verified");
    else rep.info("NO_CONSTRAINTS_RECORDED", "No operational constraints were recorded on the request");
  } else {
    if (requirement.wardId && requirement.wardId !== bed.wardId) rep.fail("WARD_MISMATCH", "Bed is not in the requested ward", [ev("beds", bed.id, "ward_id", bed.wardId)]);
    if (requirement.bedType && requirement.bedType !== bed.bedType) rep.fail("BED_TYPE_MISMATCH", `Required bed type ${requirement.bedType}, bed is ${bed.bedType}`, [ev("beds", bed.id, "bed_type", bed.bedType)]);
    if (requirement.isolationRequired && !bed.hasIsolation) rep.fail("ISOLATION_CAPABILITY_MISSING", "Isolation capability required but bed lacks it", [ev("beds", bed.id, "has_isolation", bed.hasIsolation)]);
    if (requirement.monitoringRequired && !bed.hasMonitoring) rep.fail("MONITORING_CAPABILITY_MISSING", "Monitoring capability required but bed lacks it", [ev("beds", bed.id, "has_monitoring", bed.hasMonitoring)]);
    if (!rep.reasons.some((r) => r.kind === "FAIL" && ["WARD_MISMATCH", "BED_TYPE_MISMATCH", "ISOLATION_CAPABILITY_MISSING", "MONITORING_CAPABILITY_MISSING"].includes(r.code))) {
      rep.pass("ELIGIBILITY_MET", "Bed meets the recorded operational constraints", [ev("beds", bed.id, "bed_type", bed.bedType)]);
    }
  }

  // Ward capacity (staffed/operational limit).
  const [{ n: occupied }] = await executor.select({ n: sql`count(*)::int` }).from(beds).where(and(eq(beds.wardId, ward.id), eq(beds.status, "OCCUPIED"), eq(beds.isActive, true)));
  const [{ n: reserved }] = await executor
    .select({ n: sql`count(*)::int` })
    .from(bedReservations)
    .innerJoin(beds, eq(beds.id, bedReservations.bedId))
    .where(and(eq(beds.wardId, ward.id), eq(beds.isActive, true), liveBedReservation()));
  const projected = occupied + reserved + (action === "RESERVE" ? 1 : 0);
  const capEv = [ev("wards", ward.id, "capacity_limit", ward.capacityLimit), ev("beds", null, `occupied_in_ward:${ward.code}`, occupied), ev("bed_reservations", null, `active_in_ward:${ward.code}`, reserved)];
  if (projected > ward.capacityLimit) rep.fail("WARD_CAPACITY_EXCEEDED", `Ward ${ward.code} would hold ${projected} of ${ward.capacityLimit} permitted`, capEv);
  else rep.pass("WITHIN_CAPACITY", `Ward ${ward.code} load ${projected}/${ward.capacityLimit}`, capEv);

  if (action === "ASSIGN") {
    const s = await getSettings(hospitalId, executor);
    await checkApproval(rep, executor, hospitalId, approval, "beds:assign", { required: s["bed.require_assignment_approval"] || approvalRequired, label: "bed assignment approval" });
  } else {
    await checkApproval(rep, executor, hospitalId, approval, "beds:assign", { required: approvalRequired, label: "reservation approval" });
  }
  rep.meta = { bed, ward };
  return rep;
}

/* ------------------------------------------------------------------- staff */
const CHECKOUT_LEAD_MS = 30 * 60_000;
const overlapHours = (aS, aE, bS, bE) => Math.max(0, (Math.min(aE, bE) - Math.max(aS, bS)) / 3600_000);

export async function verifyStaff(executor, p) {
  const rep = new Report();
  const { hospitalId, shiftId, staffId, approval, approvalRequired = false, lock = false } = p;
  const s = await getSettings(hospitalId, executor);

  let shiftQ = executor.select().from(staffShifts).where(and(eq(staffShifts.id, shiftId), eq(staffShifts.hospitalId, hospitalId)));
  if (lock) shiftQ = shiftQ.for("update");
  const [shift] = await shiftQ;
  if (!shift) return rep.haltFail("SHIFT_NOT_FOUND", "Shift does not exist", [ev("staff_shifts", shiftId, "id", null)]);
  if (shift.status === "CANCELLED") rep.fail("SHIFT_CANCELLED", "Shift is cancelled", [ev("staff_shifts", shift.id, "status", shift.status)]);
  if (shift.status === "ASSIGNED" && shift.staffId !== staffId) rep.fail("SHIFT_ALREADY_ASSIGNED", "Shift is already assigned to another staff member", [ev("staff_shifts", shift.id, "staff_id", shift.staffId)]);

  let staffQ = executor.select().from(staff).where(and(eq(staff.id, staffId), eq(staff.hospitalId, hospitalId)));
  if (lock) staffQ = staffQ.for("update"); // serialises concurrent assignments for one person
  const [member] = await staffQ;
  if (!member || member.deletedAt) return rep.haltFail("STAFF_NOT_FOUND", "Staff member does not exist", [ev("staff", staffId, "id", null)]);
  rep.pass("STAFF_EXISTS", `Staff ${member.employeeCode} exists`, [ev("staff", member.id, "employee_code", member.employeeCode)]);

  if (!member.isAvailable) rep.fail("STAFF_UNAVAILABLE", "Staff member is marked unavailable", [ev("staff", member.id, "is_available", false)]);
  else rep.pass("STAFF_AVAILABLE", "Staff member is available", [ev("staff", member.id, "is_available", true)]);

  if (shift.requiredQualification) {
    const [q] = await executor
      .select()
      .from(staffQualifications)
      .where(and(eq(staffQualifications.staffId, member.id), eq(staffQualifications.code, shift.requiredQualification), or(isNull(staffQualifications.expiresAt), gt(staffQualifications.expiresAt, shift.startsAt))));
    if (!q) rep.fail("QUALIFICATION_MISSING", `No valid recorded qualification ${shift.requiredQualification}`, [ev("staff_qualifications", null, "code", shift.requiredQualification)]);
    else rep.pass("QUALIFICATION_MET", `Qualification ${q.code} recorded and valid`, [ev("staff_qualifications", q.id, "code", q.code)]);
  } else rep.info("NO_QUALIFICATION_REQUIRED", "Shift has no required qualification");

  const durationH = (shift.endsAt - shift.startsAt) / 3600_000;
  if (durationH > member.maxShiftHours) rep.fail("MAX_SHIFT_LENGTH_EXCEEDED", `Shift is ${durationH}h, limit ${member.maxShiftHours}h`, [ev("staff", member.id, "max_shift_hours", member.maxShiftHours)]);

  const restMs = Number(s["staff.min_rest_hours"]) * 3600_000;
  const nearby = await executor
    .select()
    .from(staffShifts)
    .where(
      and(
        eq(staffShifts.staffId, member.id),
        eq(staffShifts.status, "ASSIGNED"),
        ne(staffShifts.id, shift.id),
        lt(staffShifts.startsAt, new Date(shift.endsAt.getTime() + restMs)),
        gt(staffShifts.endsAt, new Date(shift.startsAt.getTime() - restMs)),
      ),
    );
  const overlaps = nearby.filter((o) => o.startsAt < shift.endsAt && o.endsAt > shift.startsAt);
  const restViol = nearby.filter((o) => !overlaps.includes(o));
  if (overlaps.length) rep.fail("SHIFT_OVERLAP", `Overlaps ${overlaps.length} existing shift(s)`, overlaps.map((o) => ev("staff_shifts", o.id, "starts_at..ends_at", `${o.startsAt.toISOString()}..${o.endsAt.toISOString()}`)));
  else rep.pass("NO_SHIFT_OVERLAP", "No overlapping assigned shift");
  if (restViol.length) rep.fail("REST_PERIOD_VIOLATION", `Less than ${s["staff.min_rest_hours"]}h rest vs ${restViol.length} adjacent shift(s)`, restViol.map((o) => ev("staff_shifts", o.id, "starts_at..ends_at", `${o.startsAt.toISOString()}..${o.endsAt.toISOString()}`)));

  const wkStart = new Date(shift.endsAt.getTime() - 7 * 86400_000);
  const weekShifts = await executor
    .select()
    .from(staffShifts)
    .where(and(eq(staffShifts.staffId, member.id), eq(staffShifts.status, "ASSIGNED"), ne(staffShifts.id, shift.id), gt(staffShifts.endsAt, wkStart), lt(staffShifts.startsAt, shift.endsAt)));
  const hours = weekShifts.reduce((a, o) => a + overlapHours(o.startsAt, o.endsAt, wkStart, shift.endsAt), 0) + overlapHours(shift.startsAt, shift.endsAt, wkStart, shift.endsAt);
  const hEv = [ev("staff", member.id, "max_weekly_hours", member.maxWeeklyHours), ev("staff_shifts", null, "rolling_7d_hours", Math.round(hours * 10) / 10)];
  if (hours > member.maxWeeklyHours) rep.fail("WEEKLY_HOURS_EXCEEDED", `Would work ${hours.toFixed(1)}h in 7 days (limit ${member.maxWeeklyHours}h)`, hEv);
  else if (hours >= member.maxWeeklyHours * Number(s["staff.hours_warning_ratio"])) rep.review("WEEKLY_HOURS_NEAR_LIMIT", `Would work ${hours.toFixed(1)}h of ${member.maxWeeklyHours}h`, hEv);
  else rep.pass("WITHIN_WEEKLY_HOURS", `${hours.toFixed(1)}h of ${member.maxWeeklyHours}h in rolling 7 days`, hEv);

  await checkApproval(rep, executor, hospitalId, approval, "staff:assign", { required: approvalRequired, label: "assignment approval" });
  if (shift.requiresSupervisorApproval) {
    const who = await resolveApprover(executor, hospitalId, approval);
    if (who.kind === "deferred") rep.info("SUPERVISOR_APPROVAL_DEFERRED", "Supervisor approval enforced at the approval gate");
    else if (who.kind === "approved" && (await userHasPermission(executor, who.userId, "staff:approve"))) {
      rep.approverUserId = who.userId;
      rep.pass("SUPERVISOR_APPROVED", "Supervisor approval recorded", who.evidence);
    }
    else rep.review("SUPERVISOR_APPROVAL_REQUIRED", "Shift requires supervisor approval (staff:approve) which is not present", [ev("staff_shifts", shift.id, "requires_supervisor_approval", true)]);
  }
  rep.meta = { shift, member };
  return rep;
}

/* --------------------------------------------------------------- equipment */
export async function verifyEquipment(executor, p) {
  const rep = new Report();
  const { hospitalId, equipmentId, startsAt, endsAt, action = "RESERVE", reservationId, approval, approvalRequired = false, lock = false } = p;
  let q = executor.select().from(equipment).where(and(eq(equipment.id, equipmentId), eq(equipment.hospitalId, hospitalId)));
  if (lock) q = q.for("update");
  const [item] = await q;
  if (!item || item.deletedAt) return rep.haltFail("EQUIPMENT_NOT_FOUND", "Equipment identifier does not exist", [ev("equipment", equipmentId, "id", null)]);
  rep.pass("EQUIPMENT_EXISTS", `Equipment ${item.assetTag} exists`, [ev("equipment", item.id, "asset_tag", item.assetTag)]);

  if (action === "RESERVE") {
    const s = new Date(startsAt), e = new Date(endsAt);
    if (!(s < e) || Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return rep.haltFail("INVALID_WINDOW", "Reservation window is invalid");
    if (e - s > 14 * 86400_000) rep.fail("WINDOW_TOO_LONG", "Reservation window exceeds 14 days");

    if (item.status === "RETIRED") rep.fail("EQUIPMENT_RETIRED", "Equipment is retired", [ev("equipment", item.id, "status", item.status)]);
    if (item.status === "MAINTENANCE") rep.fail("MAINTENANCE_RESTRICTION", "Equipment status is MAINTENANCE", [ev("equipment", item.id, "status", "MAINTENANCE")]);
    const maint = await executor
      .select()
      .from(equipmentMaintenance)
      .where(and(eq(equipmentMaintenance.equipmentId, item.id), inArray(equipmentMaintenance.status, ["SCHEDULED", "IN_PROGRESS"]), lt(equipmentMaintenance.startsAt, e), or(isNull(equipmentMaintenance.expectedEndAt), gt(equipmentMaintenance.expectedEndAt, s))));
    if (maint.length) rep.fail("MAINTENANCE_RESTRICTION", `${maint.length} maintenance record(s) overlap the window`, maint.map((m) => ev("equipment_maintenance", m.id, "status", m.status)));
    else if (item.status !== "MAINTENANCE") rep.pass("NO_MAINTENANCE_RESTRICTION", "No maintenance restriction in the window");

    if (item.status === "IN_USE" && s <= new Date()) rep.fail("EQUIPMENT_IN_USE", "Equipment is currently checked out", [ev("equipment", item.id, "status", "IN_USE")]);
    const conflicts = await executor
      .select()
      .from(equipmentReservations)
      .where(and(eq(equipmentReservations.equipmentId, item.id), inArray(equipmentReservations.status, ["ACTIVE", "CHECKED_OUT"]), lt(equipmentReservations.startsAt, e), gt(equipmentReservations.endsAt, s)));
    if (conflicts.length) rep.fail("RESERVATION_CONFLICT", `${conflicts.length} conflicting reservation(s)`, conflicts.map((c) => ev("equipment_reservations", c.id, "starts_at..ends_at", `${c.startsAt.toISOString()}..${c.endsAt.toISOString()}`)));
    else rep.pass("NO_RESERVATION_CONFLICT", "No overlapping reservation");
  } else {
    const [r] = await executor.select().from(equipmentReservations).where(and(eq(equipmentReservations.id, reservationId ?? "00000000-0000-0000-0000-000000000000"), eq(equipmentReservations.equipmentId, item.id)));
    const need = action === "CHECKOUT" ? "ACTIVE" : "CHECKED_OUT";
    if (!r) rep.fail("RESERVATION_NOT_FOUND", "Reservation does not exist for this equipment");
    else if (r.status !== need) rep.fail("RESERVATION_STATE_INVALID", `Reservation is ${r.status}; ${action} requires ${need}`, [ev("equipment_reservations", r.id, "status", r.status)]);
    else rep.pass("RESERVATION_STATE_VALID", `Reservation is ${r.status}`, [ev("equipment_reservations", r.id, "status", r.status)]);
    if (action === "CHECKOUT" && r) {
      // Checkout is only allowed inside the booked window (with a short lead time), so a unit cannot be taken
      // days early or after the booking ended and run into someone else's reservation.
      const now = Date.now();
      const window = ev("equipment_reservations", r.id, "starts_at..ends_at", `${r.startsAt.toISOString()}..${r.endsAt.toISOString()}`);
      if (now < r.startsAt.getTime() - CHECKOUT_LEAD_MS) rep.fail("OUTSIDE_RESERVATION_WINDOW", "Reservation window has not started yet", [window]);
      else if (now > r.endsAt.getTime()) rep.fail("OUTSIDE_RESERVATION_WINDOW", "Reservation window has ended", [window]);
      else rep.pass("WITHIN_RESERVATION_WINDOW", "Checkout is within the reserved window", [window]);
    }
    if (action === "CHECKOUT" && item.status !== "AVAILABLE") rep.fail("EQUIPMENT_NOT_AVAILABLE", `Equipment status is ${item.status}`, [ev("equipment", item.id, "status", item.status)]);
  }
  await checkApproval(rep, executor, hospitalId, approval, "equipment:reserve", { required: approvalRequired, label: "equipment approval" });
  rep.meta = { item };
  return rep;
}

// Post-write check executed inside the commit transaction: custody record must exist.
export async function verifyCustodyRecorded(executor, { equipmentId, reservationId, eventType }) {
  const [c] = await executor
    .select()
    .from(equipmentCustodyEvents)
    .where(and(eq(equipmentCustodyEvents.equipmentId, equipmentId), eq(equipmentCustodyEvents.reservationId, reservationId), eq(equipmentCustodyEvents.eventType, eventType)));
  return c ?? null;
}

/* --------------------------------------------------------------- transfers */
const TRANSFER_ORDER = ["REQUESTED", "APPROVED", "ACCEPTED", "IN_TRANSIT", "COMPLETED"];

export async function verifyTransferCreation(executor, p) {
  const rep = new Report();
  const { hospitalId, externalRef, fromWardId, toWardId, idempotencyKey } = p;
  if (!externalRef) return rep.haltFail("REF_MISSING", "Transfer reference is required");
  const found = await executor.select().from(wards).where(and(eq(wards.hospitalId, hospitalId), inArray(wards.id, [fromWardId, toWardId])));
  if (found.length < (fromWardId === toWardId ? 1 : 2)) rep.fail("WARD_NOT_FOUND", "Sending or receiving ward does not exist in this hospital");
  else rep.pass("WARDS_EXIST", "Sending and receiving wards exist", found.map((w) => ev("wards", w.id, "code", w.code)));
  if (fromWardId === toWardId) rep.fail("SAME_WARD", "Sending and receiving ward must differ");
  const [dup] = await executor.select().from(transferRequests).where(and(eq(transferRequests.hospitalId, hospitalId), eq(transferRequests.externalRef, externalRef)));
  if (dup && !(idempotencyKey && dup.idempotencyKey === idempotencyKey)) rep.fail("DUPLICATE_TRANSFER_REF", "A transfer with this reference already exists", [ev("transfer_requests", dup.id, "external_ref", externalRef)]);
  else rep.pass("TRANSFER_REF_UNIQUE", "Transfer reference is unique or an idempotent replay");
  return rep;
}

export async function verifyTransfer(executor, p) {
  const rep = new Report();
  const { hospitalId, transferId, targetStatus, approval, approvalRequired = false, lock = false } = p;
  let q = executor.select().from(transferRequests).where(and(eq(transferRequests.id, transferId), eq(transferRequests.hospitalId, hospitalId)));
  if (lock) q = q.for("update");
  const [t] = await q;
  if (!t) return rep.haltFail("TRANSFER_NOT_FOUND", "Transfer request does not exist", [ev("transfer_requests", transferId, "id", null)]);
  rep.pass("TRANSFER_EXISTS", `Transfer ${t.externalRef} exists`, [ev("transfer_requests", t.id, "status", t.status)]);

  if (targetStatus === "CANCELLED") {
    if (["COMPLETED", "CANCELLED"].includes(t.status)) rep.fail("INVALID_TRANSITION", `Cannot cancel a ${t.status} transfer`);
    return rep;
  }
  const cur = TRANSFER_ORDER.indexOf(t.status), tgt = TRANSFER_ORDER.indexOf(targetStatus);
  if (cur < 0) return rep.fail("INVALID_TRANSITION", `Transfer is ${t.status}`, [ev("transfer_requests", t.id, "status", t.status)]);
  if (tgt !== cur + 1) rep.fail("INVALID_TRANSITION", `Cannot move ${t.status} → ${targetStatus}`, [ev("transfer_requests", t.id, "status", t.status)]);

  const s = await getSettings(hospitalId, executor);
  const required = s["transfer.required_approvals"];
  const given = await executor.select().from(transferApprovals).where(eq(transferApprovals.transferId, t.id));
  const missing = required.filter((r) => !given.some((g) => g.approvalType === r));
  if (tgt >= 1) {
    if (missing.length) rep.fail("APPROVALS_INCOMPLETE", `Missing administrative approvals: ${missing.join(", ")}`, [ev("transfer_approvals", null, "missing", missing.join(","))]);
    else rep.pass("APPROVALS_COMPLETE", "All required administrative approvals recorded", given.map((g) => ev("transfer_approvals", g.id, "approval_type", g.approvalType)));
  }
  if (tgt >= 3) {
    if (!t.receivingAckAt) rep.fail("RECEIVING_NOT_ACKNOWLEDGED", "Receiving unit has not acknowledged", [ev("transfer_requests", t.id, "receiving_ack_at", null)]);
    else rep.pass("RECEIVING_ACKNOWLEDGED", "Receiving unit acknowledged", [ev("transfer_requests", t.id, "receiving_ack_at", t.receivingAckAt.toISOString())]);
    const [res] = await executor
      .select({ n: sql`count(*)::int` })
      .from(bedReservations)
      .innerJoin(beds, eq(beds.id, bedReservations.bedId))
      .where(and(eq(bedReservations.hospitalId, hospitalId), eq(bedReservations.requestRef, t.externalRef), liveBedReservation(), eq(beds.wardId, t.toWardId)));
    const [free] = await executor
      .select({ n: sql`count(*)::int` })
      .from(beds)
      .where(and(eq(beds.wardId, t.toWardId), eq(beds.status, "AVAILABLE"), eq(beds.isActive, true), sql`not exists (select 1 from bed_reservations r where r.bed_id = ${beds.id} and r.status = 'ACTIVE' and (r.expires_at is null or r.expires_at > now()))`));
    if (res.n > 0 || free.n > 0) rep.pass("RESOURCE_AVAILABLE", `Receiving ward has ${res.n ? "a reserved bed" : free.n + " free bed(s)"}`, [ev("beds", null, "receiving_ward_free", free.n), ev("bed_reservations", null, "reserved_for_transfer", res.n)]);
    else rep.fail("RECEIVING_RESOURCE_UNAVAILABLE", "No reserved or free bed in the receiving ward", [ev("beds", null, "receiving_ward_free", 0)]);
  }
  if (tgt >= 4) {
    if (!t.handoffRecordedAt || !t.handoffAckBy) rep.fail("HANDOFF_RECORD_MISSING", "Completion requires a recorded and acknowledged handoff", [ev("transfer_requests", t.id, "handoff_recorded_at", t.handoffRecordedAt?.toISOString() ?? null)]);
    else rep.pass("HANDOFF_RECORDED", "Handoff recorded and acknowledged", [ev("transfer_requests", t.id, "handoff_recorded_at", t.handoffRecordedAt.toISOString())]);
  }
  await checkApproval(rep, executor, hospitalId, approval, "transfers:manage", { required: approvalRequired, label: "transfer approval" });
  rep.meta = { transfer: t };
  return rep;
}

/* --------------------------------------------------------------- discharge */
export async function verifyDischarge(executor, p) {
  const rep = new Report();
  const { hospitalId, dischargeId, approval, approvalRequired = true, lock = false } = p;
  let q = executor.select().from(dischargeAuthorizations).where(and(eq(dischargeAuthorizations.id, dischargeId), eq(dischargeAuthorizations.hospitalId, hospitalId)));
  if (lock) q = q.for("update");
  const [d] = await q;
  if (!d) return rep.haltFail("DISCHARGE_NOT_FOUND", "Discharge record does not exist", [ev("discharge_authorizations", dischargeId, "id", null)]);

  if (d.status === "LOGISTICS_COMPLETE") rep.fail("ALREADY_COMPLETE", "Discharge logistics are already complete", [ev("discharge_authorizations", d.id, "status", d.status)]);
  else if (d.status !== "AUTHORIZED" || !d.authorizedAt || !d.authorizedByRef) {
    return rep.haltFail("NO_CLINICAL_AUTHORIZATION", `No clinician-authorized discharge is recorded (status ${d.status}). MedFlow never makes or overrides clinical discharge decisions.`, [ev("discharge_authorizations", d.id, "status", d.status), ev("discharge_authorizations", d.id, "authorized_at", d.authorizedAt?.toISOString() ?? null)]);
  } else rep.pass("CLINICIAN_AUTHORIZATION_RECORDED", "Clinician authorization reference recorded", [ev("discharge_authorizations", d.id, "authorized_by_ref", d.authorizedByRef), ev("discharge_authorizations", d.id, "authorized_at", d.authorizedAt.toISOString())]);

  const tasks = await executor.select().from(dischargeTasks).where(eq(dischargeTasks.dischargeId, d.id));
  const open = tasks.filter((t) => t.status !== "DONE");
  if (open.length) rep.fail("ADMIN_STEPS_INCOMPLETE", `${open.length} administrative step(s) incomplete: ${open.map((t) => t.taskType).join(", ")}`, open.map((t) => ev("discharge_tasks", t.id, "status", t.status)));
  else rep.pass("ADMIN_STEPS_COMPLETE", `${tasks.length} administrative step(s) complete`, tasks.map((t) => ev("discharge_tasks", t.id, "status", "DONE")));

  if (d.transportRequired) {
    const tr = await executor.select().from(transportRequests).where(and(eq(transportRequests.dischargeId, d.id), inArray(transportRequests.status, ["CONFIRMED", "COMPLETED"])));
    if (!tr.length) rep.fail("TRANSPORT_NOT_CONFIRMED", "Transport is required but not confirmed", [ev("transport_requests", null, "confirmed_for_discharge", 0)]);
    else rep.pass("TRANSPORT_CONFIRMED", "Transport arrangement confirmed", tr.map((t) => ev("transport_requests", t.id, "status", t.status)));
  } else rep.info("TRANSPORT_NOT_REQUIRED", "No transport required");

  const eq_ = await executor.select().from(equipmentReservations).where(and(eq(equipmentReservations.dischargeId, d.id), inArray(equipmentReservations.status, ["ACTIVE", "CHECKED_OUT"])));
  if (eq_.length) rep.fail("EQUIPMENT_NOT_RETURNED", `${eq_.length} equipment reservation(s) not reconciled`, eq_.map((r) => ev("equipment_reservations", r.id, "status", r.status)));
  else rep.pass("EQUIPMENT_RECONCILED", "All equipment linked to this discharge is returned or released");

  await checkApproval(rep, executor, hospitalId, approval, "discharge:complete", { required: approvalRequired, label: "completion acknowledgement" });
  rep.meta = { discharge: d };
  return rep;
}

/* -------------------------------------------------------------- dispatcher */
export async function verifyAction(executor, hospitalId, action, opts = {}) {
  const base = { hospitalId, approval: opts.approval, approvalRequired: opts.approvalRequired ?? true, lock: opts.lock ?? false };
  const a = action.params ?? {};
  switch (action.type) {
    case "RESERVE_BED":
      return { category: "BED", subjectType: "bed", subjectId: a.bedId, report: await verifyBed(executor, { ...base, bedId: a.bedId, action: "RESERVE", requirement: a.requirement, requireConstraints: opts.requireConstraints ?? false }) };
    case "ASSIGN_BED":
      return { category: "BED", subjectType: "bed", subjectId: a.bedId, report: await verifyBed(executor, { ...base, bedId: a.bedId, action: "ASSIGN", requirement: a.requirement, reservationId: a.reservationId }) };
    case "ASSIGN_STAFF":
      return { category: "STAFF", subjectType: "staff_shift", subjectId: a.shiftId, report: await verifyStaff(executor, { ...base, shiftId: a.shiftId, staffId: a.staffId }) };
    case "RESERVE_EQUIPMENT":
      return { category: "EQUIPMENT", subjectType: "equipment", subjectId: a.equipmentId, report: await verifyEquipment(executor, { ...base, equipmentId: a.equipmentId, startsAt: a.startsAt, endsAt: a.endsAt, action: "RESERVE" }) };
    case "CREATE_TRANSFER":
      return { category: "TRANSFER", subjectType: "transfer", subjectId: a.externalRef, report: await verifyTransferCreation(executor, { hospitalId, externalRef: a.externalRef, fromWardId: a.fromWardId, toWardId: a.toWardId, idempotencyKey: opts.idempotencyKey }) };
    case "ADVANCE_TRANSFER":
      return { category: "TRANSFER", subjectType: "transfer", subjectId: a.transferId, report: await verifyTransfer(executor, { ...base, transferId: a.transferId, targetStatus: a.targetStatus }) };
    case "COMPLETE_DISCHARGE_LOGISTICS":
      return { category: "DISCHARGE", subjectType: "discharge", subjectId: a.dischargeId, report: await verifyDischarge(executor, { ...base, dischargeId: a.dischargeId }) };
    default: {
      const rep = new Report();
      rep.haltFail("UNKNOWN_ACTION", `Unsupported action type ${action.type}`);
      return { category: "UNKNOWN", subjectType: "unknown", subjectId: null, report: rep };
    }
  }
}

export async function recordVerification(executor, { hospitalId, executionId = null, source = "MANUAL", phase = "PRE_APPROVAL", action, verified }) {
  const json = verified.report.toJSON();
  const [row] = await executor
    .insert(verificationResults)
    .values({
      hospitalId,
      executionId,
      category: verified.category,
      actionType: action.type,
      subjectType: verified.subjectType,
      subjectId: verified.subjectId ? String(verified.subjectId) : null,
      source,
      phase,
      proposal: action,
      status: json.status,
      reasons: json.reasons,
      evidence: json.evidence,
      verifier: VERIFIER_ID,
    })
    .returning();
  return row;
}

// Findings from analytic agents must cite database evidence; unsupported claims are dropped, never invented.
export function verifyEvidenceBackedFindings(findings) {
  const accepted = [], rejected = [];
  for (const f of findings ?? []) {
    const ok = Array.isArray(f.evidence) && f.evidence.length > 0 && f.evidence.every((e) => e && e.table && (e.id != null || e.count != null || e.value != null));
    (ok ? accepted : rejected).push(f);
  }
  return { accepted, rejected };
}
