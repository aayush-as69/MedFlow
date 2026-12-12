import { and, asc, desc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "../db";
import * as S from "../db/schema";
import { DEFAULT_SETTINGS, DEMO_PASSWORD, ROLES, SETTING_LIMITS, TRANSFER_APPROVAL_TYPES, WORKFLOW_KINDS, checkSettingValue } from "./constants";
import {
  ApiError, SESSION_COOKIE, audit, createSession, demoModeOn, destroySession, expireBedReservations, getSettings, hashPassword, notFound, rateLimit, verifyPassword,
} from "./core";
import { parse, route } from "./router";
import * as C from "./commands";
import { unwrap } from "./commands";
import { computeAnalytics, computeMetrics } from "./metrics";
import { scanAlerts } from "./alerts";
import { DEMO_USERS, ensureSeeded, seedDemo } from "./seed";
import { cancelExecution, decideApproval, executionDetail, recoverStale, resumeExecution, startWorkflow } from "./workflow";
import { SCENARIOS, runScenario } from "./scenarios";
import { AGENT_META } from "./agents";

const isoDate = z.string().refine((d) => !Number.isNaN(Date.parse(d)), "Invalid date");
const uuid = z.string().uuid();
const limitOf = (q, d = 100, max = 500) => Math.min(Math.max(parseInt(q.limit ?? d, 10) || d, 1), max);

/* ------------------------------------------------------------------- auth */
const MAX_FAILED_LOGINS = 5;
const DUMMY_PASSWORD_HASH = hashPassword("medflow-timing-equaliser-never-matches");
// Session cookies are Secure on HTTPS and in production builds. COOKIE_SECURE=false allows plain-HTTP testing
// on a non-localhost address; browsers already accept Secure cookies on http://localhost.
const secureCookies = (ctx) => ctx.req.nextUrl.protocol === "https:" || (process.env.NODE_ENV === "production" && process.env.COOKIE_SECURE !== "false");
route("POST", "/auth/login", { public: true }, async (ctx) => {
  await ensureSeeded();
  const { email, password } = parse(z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) }), ctx.body);
  // Keyed by account alone as well, so changing the reported address does not buy more guesses at one account.
  const rl = rateLimit(`login:${email.toLowerCase()}`, 8, 60_000);
  const rlIp = rateLimit(`login-ip:${ctx.ip}`, 30, 60_000);
  if (!rl.ok || !rlIp.ok) throw new ApiError(429, "RATE_LIMITED", `Too many login attempts. Retry in ${Math.max(rl.retryAfter ?? 0, rlIp.retryAfter ?? 0)}s`);
  const [u] = await db.select().from(S.users).where(eq(S.users.email, email.toLowerCase()));
  const fail = async (reason, hospitalId, userId) => {
    await audit(null, { hospitalId, ip: ctx.ip, userId }, { action: "auth.login", entityType: "user", entityId: userId, outcome: "DENIED", details: { reason, email } });
    throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  };
  if (!u || !u.isActive || u.deletedAt) {
    // Spend the same time as a real check so response timing does not reveal which emails exist.
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    return fail("unknown_or_inactive", u?.hospitalId, u?.id);
  }
  if (u.lockedUntil && u.lockedUntil > new Date()) return fail("locked", u.hospitalId, u.id);
  if (!demoModeOn()) {
    // The demo hospital's users share a published password; they can only sign in while demo mode is on.
    const [h] = await db.select({ isDemo: S.hospitals.isDemo }).from(S.hospitals).where(eq(S.hospitals.id, u.hospitalId));
    if (h?.isDemo) return fail("demo_mode_off", u.hospitalId, u.id);
  }
  if (!verifyPassword(password, u.passwordHash)) {
    // Count the failure in one statement so parallel wrong guesses cannot overwrite each other's count.
    // Once an earlier lock has run out, counting starts again from 1.
    const next = sql`(CASE WHEN ${S.users.lockedUntil} IS NOT NULL AND ${S.users.lockedUntil} <= now() THEN 1 ELSE ${S.users.failedLogins} + 1 END)`;
    await db
      .update(S.users)
      .set({ failedLogins: next, lockedUntil: sql`(CASE WHEN ${next} >= ${MAX_FAILED_LOGINS} THEN now() + interval '15 minutes' ELSE NULL END)` })
      .where(eq(S.users.id, u.id));
    return fail("bad_password", u.hospitalId, u.id);
  }
  await db.update(S.users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(S.users.id, u.id));
  const settings = await getSettings(u.hospitalId);
  const { token, maxAge } = await createSession(u.id, ctx.ip, settings["security.session_hours"]);
  await audit(null, { hospitalId: u.hospitalId, userId: u.id, actorLabel: u.displayName, ip: ctx.ip }, { action: "auth.login", entityType: "user", entityId: u.id });
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "strict", secure: secureCookies(ctx), path: "/", maxAge });
  return res;
});

