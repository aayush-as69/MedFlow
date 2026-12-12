// Transactional write-side services. Every mutation: lock rows -> independent verification -> write -> audit,
// all inside one database transaction. Rejected attempts persist their verification result and audit event.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "../db";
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
  staffShifts,
  transferApprovals,
  transferRequests,
  transportRequests,
  wards,
} from "../db/schema";
import { ApiError, audit, notFound, raiseNotification } from "./core";
import { APPROVAL_PERMISSION, recordVerification, verifyAction, verifyCustodyRecorded, verifyEquipment } from "./verification";

const pgCode = (e) => e?.code ?? e?.cause?.code;
const CONFLICT_CODES = /ALREADY|CONFLICT|OVERLAP|IN_USE|OCCUPIED|DUPLICATE/;
// Verification codes that only say "a second person has to approve this". When a manual action is held back for
// these reasons alone, MedFlow opens an approval request instead of rejecting the action.
const APPROVAL_ONLY_CODES = new Set(["APPROVAL_MISSING", "SUPERVISOR_APPROVAL_REQUIRED"]);

// Opens (or reuses) a pending approval request for a manual action. The requester can never decide it.
async function requestManualApproval(tx, ctx, action, vr, codes) {
  const requiredPermission = codes.includes("SUPERVISOR_APPROVAL_REQUIRED") ? "staff:approve" : APPROVAL_PERMISSION[action.type];
  const [existing] = await tx
    .select()
    .from(approvalRequests)
    .where(and(
      eq(approvalRequests.hospitalId, ctx.hospitalId), isNull(approvalRequests.executionId), eq(approvalRequests.status, "PENDING"),
      eq(approvalRequests.actionType, action.type), sql`${approvalRequests.proposedAction} @> ${JSON.stringify({ params: action.params })}::jsonb`,
    ));
  if (existing) return existing;
  const [row] = await tx
    .insert(approvalRequests)
    .values({ hospitalId: ctx.hospitalId, executionId: null, verificationId: vr.id, actionType: action.type, proposedAction: action, requiredPermission, requestedBy: ctx.userId ?? null })
    .returning();
  await audit(tx, ctx, { action: "approval.requested", entityType: "approval_request", entityId: row.id, details: { actionType: action.type, requiredPermission, verificationId: vr.id } });
  return row;
}