route("POST", "/auth/logout", {}, async (ctx) => {
  await destroySession(ctx.req.cookies.get(SESSION_COOKIE)?.value);
  await audit(null, ctx, { action: "auth.logout", entityType: "user", entityId: ctx.userId });
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "strict", secure: secureCookies(ctx), path: "/", maxAge: 0 });
  return res;
});

route("GET", "/auth/me", {}, async (ctx) => {
  const [h] = await db.select().from(S.hospitals).where(eq(S.hospitals.id, ctx.hospitalId));
  const { userId, email, displayName, role, roleName, permissions } = ctx.user;
  return { user: { id: userId, email, displayName, role, roleName, permissions }, hospital: { id: h.id, name: h.name, isDemo: h.isDemo } };
});

route("GET", "/demo/status", { public: true }, async () => {
  await ensureSeeded();
  const [h] = await db.select().from(S.hospitals).where(eq(S.hospitals.code, "MFD-DEMO"));
  if (!h || !demoModeOn()) return { demoMode: false };
  return { demoMode: true, hospital: h.name, password: DEMO_PASSWORD, users: Object.entries(DEMO_USERS).map(([role, email]) => ({ role, roleName: ROLES[role].name, email })) };
});

/* -------------------------------------------------------------- dashboard */
route("GET", "/dashboard", { perm: "dashboard:read" }, async (ctx) => {
  await expireBedReservations(db, ctx.hospitalId);
  const [metrics, [h], executions, alerts, approvals] = await Promise.all([
    computeMetrics(ctx.hospitalId),
    db.select().from(S.hospitals).where(eq(S.hospitals.id, ctx.hospitalId)),
    db.select().from(S.agentExecutions).where(eq(S.agentExecutions.hospitalId, ctx.hospitalId)).orderBy(desc(S.agentExecutions.createdAt)).limit(6),
    db.select().from(S.notifications).where(and(eq(S.notifications.hospitalId, ctx.hospitalId), ne(S.notifications.status, "RESOLVED"))).orderBy(desc(S.notifications.createdAt)).limit(8),
    db.select().from(S.approvalRequests).where(and(eq(S.approvalRequests.hospitalId, ctx.hospitalId), eq(S.approvalRequests.status, "PENDING"))).orderBy(desc(S.approvalRequests.createdAt)).limit(6),
  ]);
  return { metrics, hospital: { name: h.name, isDemo: h.isDemo }, executions, alerts, approvals };
});

/* ------------------------------------------------------------------- beds */
route("GET", "/beds", { perm: "beds:read" }, async (ctx) => {
  const h = ctx.hospitalId;
  await expireBedReservations(db, h);
  const [wardRows, bedRows, res, asg] = await Promise.all([
    db.select().from(S.wards).where(eq(S.wards.hospitalId, h)).orderBy(asc(S.wards.code)),
    db.select().from(S.beds).where(and(eq(S.beds.hospitalId, h), isNull(S.beds.deletedAt))).orderBy(asc(S.beds.label)),
    db.select().from(S.bedReservations).where(and(eq(S.bedReservations.hospitalId, h), eq(S.bedReservations.status, "ACTIVE"))),
    db.select().from(S.bedAssignments).where(and(eq(S.bedAssignments.hospitalId, h), eq(S.bedAssignments.status, "ACTIVE"))),
  ]);
  const resBy = Object.fromEntries(res.map((r) => [r.bedId, r]));
  const asgBy = Object.fromEntries(asg.map((a) => [a.bedId, a]));
  return {
    wards: wardRows.map((w) => {
      const wb = bedRows.filter((b) => b.wardId === w.id).map((b) => ({ ...b, reservation: resBy[b.id] ?? null, assignment: asgBy[b.id] ? { id: asgBy[b.id].id, ref: asgBy[b.id].assignmentRef, startedAt: asgBy[b.id].startedAt } : null }));
      return { ...w, beds: wb };
    }),
  };
});

const requirementSchema = z.object({ bedType: z.enum(["STANDARD", "ICU", "ISOLATION", "PEDIATRIC", "BARIATRIC"]).optional(), isolationRequired: z.boolean().optional(), monitoringRequired: z.boolean().optional() }).optional();
route("POST", "/beds/:id/reserve", { perm: "beds:reserve" }, async (ctx) => {
  const b = parse(z.object({ requestRef: z.string().min(3).max(60).regex(/^[A-Za-z0-9._-]+$/, "Use letters, digits, . _ -"), requirement: requirementSchema }), ctx.body);
  return unwrap(await C.reserveBed(ctx, { bedId: ctx.params.id, requestRef: b.requestRef, requirement: b.requirement, idempotencyKey: ctx.idempotencyKey }), "Bed reserved");
});
route("POST", "/reservations/:id/assign", { perm: "beds:assign" }, async (ctx) => unwrap(await C.assignBed(ctx, { reservationId: ctx.params.id }), "Bed assigned"));
route("POST", "/reservations/:id/release", { perm: "beds:reserve" }, async (ctx) => ({ data: await C.releaseReservation(ctx, ctx.params.id) }));
route("PATCH", "/beds/:id/status", { perm: "beds:manage" }, async (ctx) => {
  const b = parse(z.object({ status: z.enum(["AVAILABLE", "CLEANING", "OUT_OF_SERVICE"]) }), ctx.body);
  return { data: await C.setBedStatus(ctx, ctx.params.id, b.status) };
});

/* ------------------------------------------------------------------ staff */
route("GET", "/staff", { perm: "staff:read" }, async (ctx) => {
  const h = ctx.hospitalId;
  const from = new Date(Date.now() - 24 * 3600_000);
  const [people, quals, shifts, wards] = await Promise.all([
    db.select().from(S.staff).where(and(eq(S.staff.hospitalId, h), isNull(S.staff.deletedAt))).orderBy(asc(S.staff.employeeCode)),
    // Qualifications have no hospital column; scope them through the staff table so other hospitals' rows never load.
    db.select({ q: S.staffQualifications }).from(S.staffQualifications).innerJoin(S.staff, eq(S.staff.id, S.staffQualifications.staffId)).where(eq(S.staff.hospitalId, h)).then((rows) => rows.map((r) => r.q)),
    db.select().from(S.staffShifts).where(and(eq(S.staffShifts.hospitalId, h), sql`${S.staffShifts.endsAt} > ${from}`, ne(S.staffShifts.status, "CANCELLED"))).orderBy(asc(S.staffShifts.startsAt)),
    db.select().from(S.wards).where(eq(S.wards.hospitalId, h)),
  ]);
  const wardBy = Object.fromEntries(wards.map((w) => [w.id, w]));
  const staffBy = Object.fromEntries(people.map((p) => [p.id, p]));
  return {
    wards: wards.map((w) => ({ id: w.id, code: w.code, name: w.name })),
    staff: people.map((p) => ({ ...p, qualifications: quals.filter((q) => q.staffId === p.id).map((q) => q.code) })),
    shifts: shifts.map((s) => ({ ...s, wardCode: wardBy[s.wardId]?.code, staffCode: s.staffId ? staffBy[s.staffId]?.employeeCode : null })),
  };
});
route("POST", "/shifts", { perm: "staff:assign" }, async (ctx) => {
  const b = parse(z.object({ wardId: uuid, startsAt: isoDate, endsAt: isoDate, requiredQualification: z.string().max(40).optional().nullable(), requiresSupervisorApproval: z.boolean().optional() }), ctx.body);
  if (new Date(b.endsAt) <= new Date(b.startsAt)) throw new ApiError(400, "VALIDATION_ERROR", "Shift must end after it starts");
  const [w] = await db.select().from(S.wards).where(and(eq(S.wards.id, b.wardId), eq(S.wards.hospitalId, ctx.hospitalId)));
  if (!w) throw notFound("Ward");
  const [s] = await db.insert(S.staffShifts).values({ hospitalId: ctx.hospitalId, wardId: b.wardId, startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt), requiredQualification: b.requiredQualification || null, requiresSupervisorApproval: !!b.requiresSupervisorApproval }).returning();
  await audit(null, ctx, { action: "staff.shift.create", entityType: "staff_shift", entityId: s.id });
  return { data: s };
});
route("POST", "/shifts/:id/assign", { perm: "staff:assign" }, async (ctx) => {
  const b = parse(z.object({ staffId: uuid }), ctx.body);
  return unwrap(await C.assignStaff(ctx, { shiftId: ctx.params.id, staffId: b.staffId }), "Shift assigned");
});
route("POST", "/shifts/:id/unassign", { perm: "staff:assign" }, async (ctx) => ({ data: await C.unassignShift(ctx, ctx.params.id) }));