async function execute(ctx, action, o) {
  const { approval, approvalRequired = true, allowNeedsReview = false, requireConstraints = false, idempotencyKey, replay, write, entityType, auditAction, manual = false } = o;
  try {
    return await db.transaction(async (tx) => {
      if (replay) {
        const prior = await replay(tx);
        if (prior) return { ok: true, replayed: true, status: "VERIFIED", data: prior, verification: null };
      }
      const verified = await verifyAction(tx, ctx.hospitalId, action, { approval, approvalRequired, lock: true, requireConstraints, idempotencyKey });
      const status = verified.report.status;
      const vr = await recordVerification(tx, { hospitalId: ctx.hospitalId, executionId: ctx.executionId ?? null, source: ctx.source ?? "MANUAL", phase: ctx.phase ?? "COMMIT", action, verified });
      const committable = status === "VERIFIED" || (allowNeedsReview && status === "NEEDS_REVIEW");
      if (!committable) {
        const codes = verified.report.reasons.filter((r) => r.kind !== "PASS" && r.kind !== "INFO").map((r) => r.code);
        if (manual && status === "NEEDS_REVIEW" && codes.length && codes.every((c) => APPROVAL_ONLY_CODES.has(c))) {
          const approvalRequest = await requestManualApproval(tx, ctx, action, vr, codes);
          return { ok: false, awaitingApproval: true, status, verification: vr, codes, approvalRequest };
        }
        const conflict = codes.some((c) => CONFLICT_CODES.test(c));
        await audit(tx, ctx, { action: `${auditAction}.blocked`, entityType, entityId: verified.subjectId, outcome: conflict ? "CONFLICT" : "REJECTED", details: { verificationId: vr.id, status, codes, source: ctx.source ?? "MANUAL" } });
        if (verified.category === "DISCHARGE" && codes.includes("NO_CLINICAL_AUTHORIZATION")) {
          await raiseNotification(tx, ctx.hospitalId, {
            kind: "ESCALATION", severity: "CRITICAL", category: "DISCHARGE",
            title: "Discharge logistics blocked: no clinician authorization on record",
            body: "An attempt to complete discharge logistics was blocked. MedFlow does not make clinical discharge decisions; a clinician must authorize in the system of record.",
            entityType: "discharge_authorizations", entityId: verified.subjectId, dedupeKey: `discharge-noauth:${verified.subjectId}`,
          });
        }
        return { ok: false, status, conflict, verification: vr, codes };
      }
      const data = await write(tx, { ...(verified.report.meta ?? {}), approverUserId: verified.report.approverUserId ?? null });
      await audit(tx, ctx, { action: auditAction, entityType, entityId: verified.subjectId ?? data?.id, details: { resultId: data?.id, verificationId: vr.id, status, source: ctx.source ?? "MANUAL" } });
      return { ok: true, status, verification: vr, data };
    });
  } catch (e) {
    // 23505: unique index (one active hold per bed, idempotency keys). 23P01: exclusion constraint (overlapping
    // shift or equipment booking). Either means another request won the race.
    if (pgCode(e) === "23505" || pgCode(e) === "23P01") {
      const reason = pgCode(e) === "23P01" ? "overlap_constraint" : "unique_constraint";
      await audit(null, ctx, { action: `${auditAction}.blocked`, entityType, entityId: action.params?.bedId ?? action.params?.equipmentId ?? action.params?.shiftId ?? null, outcome: "CONFLICT", details: { reason, constraint: e?.cause?.constraint ?? e?.constraint } });
      return { ok: false, status: "REJECTED", conflict: true, verification: null, codes: [pgCode(e) === "23P01" ? "OVERLAP_CONSTRAINT_CONFLICT" : "UNIQUE_CONSTRAINT_CONFLICT"] };
    }
    throw e;
  }
}

// Convert a command result into an HTTP-friendly payload or throw.
export function unwrap(result, successLabel = "committed") {
  if (result.awaitingApproval) {
    const a = result.approvalRequest;
    return NextResponse.json(
      { status: "AWAITING_APPROVAL", verification: result.verification, approvalRequest: { id: a.id, requiredPermission: a.requiredPermission, status: a.status }, message: `Sent for approval: a second user holding ${a.requiredPermission} must approve this action` },
      { status: 202, headers: { "cache-control": "no-store" } },
    );
  }
  if (result.ok) return { status: result.status, replayed: !!result.replayed, verification: result.verification, data: result.data, message: successLabel };
  const notFoundCode = (result.codes ?? []).some((c) => /NOT_FOUND$/.test(c));
  const http = notFoundCode ? 404 : result.conflict ? 409 : 422;
  throw new ApiError(http, `VERIFICATION_${result.status}`, `Action was not committed: ${result.status}${result.codes?.length ? " (" + result.codes.join(", ") + ")" : ""}`, { verification: result.verification, codes: result.codes });
}

/* --------------------------------------------------------------------- beds */
export async function reserveBed(ctx, i) {
  return execute(
    ctx,
    { type: "RESERVE_BED", params: { bedId: i.bedId, requirement: i.requirement } },
    {
      approval: i.approval, approvalRequired: i.approvalRequired ?? false, allowNeedsReview: i.allowNeedsReview, requireConstraints: i.requireConstraints,
      idempotencyKey: i.idempotencyKey, entityType: "bed", auditAction: "bed.reserve",
      replay: i.idempotencyKey ? async (tx) => (await tx.select().from(bedReservations).where(and(eq(bedReservations.hospitalId, ctx.hospitalId), eq(bedReservations.idempotencyKey, i.idempotencyKey))))[0] : null,
      write: async (tx) => {
        const [r] = await tx
          .insert(bedReservations)
          .values({ hospitalId: ctx.hospitalId, bedId: i.bedId, requestRef: i.requestRef, requestedBy: ctx.userId ?? null, requiredBedType: i.requirement?.bedType ?? null, expiresAt: new Date(Date.now() + 4 * 3600_000), idempotencyKey: i.idempotencyKey ?? null })
          .returning();
        return r;
      },
    },
  );
}