/* -------------------------------------------------------------- equipment */
route("GET", "/equipment", { perm: "equipment:read" }, async (ctx) => {
  const h = ctx.hospitalId;
  const [items, res, maint, wards, custody] = await Promise.all([
    db.select().from(S.equipment).where(and(eq(S.equipment.hospitalId, h), isNull(S.equipment.deletedAt))).orderBy(asc(S.equipment.assetTag)),
    db.select().from(S.equipmentReservations).where(and(eq(S.equipmentReservations.hospitalId, h), inArray(S.equipmentReservations.status, ["ACTIVE", "CHECKED_OUT"]))).orderBy(asc(S.equipmentReservations.startsAt)),
    db.select().from(S.equipmentMaintenance).where(and(eq(S.equipmentMaintenance.hospitalId, h), ne(S.equipmentMaintenance.status, "COMPLETED"))),
    db.select().from(S.wards).where(eq(S.wards.hospitalId, h)),
    db.select().from(S.equipmentCustodyEvents).where(eq(S.equipmentCustodyEvents.hospitalId, h)).orderBy(desc(S.equipmentCustodyEvents.occurredAt)).limit(25),
  ]);
  const wardBy = Object.fromEntries(wards.map((w) => [w.id, w.code]));
  const tagBy = Object.fromEntries(items.map((i) => [i.id, i.assetTag]));
  return {
    wards: wards.map((w) => ({ id: w.id, code: w.code, name: w.name })),
    equipment: items.map((i) => ({ ...i, wardCode: wardBy[i.currentWardId] ?? null, reservations: res.filter((r) => r.equipmentId === i.id), maintenance: maint.filter((m) => m.equipmentId === i.id) })),
    custody: custody.map((c) => ({ ...c, assetTag: tagBy[c.equipmentId] ?? null, toWardCode: wardBy[c.toWardId] ?? null })),
  };
});
route("POST", "/equipment/:id/reserve", { perm: "equipment:reserve" }, async (ctx) => {
  const b = parse(z.object({ startsAt: isoDate, endsAt: isoDate, wardId: uuid.optional().nullable(), requestRef: z.string().min(3).max(60).regex(/^[A-Za-z0-9._-]+$/) }), ctx.body);
  return unwrap(await C.reserveEquipment(ctx, { equipmentId: ctx.params.id, ...b, idempotencyKey: ctx.idempotencyKey }), "Equipment reserved");
});
route("POST", "/equipment-reservations/:id/checkout", { perm: "equipment:reserve" }, async (ctx) => unwrap(await C.checkoutEquipment(ctx, ctx.params.id), "Checked out"));
route("POST", "/equipment-reservations/:id/return", { perm: "equipment:reserve" }, async (ctx) => unwrap(await C.returnEquipment(ctx, ctx.params.id), "Returned"));
route("POST", "/equipment-reservations/:id/cancel", { perm: "equipment:reserve" }, async (ctx) => ({ data: await C.cancelEquipmentReservation(ctx, ctx.params.id) }));
route("POST", "/equipment/:id/maintenance", { perm: "equipment:maintain" }, async (ctx) => {
  const b = parse(z.object({ start: z.boolean(), reason: z.string().min(3).max(200).optional(), expectedEndAt: isoDate.optional() }), ctx.body);
  if (b.start && !b.reason) throw new ApiError(400, "VALIDATION_ERROR", "A reason is required to start maintenance");
  return { data: await C.setMaintenance(ctx, ctx.params.id, b) };
});

/* -------------------------------------------------------------- transfers */
route("GET", "/transfers", { perm: "transfers:read" }, async (ctx) => {
  const h = ctx.hospitalId;
  const [rows, wards, apv, settings] = await Promise.all([
    db.select().from(S.transferRequests).where(eq(S.transferRequests.hospitalId, h)).orderBy(desc(S.transferRequests.requestedAt)),
    db.select().from(S.wards).where(eq(S.wards.hospitalId, h)),
    db.select({ a: S.transferApprovals }).from(S.transferApprovals).innerJoin(S.transferRequests, eq(S.transferRequests.id, S.transferApprovals.transferId)).where(eq(S.transferRequests.hospitalId, h)).then((rows) => rows.map((r) => r.a)),
    getSettings(h),
  ]);
  const wb = Object.fromEntries(wards.map((w) => [w.id, w.code]));
  const open = ["REQUESTED", "APPROVED", "ACCEPTED", "IN_TRANSIT"];
  return {
    wards: wards.map((w) => ({ id: w.id, code: w.code, name: w.name })),
    requiredApprovals: settings["transfer.required_approvals"],
    transfers: rows.map((t) => {
      const ageMinutes = Math.floor((Date.now() - t.requestedAt.getTime()) / 60000);
      return { ...t, fromWard: wb[t.fromWardId], toWard: wb[t.toWardId], approvals: apv.filter((a) => a.transferId === t.id).map((a) => a.approvalType), ageMinutes, delayed: open.includes(t.status) && ageMinutes > t.slaMinutes };
    }),
  };
});
route("POST", "/transfers", { perm: "transfers:manage" }, async (ctx) => {
  const b = parse(z.object({ externalRef: z.string().min(3).max(60).regex(/^[A-Za-z0-9._-]+$/), fromWardId: uuid, toWardId: uuid, priority: z.enum(["ROUTINE", "URGENT"]).default("ROUTINE") }), ctx.body);
  return unwrap(await C.createTransfer(ctx, { ...b, idempotencyKey: ctx.idempotencyKey }), "Transfer created");
});
route("POST", "/transfers/:id/approve", { perm: "transfers:approve" }, async (ctx) => {
  const b = parse(z.object({ approvalType: z.enum(TRANSFER_APPROVAL_TYPES) }), ctx.body);
  return { data: await C.recordTransferApproval(ctx, ctx.params.id, b.approvalType) };
});
route("POST", "/transfers/:id/advance", { perm: "transfers:manage" }, async (ctx) => {
  const b = parse(z.object({ targetStatus: z.enum(["APPROVED", "ACCEPTED", "IN_TRANSIT", "COMPLETED"]) }), ctx.body);
  return unwrap(await C.advanceTransfer(ctx, { transferId: ctx.params.id, targetStatus: b.targetStatus }), "Transfer advanced");
});
route("POST", "/transfers/:id/handoff", { perm: "transfers:manage" }, async (ctx) => ({ data: await C.recordHandoff(ctx, ctx.params.id) }));
route("POST", "/transfers/:id/cancel", { perm: "transfers:manage" }, async (ctx) => ({ data: await C.cancelTransfer(ctx, ctx.params.id) }));