export async function assignBed(ctx, i) {
  const [res] = await db.select().from(bedReservations).where(and(eq(bedReservations.id, i.reservationId), eq(bedReservations.hospitalId, ctx.hospitalId)));
  if (!res) throw notFound("Reservation");
  // Manual assignments carry no approval: the actor's own permission is checked by the API, and when the
  // hospital requires assignment approval a different user has to approve it (see requestManualApproval).
  const manual = i.approval === undefined;
  return execute(
    ctx,
    { type: "ASSIGN_BED", params: { bedId: res.bedId, reservationId: res.id, requirement: res.requiredBedType ? { bedType: res.requiredBedType } : undefined } },
    {
      approval: i.approval, approvalRequired: i.approvalRequired ?? !manual, manual, entityType: "bed", auditAction: "bed.assign",
      write: async (tx, meta) => {
        await tx.update(bedReservations).set({ status: "CONVERTED", updatedAt: new Date() }).where(eq(bedReservations.id, res.id));
        await tx.update(beds).set({ status: "OCCUPIED", version: sql`${beds.version} + 1`, updatedAt: new Date() }).where(eq(beds.id, res.bedId));
        const [a] = await tx
          .insert(bedAssignments)
          .values({ hospitalId: ctx.hospitalId, bedId: res.bedId, reservationId: res.id, assignmentRef: res.requestRef, assignedBy: ctx.userId ?? null, approvedBy: meta.approverUserId, approvalRequestId: i.approval?.approvalRequestId ?? null })
          .returning();
        return a;
      },
    },
  );
}

export async function releaseReservation(ctx, reservationId) {
  return db.transaction(async (tx) => {
    const [r] = await tx.select().from(bedReservations).where(and(eq(bedReservations.id, reservationId), eq(bedReservations.hospitalId, ctx.hospitalId))).for("update");
    if (!r) throw notFound("Reservation");
    if (r.status !== "ACTIVE") throw new ApiError(409, "INVALID_STATE", `Reservation is ${r.status}`);
    await tx.update(bedReservations).set({ status: "RELEASED", updatedAt: new Date() }).where(eq(bedReservations.id, r.id));
    await audit(tx, ctx, { action: "bed.reservation.release", entityType: "bed", entityId: r.bedId, details: { reservationId: r.id } });
    return { id: r.id, status: "RELEASED" };
  });
}

export async function setBedStatus(ctx, bedId, status) {
  return db.transaction(async (tx) => {
    const [bed] = await tx.select().from(beds).where(and(eq(beds.id, bedId), eq(beds.hospitalId, ctx.hospitalId))).for("update");
    if (!bed) throw notFound("Bed");
    const [asg] = await tx.select().from(bedAssignments).where(and(eq(bedAssignments.bedId, bed.id), eq(bedAssignments.status, "ACTIVE")));
    const [res] = await tx.select().from(bedReservations).where(and(eq(bedReservations.bedId, bed.id), eq(bedReservations.status, "ACTIVE")));
    if (asg) {
      if (status !== "CLEANING") throw new ApiError(409, "BED_OCCUPIED", "Occupied bed can only be released to CLEANING (ends the operational assignment)");
      await tx.update(bedAssignments).set({ status: "ENDED", endedAt: new Date(), updatedAt: new Date() }).where(eq(bedAssignments.id, asg.id));
    } else if (res && status !== "AVAILABLE") {
      throw new ApiError(409, "BED_RESERVED", "Release the active reservation before changing bed status");
    } else if (status === "OCCUPIED") {
      throw new ApiError(400, "VALIDATION_ERROR", "Beds become OCCUPIED only through a verified assignment");
    }
    await tx.update(beds).set({ status, version: sql`${beds.version} + 1`, updatedAt: new Date() }).where(eq(beds.id, bed.id));
    await audit(tx, ctx, { action: "bed.status", entityType: "bed", entityId: bed.id, details: { from: bed.status, to: status } });
    return { id: bed.id, status };
  });
}

/* -------------------------------------------------------------------- staff */
export async function assignStaff(ctx, i) {
  const manual = i.approval === undefined;
  return execute(
    ctx,
    { type: "ASSIGN_STAFF", params: { shiftId: i.shiftId, staffId: i.staffId } },
    {
      approval: i.approval, approvalRequired: i.approvalRequired ?? !manual, manual, allowNeedsReview: i.allowNeedsReview, entityType: "staff_shift", auditAction: "staff.assign",
      replay: async (tx) => {
        const [s] = await tx.select().from(staffShifts).where(and(eq(staffShifts.id, i.shiftId), eq(staffShifts.hospitalId, ctx.hospitalId)));
        return s && s.status === "ASSIGNED" && s.staffId === i.staffId && i.idempotent ? s : null;
      },
      write: async (tx, meta) => {
        const [s] = await tx
          .update(staffShifts)
          .set({ staffId: i.staffId, status: "ASSIGNED", approvedBy: meta.shift.requiresSupervisorApproval ? meta.approverUserId : null, version: sql`${staffShifts.version} + 1`, updatedAt: new Date() })
          .where(eq(staffShifts.id, i.shiftId))
          .returning();
        return s;
      },
    },
  );
}

export async function unassignShift(ctx, shiftId) {
  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(staffShifts).where(and(eq(staffShifts.id, shiftId), eq(staffShifts.hospitalId, ctx.hospitalId))).for("update");
    if (!s) throw notFound("Shift");
    if (s.status !== "ASSIGNED") throw new ApiError(409, "INVALID_STATE", `Shift is ${s.status}`);
    await tx.update(staffShifts).set({ staffId: null, status: "OPEN", approvedBy: null, version: sql`${staffShifts.version} + 1`, updatedAt: new Date() }).where(eq(staffShifts.id, s.id));
    await audit(tx, ctx, { action: "staff.unassign", entityType: "staff_shift", entityId: s.id, details: { previousStaffId: s.staffId } });
    return { id: s.id, status: "OPEN" };
  });
}

/* ---------------------------------------------------------------- equipment */
export async function reserveEquipment(ctx, i) {
  // The ward and discharge are stored on the reservation and later drive custody moves, so they have to belong
  // to the caller's hospital.
  if (i.wardId) {
    const [w] = await db.select({ id: wards.id }).from(wards).where(and(eq(wards.id, i.wardId), eq(wards.hospitalId, ctx.hospitalId)));
    if (!w) throw notFound("Ward");
  }
  if (i.dischargeId) {
    const [d] = await db.select({ id: dischargeAuthorizations.id }).from(dischargeAuthorizations).where(and(eq(dischargeAuthorizations.id, i.dischargeId), eq(dischargeAuthorizations.hospitalId, ctx.hospitalId)));
    if (!d) throw notFound("Discharge record");
  }
  return execute(
    ctx,
    { type: "RESERVE_EQUIPMENT", params: { equipmentId: i.equipmentId, startsAt: i.startsAt, endsAt: i.endsAt } },
    {
      approval: i.approval, approvalRequired: i.approvalRequired ?? false, allowNeedsReview: i.allowNeedsReview, idempotencyKey: i.idempotencyKey, entityType: "equipment", auditAction: "equipment.reserve",
      replay: i.idempotencyKey ? async (tx) => (await tx.select().from(equipmentReservations).where(and(eq(equipmentReservations.hospitalId, ctx.hospitalId), eq(equipmentReservations.idempotencyKey, i.idempotencyKey))))[0] : null,
      write: async (tx) => {
        const [r] = await tx
          .insert(equipmentReservations)
          .values({ hospitalId: ctx.hospitalId, equipmentId: i.equipmentId, wardId: i.wardId ?? null, dischargeId: i.dischargeId ?? null, requestRef: i.requestRef, startsAt: new Date(i.startsAt), endsAt: new Date(i.endsAt), requestedBy: ctx.userId ?? null, idempotencyKey: i.idempotencyKey ?? null })
          .returning();
        return r;
      },
    },
  );
}