/* -------------------------------------------------------------- discharge */
route("GET", "/discharge", { perm: "discharge:read" }, async (ctx) => {
  const h = ctx.hospitalId;
  const [rows, tasks, transport, eqres, wards, items] = await Promise.all([
    db.select().from(S.dischargeAuthorizations).where(eq(S.dischargeAuthorizations.hospitalId, h)).orderBy(asc(S.dischargeAuthorizations.caseRef)),
    db.select().from(S.dischargeTasks).where(eq(S.dischargeTasks.hospitalId, h)).orderBy(asc(S.dischargeTasks.taskType)),
    db.select().from(S.transportRequests).where(eq(S.transportRequests.hospitalId, h)),
    db.select().from(S.equipmentReservations).where(and(eq(S.equipmentReservations.hospitalId, h), sql`${S.equipmentReservations.dischargeId} is not null`)),
    db.select().from(S.wards).where(eq(S.wards.hospitalId, h)),
    db.select().from(S.equipment).where(eq(S.equipment.hospitalId, h)),
  ]);
  const wb = Object.fromEntries(wards.map((w) => [w.id, w.code]));
  const tagBy = Object.fromEntries(items.map((i) => [i.id, i.assetTag]));
  return {
    discharges: rows.map((d) => ({
      ...d, wardCode: wb[d.wardId], tasks: tasks.filter((t) => t.dischargeId === d.id), transport: transport.filter((t) => t.dischargeId === d.id),
      equipment: eqres.filter((e) => e.dischargeId === d.id).map((e) => ({ ...e, assetTag: tagBy[e.equipmentId] })),
      delayed: d.status === "AUTHORIZED" && d.expectedDischargeAt && d.expectedDischargeAt < new Date(),
    })),
  };
});
route("PATCH", "/discharge/:id/tasks/:taskId", { perm: "discharge:manage" }, async (ctx) => {
  const b = parse(z.object({ status: z.enum(["PENDING", "DONE", "BLOCKED"]), blockedReason: z.string().max(200).optional() }), ctx.body);
  if (b.status === "BLOCKED" && !b.blockedReason) throw new ApiError(400, "VALIDATION_ERROR", "Blocked tasks need a reason");
  return { data: await C.updateDischargeTask(ctx, ctx.params.id, ctx.params.taskId, b) };
});
route("POST", "/discharge/:id/transport", { perm: "discharge:manage" }, async (ctx) => {
  const b = parse(z.object({ mode: z.enum(["WHEELCHAIR_VAN", "AMBULANCE", "TAXI_VOUCHER", "FAMILY_PICKUP"]), scheduledAt: isoDate.optional() }), ctx.body);
  return { data: await C.confirmTransport(ctx, ctx.params.id, b) };
});
route("POST", "/discharge/:id/complete", { perm: "discharge:complete" }, async (ctx) => unwrap(await C.completeDischargeLogistics(ctx, { dischargeId: ctx.params.id }), "Discharge logistics completed"));