async function equipmentStep(ctx, reservationId, action) {
  const [res] = await db.select().from(equipmentReservations).where(and(eq(equipmentReservations.id, reservationId), eq(equipmentReservations.hospitalId, ctx.hospitalId)));
  if (!res) throw notFound("Reservation");
  return db.transaction(async (tx) => {
    const rep = await verifyEquipment(tx, { hospitalId: ctx.hospitalId, equipmentId: res.equipmentId, action, reservationId, lock: true });
    const [item] = await tx.select().from(equipment).where(eq(equipment.id, res.equipmentId));
    const status = rep.status;
    const vr = await recordVerification(tx, { hospitalId: ctx.hospitalId, source: ctx.source ?? "MANUAL", phase: "COMMIT", action: { type: `EQUIPMENT_${action}`, params: { reservationId } }, verified: { category: "EQUIPMENT", subjectType: "equipment", subjectId: res.equipmentId, report: rep } });
    if (status !== "VERIFIED") {
      await audit(tx, ctx, { action: `equipment.${action.toLowerCase()}.blocked`, entityType: "equipment", entityId: res.equipmentId, outcome: "REJECTED", details: { verificationId: vr.id, status } });
      return { ok: false, status, verification: vr, codes: rep.reasons.filter((r) => r.kind === "FAIL").map((r) => r.code) };
    }
    const now = new Date();
    if (action === "CHECKOUT") {
      await tx.update(equipmentReservations).set({ status: "CHECKED_OUT", updatedAt: now }).where(eq(equipmentReservations.id, res.id));
      await tx.update(equipment).set({ status: "IN_USE", version: sql`${equipment.version} + 1`, updatedAt: now }).where(eq(equipment.id, res.equipmentId));
      await tx.insert(equipmentCustodyEvents).values({ hospitalId: ctx.hospitalId, equipmentId: res.equipmentId, reservationId: res.id, eventType: "CHECK_OUT", fromWardId: item.currentWardId, toWardId: res.wardId ?? item.currentWardId, actorUserId: ctx.userId ?? null });
      if (res.wardId) await tx.update(equipment).set({ currentWardId: res.wardId }).where(eq(equipment.id, res.equipmentId));
    } else {
      await tx.update(equipmentReservations).set({ status: "RETURNED", updatedAt: now }).where(eq(equipmentReservations.id, res.id));
      await tx.update(equipment).set({ status: "AVAILABLE", version: sql`${equipment.version} + 1`, updatedAt: now }).where(eq(equipment.id, res.equipmentId));
      await tx.insert(equipmentCustodyEvents).values({ hospitalId: ctx.hospitalId, equipmentId: res.equipmentId, reservationId: res.id, eventType: "RETURN", fromWardId: item.currentWardId, toWardId: item.currentWardId, actorUserId: ctx.userId ?? null });
      if (res.dischargeId) {
        await tx.update(dischargeTasks).set({ status: "DONE", completedBy: ctx.userId ?? null, completedAt: now, updatedAt: now })
          .where(and(eq(dischargeTasks.dischargeId, res.dischargeId), eq(dischargeTasks.taskType, "EQUIPMENT_RETURN"), sql`not exists (select 1 from equipment_reservations r where r.discharge_id = ${res.dischargeId} and r.status in ('ACTIVE','CHECKED_OUT') and r.id <> ${res.id})`));
      }
    }
    // Post-write verification: the custody record must exist, otherwise the transaction rolls back.
    const custody = await verifyCustodyRecorded(tx, { equipmentId: res.equipmentId, reservationId: res.id, eventType: action === "CHECKOUT" ? "CHECK_OUT" : "RETURN" });
    if (!custody) throw new ApiError(500, "CUSTODY_RECORD_MISSING", "Custody record was not created; transaction rolled back");
    await audit(tx, ctx, { action: `equipment.${action.toLowerCase()}`, entityType: "equipment", entityId: res.equipmentId, details: { reservationId: res.id, custodyEventId: custody.id } });
    return { ok: true, status, verification: vr, data: { id: res.id, status: action === "CHECKOUT" ? "CHECKED_OUT" : "RETURNED", custodyEventId: custody.id } };
  });
}
export const checkoutEquipment = (ctx, id) => equipmentStep(ctx, id, "CHECKOUT");
export const returnEquipment = (ctx, id) => equipmentStep(ctx, id, "RETURN");

export async function cancelEquipmentReservation(ctx, reservationId) {
  return db.transaction(async (tx) => {
    const [r] = await tx.select().from(equipmentReservations).where(and(eq(equipmentReservations.id, reservationId), eq(equipmentReservations.hospitalId, ctx.hospitalId))).for("update");
    if (!r) throw notFound("Reservation");
    if (r.status !== "ACTIVE") throw new ApiError(409, "INVALID_STATE", `Reservation is ${r.status}`);
    await tx.update(equipmentReservations).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(equipmentReservations.id, r.id));
    await audit(tx, ctx, { action: "equipment.reservation.cancel", entityType: "equipment", entityId: r.equipmentId, details: { reservationId: r.id } });
    return { id: r.id, status: "CANCELLED" };
  });
}

export async function setMaintenance(ctx, equipmentId, { start, reason, expectedEndAt }) {
  return db.transaction(async (tx) => {
    const [item] = await tx.select().from(equipment).where(and(eq(equipment.id, equipmentId), eq(equipment.hospitalId, ctx.hospitalId))).for("update");
    if (!item) throw notFound("Equipment");
    const now = new Date();
    if (start) {
      if (item.status === "IN_USE") throw new ApiError(409, "EQUIPMENT_IN_USE", "Return equipment before starting maintenance");
      if (item.status !== "AVAILABLE") throw new ApiError(409, "INVALID_STATE", `Maintenance can only start on AVAILABLE equipment (status is ${item.status})`);
      await tx.insert(equipmentMaintenance).values({ hospitalId: ctx.hospitalId, equipmentId, status: "IN_PROGRESS", reason, expectedEndAt: expectedEndAt ? new Date(expectedEndAt) : null });
      await tx.update(equipment).set({ status: "MAINTENANCE", version: sql`${equipment.version} + 1`, updatedAt: now }).where(eq(equipment.id, equipmentId));
    } else {
      // Ending maintenance must not turn a retired or checked-out unit back into an available one.
      if (item.status !== "MAINTENANCE") throw new ApiError(409, "INVALID_STATE", `Equipment is not in maintenance (status is ${item.status})`);
      await tx.update(equipmentMaintenance).set({ status: "COMPLETED", completedAt: now, updatedAt: now }).where(and(eq(equipmentMaintenance.equipmentId, equipmentId), inArray(equipmentMaintenance.status, ["SCHEDULED", "IN_PROGRESS"])));
      await tx.update(equipment).set({ status: "AVAILABLE", version: sql`${equipment.version} + 1`, updatedAt: now }).where(eq(equipment.id, equipmentId));
    }
    await audit(tx, ctx, { action: start ? "equipment.maintenance.start" : "equipment.maintenance.complete", entityType: "equipment", entityId: equipmentId, details: { reason } });
    return { id: equipmentId, status: start ? "MAINTENANCE" : "AVAILABLE" };
  });
}

/* ---------------------------------------------------------------- transfers */
export async function createTransfer(ctx, i) {
  return execute(
    ctx,
    { type: "CREATE_TRANSFER", params: { externalRef: i.externalRef, fromWardId: i.fromWardId, toWardId: i.toWardId } },
    {
      approvalRequired: false, idempotencyKey: i.idempotencyKey, entityType: "transfer", auditAction: "transfer.create",
      replay: i.idempotencyKey ? async (tx) => (await tx.select().from(transferRequests).where(and(eq(transferRequests.hospitalId, ctx.hospitalId), eq(transferRequests.idempotencyKey, i.idempotencyKey))))[0] : null,
      write: async (tx) => {
        const [t] = await tx
          .insert(transferRequests)
          .values({ hospitalId: ctx.hospitalId, externalRef: i.externalRef, fromWardId: i.fromWardId, toWardId: i.toWardId, priority: i.priority ?? "ROUTINE", slaMinutes: i.slaMinutes ?? 120, createdBy: ctx.userId ?? null, idempotencyKey: i.idempotencyKey ?? null })
          .returning();
        return t;
      },
    },
  );
}