/* ----------------------------------------------------------------- agents */
route("GET", "/agents/registry", { perm: "agents:read" }, async () => ({ agents: AGENT_META, kinds: WORKFLOW_KINDS }));
route("GET", "/agents/executions", { perm: "agents:read" }, async (ctx) => {
  // Listing executions is a read. Recovery runs from POST /agents/recover or a per-execution resume, so a
  // read-only role (such as the auditor) can no longer drive workflows forward by opening this page.
  const conds = [eq(S.agentExecutions.hospitalId, ctx.hospitalId)];
  if (ctx.query.status) conds.push(eq(S.agentExecutions.status, ctx.query.status));
  const rows = await db.select({ e: S.agentExecutions, requester: S.users.displayName }).from(S.agentExecutions).leftJoin(S.users, eq(S.users.id, S.agentExecutions.requestedBy)).where(and(...conds)).orderBy(desc(S.agentExecutions.createdAt)).limit(limitOf(ctx.query, 50));
  return { executions: rows.map((r) => ({ ...r.e, params: { ...r.e.params, faults: r.e.params?.faults ? "[injected]" : undefined }, requester: r.requester })) };
});
route("POST", "/agents/executions", { perm: "agents:run" }, async (ctx) => {
  const b = parse(z.object({ kind: z.enum(WORKFLOW_KINDS).optional(), requestText: z.string().max(500).default(""), params: z.record(z.string(), z.any()).default({}), faults: z.record(z.string(), z.any()).optional() }), ctx.body);
  if (!b.kind && !b.requestText) throw new ApiError(400, "VALIDATION_ERROR", "Provide a workflow kind or a request text");
  const { execution, duplicate } = await startWorkflow(ctx, { kind: b.kind, requestText: b.requestText, params: b.params, faults: b.faults, idempotencyKey: ctx.idempotencyKey });
  return { execution, duplicate };
});
route("GET", "/agents/executions/:id", { perm: "agents:read" }, async (ctx) => {
  const d = await executionDetail(ctx.hospitalId, ctx.params.id);
  d.execution.params = { ...d.execution.params, faults: d.execution.params?.faults ?? undefined };
  return d;
});
route("POST", "/agents/executions/:id/cancel", { perm: "agents:run" }, async (ctx) => ({ execution: await cancelExecution(ctx, ctx.params.id) }));
route("POST", "/agents/executions/:id/resume", { perm: "agents:run" }, async (ctx) => resumeExecution(ctx, ctx.params.id));
route("POST", "/agents/recover", { perm: "agents:run" }, async (ctx) => ({ recovered: await recoverStale(ctx, { force: true }) }));

route("GET", "/approvals", { perm: "approvals:read" }, async (ctx) => {
  const conds = [eq(S.approvalRequests.hospitalId, ctx.hospitalId)];
  if (ctx.query.status) conds.push(eq(S.approvalRequests.status, ctx.query.status));
  const rows = await db.select().from(S.approvalRequests).where(and(...conds)).orderBy(desc(S.approvalRequests.createdAt)).limit(limitOf(ctx.query, 100));
  const vids = rows.map((r) => r.verificationId).filter(Boolean);
  const vers = vids.length ? await db.select().from(S.verificationResults).where(inArray(S.verificationResults.id, vids)) : [];
  const fourEyes = (await getSettings(ctx.hospitalId))["workflow.four_eyes"];
  const ownRequest = (r) => r.requestedBy === ctx.userId && (fourEyes || !r.executionId);
  return { approvals: rows.map((r) => ({ ...r, verification: vers.find((v) => v.id === r.verificationId) ?? null, canDecide: ctx.user.permissions.includes(r.requiredPermission) && !ownRequest(r) })) };
});
route("POST", "/approvals/:id/decide", { perm: "approvals:decide" }, async (ctx) => {
  const b = parse(z.object({ decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().max(300).optional() }), ctx.body);
  return decideApproval(ctx, ctx.params.id, b);
});

/* ------------------------------------------------- verification / audit */
route("GET", "/verification", { perm: "verification:read" }, async (ctx) => {
  const conds = [eq(S.verificationResults.hospitalId, ctx.hospitalId)];
  if (ctx.query.status) conds.push(eq(S.verificationResults.status, ctx.query.status));
  if (ctx.query.category) conds.push(eq(S.verificationResults.category, ctx.query.category));
  if (ctx.query.executionId) conds.push(eq(S.verificationResults.executionId, ctx.query.executionId));
  const rows = await db.select().from(S.verificationResults).where(and(...conds)).orderBy(desc(S.verificationResults.createdAt)).limit(limitOf(ctx.query, 100));
  const [counts] = (await db.execute(sql`select count(*)::int as total, count(*) filter (where status='VERIFIED')::int as verified, count(*) filter (where status='REJECTED')::int as rejected, count(*) filter (where status='NEEDS_REVIEW')::int as needs_review, count(*) filter (where status='INSUFFICIENT_EVIDENCE')::int as insufficient from verification_results where hospital_id = ${ctx.hospitalId}`)).rows;
  return { results: rows, counts };
});
route("GET", "/audit", { perm: "audit:read" }, async (ctx) => {
  const conds = [eq(S.auditEvents.hospitalId, ctx.hospitalId)];
  if (ctx.query.outcome) conds.push(eq(S.auditEvents.outcome, ctx.query.outcome));
  if (ctx.query.entityType) conds.push(eq(S.auditEvents.entityType, ctx.query.entityType));
  if (ctx.query.entityId) conds.push(eq(S.auditEvents.entityId, ctx.query.entityId));
  const rows = await db.select().from(S.auditEvents).where(and(...conds)).orderBy(desc(S.auditEvents.createdAt)).limit(limitOf(ctx.query, 100));
  return { events: rows };
});

/* ----------------------------------------------------------------- alerts */
route("GET", "/alerts", { perm: "alerts:read" }, async (ctx) => {
  const conds = [eq(S.notifications.hospitalId, ctx.hospitalId)];
  if (ctx.query.status === "ACTIVE") conds.push(ne(S.notifications.status, "RESOLVED"));
  else if (ctx.query.status) conds.push(eq(S.notifications.status, ctx.query.status));
  const rows = await db.select().from(S.notifications).where(and(...conds)).orderBy(desc(S.notifications.createdAt)).limit(limitOf(ctx.query, 100));
  return { alerts: rows };
});
route("POST", "/alerts/scan", { perm: "alerts:manage" }, async (ctx) => {
  const r = await scanAlerts(db, ctx.hospitalId);
  await audit(null, ctx, { action: "alerts.scan", entityType: "notifications", details: r });
  return r;
});
for (const [action, status] of [["ack", "ACKNOWLEDGED"], ["resolve", "RESOLVED"]]) {
  route("POST", `/alerts/:id/${action}`, { perm: "alerts:manage" }, async (ctx) => {
    const set = status === "ACKNOWLEDGED" ? { status, acknowledgedBy: ctx.userId, acknowledgedAt: new Date(), updatedAt: new Date() } : { status, resolvedAt: new Date(), updatedAt: new Date() };
    const rows = await db.update(S.notifications).set(set).where(and(eq(S.notifications.id, ctx.params.id), eq(S.notifications.hospitalId, ctx.hospitalId), ne(S.notifications.status, "RESOLVED"))).returning();
    if (!rows.length) throw notFound("Open alert");
    await audit(null, ctx, { action: `alert.${action}`, entityType: "notification", entityId: ctx.params.id });
    return { data: rows[0] };
  });
}

route("GET", "/analytics", { perm: "analytics:read" }, async (ctx) => ({ analytics: await computeAnalytics(ctx.hospitalId), metrics: await computeMetrics(ctx.hospitalId) }));

/* ------------------------------------------------------------------ admin */
route("GET", "/admin/users", { perm: "users:manage" }, async (ctx) => {
  const rows = await db.select({ u: S.users, roleKey: S.roles.key, roleName: S.roles.name }).from(S.users).innerJoin(S.roles, eq(S.roles.id, S.users.roleId)).where(and(eq(S.users.hospitalId, ctx.hospitalId), isNull(S.users.deletedAt))).orderBy(asc(S.users.email));
  return { users: rows.map(({ u, roleKey, roleName }) => ({ id: u.id, email: u.email, displayName: u.displayName, isActive: u.isActive, lastLoginAt: u.lastLoginAt, lockedUntil: u.lockedUntil, role: roleKey, roleName })) };
});
route("GET", "/admin/roles", { perm: "users:manage" }, async () => {
  const rows = await db.select({ role: S.roles.key, name: S.roles.name, description: S.roles.description, permission: S.permissions.key }).from(S.roles).leftJoin(S.rolePermissions, eq(S.rolePermissions.roleId, S.roles.id)).leftJoin(S.permissions, eq(S.permissions.id, S.rolePermissions.permissionId));
  const out = {};
  for (const r of rows) (out[r.role] ??= { key: r.role, name: r.name, description: r.description, permissions: [] }).permissions.push(r.permission);
  return { roles: Object.values(out) };
});
const pw = z.string().min(10, "Password must be at least 10 characters").max(128);
route("POST", "/admin/users", { perm: "users:manage" }, async (ctx) => {
  const b = parse(z.object({ email: z.string().email().max(200), displayName: z.string().min(2).max(80), role: z.enum(Object.keys(ROLES)), password: pw }), ctx.body);
  const [role] = await db.select().from(S.roles).where(eq(S.roles.key, b.role));
  const [dup] = await db.select().from(S.users).where(eq(S.users.email, b.email.toLowerCase()));
  if (dup) throw new ApiError(409, "EMAIL_IN_USE", "A user with this email already exists");
  const [u] = await db.insert(S.users).values({ hospitalId: ctx.hospitalId, roleId: role.id, email: b.email.toLowerCase(), displayName: b.displayName, passwordHash: hashPassword(b.password) }).returning();
  await audit(null, ctx, { action: "user.create", entityType: "user", entityId: u.id, details: { email: u.email, role: b.role } });
  return { data: { id: u.id, email: u.email } };
});
route("PATCH", "/admin/users/:id", { perm: "users:manage" }, async (ctx) => {
  const b = parse(z.object({ role: z.enum(Object.keys(ROLES)).optional(), isActive: z.boolean().optional(), password: pw.optional(), displayName: z.string().min(2).max(80).optional() }), ctx.body);
  if (ctx.params.id === ctx.userId && (b.isActive === false || (b.role && b.role !== "admin"))) throw new ApiError(409, "SELF_LOCKOUT", "You cannot deactivate or demote yourself");
  const set = { updatedAt: new Date() };
  if (b.role) set.roleId = (await db.select().from(S.roles).where(eq(S.roles.key, b.role)))[0].id;
  if (b.isActive !== undefined) Object.assign(set, { isActive: b.isActive, failedLogins: 0, lockedUntil: null });
  if (b.password) set.passwordHash = hashPassword(b.password);
  if (b.displayName) set.displayName = b.displayName;
  const rows = await db.update(S.users).set(set).where(and(eq(S.users.id, ctx.params.id), eq(S.users.hospitalId, ctx.hospitalId))).returning();
  if (!rows.length) throw notFound("User");
  if (b.isActive === false || b.password || b.role) await db.delete(S.sessions).where(eq(S.sessions.userId, ctx.params.id));
  await audit(null, ctx, { action: "user.update", entityType: "user", entityId: ctx.params.id, details: { ...b, password: b.password ? "[changed]" : undefined } });
  return { data: { id: rows[0].id } };
});