export async function recordTransferApproval(ctx, transferId, approvalType) {
  return db.transaction(async (tx) => {
    const [t] = await tx.select().from(transferRequests).where(and(eq(transferRequests.id, transferId), eq(transferRequests.hospitalId, ctx.hospitalId))).for("update");
    if (!t) throw notFound("Transfer");
    if (["COMPLETED", "CANCELLED"].includes(t.status)) throw new ApiError(409, "INVALID_STATE", `Transfer is ${t.status}`);
    await tx.insert(transferApprovals).values({ transferId, approvalType, approvedBy: ctx.userId }).onConflictDoNothing();
    await audit(tx, ctx, { action: "transfer.approval", entityType: "transfer", entityId: transferId, details: { approvalType } });
    return { id: transferId, approvalType };
  });
}

export async function advanceTransfer(ctx, i) {
  // Manual advances are authorised by the caller's transfers:manage permission (checked by the API) and by the
  // separately recorded administrative approvals; no approval is invented on the caller's behalf.
  const manual = i.approval === undefined;
  return execute(
    ctx,
    { type: "ADVANCE_TRANSFER", params: { transferId: i.transferId, targetStatus: i.targetStatus } },
    {
      approval: i.approval, approvalRequired: i.approvalRequired ?? !manual, entityType: "transfer", auditAction: "transfer.advance",
      replay: async (tx) => {
        const [t] = await tx.select().from(transferRequests).where(eq(transferRequests.id, i.transferId));
        return i.idempotencyKey && t && t.status === i.targetStatus ? t : null;
      },
      write: async (tx) => {
        const now = new Date();
        const patch = { status: i.targetStatus, version: sql`${transferRequests.version} + 1`, updatedAt: now };
        if (i.targetStatus === "ACCEPTED") Object.assign(patch, { receivingAckAt: now, receivingAckBy: ctx.userId ?? null });
        if (i.targetStatus === "COMPLETED") patch.completedAt = now;
        const [t] = await tx.update(transferRequests).set(patch).where(eq(transferRequests.id, i.transferId)).returning();
        // The bed held for this transfer has done its job once the patient arrives; leaving it ACTIVE kept the
        // bed blocked and counted against ward capacity.
        if (i.targetStatus === "COMPLETED") await settleTransferReservations(tx, ctx.hospitalId, t.externalRef, "CONVERTED");
        return t;
      },
    },
  );
}

async function settleTransferReservations(tx, hospitalId, externalRef, status) {
  return tx
    .update(bedReservations)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(bedReservations.hospitalId, hospitalId), eq(bedReservations.requestRef, externalRef), eq(bedReservations.status, "ACTIVE")));
}

export async function recordHandoff(ctx, transferId) {
  return db.transaction(async (tx) => {
    const [t] = await tx.select().from(transferRequests).where(and(eq(transferRequests.id, transferId), eq(transferRequests.hospitalId, ctx.hospitalId))).for("update");
    if (!t) throw notFound("Transfer");
    if (t.status !== "IN_TRANSIT") throw new ApiError(409, "INVALID_STATE", "Handoff can only be recorded for IN_TRANSIT transfers");
    await tx.update(transferRequests).set({ handoffRecordedAt: new Date(), handoffAckBy: ctx.userId, updatedAt: new Date() }).where(eq(transferRequests.id, t.id));
    await audit(tx, ctx, { action: "transfer.handoff", entityType: "transfer", entityId: t.id });
    return { id: t.id, handoff: true };
  });
}

export async function cancelTransfer(ctx, transferId) {
  return db.transaction(async (tx) => {
    const [t] = await tx.select().from(transferRequests).where(and(eq(transferRequests.id, transferId), eq(transferRequests.hospitalId, ctx.hospitalId))).for("update");
    if (!t) throw notFound("Transfer");
    if (["COMPLETED", "CANCELLED"].includes(t.status)) throw new ApiError(409, "INVALID_STATE", `Transfer is ${t.status}`);
    await tx.update(transferRequests).set({ status: "CANCELLED", updatedAt: new Date() }).where(eq(transferRequests.id, t.id));
    await settleTransferReservations(tx, ctx.hospitalId, t.externalRef, "RELEASED");
    await audit(tx, ctx, { action: "transfer.cancel", entityType: "transfer", entityId: t.id });
    return { id: t.id, status: "CANCELLED" };
  });
}