route("GET", "/admin/settings", { perm: "settings:manage" }, async (ctx) => ({ settings: await getSettings(ctx.hospitalId), defaults: DEFAULT_SETTINGS, limits: SETTING_LIMITS, llm: { geminiConfigured: !!process.env.GEMINI_API_KEY, openaiConfigured: !!process.env.OPENAI_API_KEY } }));
route("PUT", "/admin/settings", { perm: "settings:manage" }, async (ctx) => {
  const b = parse(z.object({ key: z.string(), value: z.any() }), ctx.body);
  const [h] = await db.select({ isDemo: S.hospitals.isDemo }).from(S.hospitals).where(eq(S.hospitals.id, ctx.hospitalId));
  const problem = checkSettingValue(b.key, b.value, { isDemo: !!h?.isDemo && demoModeOn() });
  if (problem) throw new ApiError(400, "VALIDATION_ERROR", problem);
  const prev = (await getSettings(ctx.hospitalId))[b.key];
  await db.insert(S.systemSettings).values({ hospitalId: ctx.hospitalId, key: b.key, value: b.value, updatedBy: ctx.userId }).onConflictDoUpdate({ target: [S.systemSettings.hospitalId, S.systemSettings.key], set: { value: b.value, updatedBy: ctx.userId, updatedAt: new Date() } });
  await audit(null, ctx, { action: "settings.update", entityType: "system_settings", entityId: b.key, details: { from: prev, to: b.value } });
  return { ok: true };
});
route("POST", "/admin/retention/run", { perm: "settings:manage" }, async (ctx) => {
  const s = await getSettings(ctx.hospitalId);
  const days = (n) => new Date(Date.now() - n * 86400_000);
  const n = await db.delete(S.notifications).where(and(eq(S.notifications.hospitalId, ctx.hospitalId), eq(S.notifications.status, "RESOLVED"), lt(S.notifications.updatedAt, days(s["retention.notification_days"])))).returning({ id: S.notifications.id });
  const e = await db.delete(S.agentExecutions).where(and(eq(S.agentExecutions.hospitalId, ctx.hospitalId), inArray(S.agentExecutions.status, ["COMPLETED", "REJECTED", "CANCELLED"]), lt(S.agentExecutions.updatedAt, days(s["retention.execution_days"])))).returning({ id: S.agentExecutions.id });
  const a = await db.delete(S.auditEvents).where(and(eq(S.auditEvents.hospitalId, ctx.hospitalId), lt(S.auditEvents.createdAt, days(Math.max(SETTING_LIMITS["retention.audit_days"].min, Number(s["retention.audit_days"]) || DEFAULT_SETTINGS["retention.audit_days"]))))).returning({ id: S.auditEvents.id });
  const out = { notificationsDeleted: n.length, executionsDeleted: e.length, auditEventsDeleted: a.length };
  await audit(null, ctx, { action: "retention.run", entityType: "system", details: out });
  return out;
});

/* ------------------------------------------------------------------- demo */
async function requireDemoHospital(ctx) {
  const [h] = await db.select().from(S.hospitals).where(eq(S.hospitals.id, ctx.hospitalId));
  if (!h?.isDemo || !demoModeOn()) throw new ApiError(403, "NOT_DEMO", "Demo operations are only available for the synthetic demo hospital in demo mode");
}
route("POST", "/demo/reset", { perm: "demo:manage" }, async (ctx) => {
  await requireDemoHospital(ctx);
  const r = await seedDemo({ reset: true });
  const res = NextResponse.json({ ok: true, reseeded: r.seeded, note: "Demo data reset. Sessions were cleared; please sign in again." });
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "strict", secure: secureCookies(ctx), path: "/", maxAge: 0 });
  return res;
});
route("GET", "/demo/scenarios", { perm: "demo:manage" }, async () => ({ scenarios: SCENARIOS }));
route("POST", "/demo/scenarios/:key", { perm: "demo:manage" }, async (ctx) => {
  await requireDemoHospital(ctx);
  if (!/^[A-E]$/.test(ctx.params.key)) throw notFound("Scenario");
  return runScenario(ctx, ctx.params.key);
});