/* ---------------------------------------------------------------- discharge */
export async function updateDischargeTask(ctx, dischargeId, taskId, { status, blockedReason }) {
  return db.transaction(async (tx) => {
    const [d] = await tx.select().from(dischargeAuthorizations).where(and(eq(dischargeAuthorizations.id, dischargeId), eq(dischargeAuthorizations.hospitalId, ctx.hospitalId))).for("update");
    if (!d) throw notFound("Discharge record");
    if (d.status === "LOGISTICS_COMPLETE") throw new ApiError(409, "INVALID_STATE", "Logistics already complete");
    const done = status === "DONE";
    const [t] = await tx
      .update(dischargeTasks)
      .set({ status, blockedReason: status === "BLOCKED" ? blockedReason ?? "Blocked" : null, completedBy: done ? ctx.userId : null, completedAt: done ? new Date() : null, updatedAt: new Date() })
      .where(and(eq(dischargeTasks.id, taskId), eq(dischargeTasks.dischargeId, dischargeId)))
      .returning();
    if (!t) throw notFound("Task");
    await audit(tx, ctx, { action: "discharge.task", entityType: "discharge", entityId: dischargeId, details: { taskType: t.taskType, status } });
    return t;
  });
}

export async function confirmTransport(ctx, dischargeId, { mode, scheduledAt }) {
  return db.transaction(async (tx) => {
    const [d] = await tx.select().from(dischargeAuthorizations).where(and(eq(dischargeAuthorizations.id, dischargeId), eq(dischargeAuthorizations.hospitalId, ctx.hospitalId))).for("update");
    if (!d) throw notFound("Discharge record");
    if (d.status !== "AUTHORIZED") throw new ApiError(409, "INVALID_STATE", `Transport can only be confirmed for an AUTHORIZED discharge (status is ${d.status})`);
    const [open] = await tx.select({ id: transportRequests.id }).from(transportRequests).where(and(eq(transportRequests.dischargeId, dischargeId), inArray(transportRequests.status, ["REQUESTED", "CONFIRMED"])));
    if (open) throw new ApiError(409, "TRANSPORT_ALREADY_CONFIRMED", "Transport is already booked for this discharge");
    const [tr] = await tx.insert(transportRequests).values({ hospitalId: ctx.hospitalId, dischargeId, mode, status: "CONFIRMED", scheduledAt: scheduledAt ? new Date(scheduledAt) : null, confirmedBy: ctx.userId }).returning();
    await tx.update(dischargeTasks).set({ status: "DONE", completedBy: ctx.userId, completedAt: new Date(), updatedAt: new Date() }).where(and(eq(dischargeTasks.dischargeId, dischargeId), eq(dischargeTasks.taskType, "TRANSPORT_BOOKING")));
    await audit(tx, ctx, { action: "discharge.transport.confirm", entityType: "discharge", entityId: dischargeId, details: { mode } });
    return tr;
  });
}

export async function completeDischargeLogistics(ctx, i) {
  const manual = i.approval === undefined;
  return execute(
    ctx,
    { type: "COMPLETE_DISCHARGE_LOGISTICS", params: { dischargeId: i.dischargeId } },
    {
      approval: i.approval, approvalRequired: i.approvalRequired ?? !manual, entityType: "discharge", auditAction: "discharge.complete",
      write: async (tx, meta) => {
        const now = new Date();
        const [d] = await tx
          .update(dischargeAuthorizations)
          .set({ status: "LOGISTICS_COMPLETE", logisticsCompletedAt: now, completedBy: meta.approverUserId ?? ctx.userId ?? null, version: sql`${dischargeAuthorizations.version} + 1`, updatedAt: now })
          .where(eq(dischargeAuthorizations.id, i.dischargeId))
          .returning();
        if (meta.discharge.bedId) {
          const ended = await tx.update(bedAssignments).set({ status: "ENDED", endedAt: now, updatedAt: now }).where(and(eq(bedAssignments.bedId, meta.discharge.bedId), eq(bedAssignments.status, "ACTIVE"))).returning();
          if (ended.length) await tx.update(beds).set({ status: "CLEANING", version: sql`${beds.version} + 1`, updatedAt: now }).where(eq(beds.id, meta.discharge.bedId));
        }
        return d;
      },
    },
  );
}
