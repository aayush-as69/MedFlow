// Deterministic SYNTHETIC demo environment. No patient names or identifiable records; cases use opaque codes.
import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import * as S from "../db/schema";
import { DEMO_PASSWORD, PERMISSIONS, ROLES } from "./constants";
import { autoSeedOn, hashPassword } from "./core";
import { scanAlerts } from "./alerts";

export const DEMO_HOSPITAL_CODE = "MFD-DEMO";
export const DEMO_USERS = {
  admin: "admin@demo.medflow.test",
  bed_coordinator: "beds@demo.medflow.test",
  nursing_supervisor: "nursing@demo.medflow.test",
  equipment_manager: "equipment@demo.medflow.test",
  transfer_coordinator: "transfers@demo.medflow.test",
  discharge_coordinator: "discharge@demo.medflow.test",
  auditor: "auditor@demo.medflow.test",
};

const HOUR = 3600_000;

export async function ensureRbac(tx = db) {
  for (const [key, description] of Object.entries(PERMISSIONS)) await tx.insert(S.permissions).values({ key, description }).onConflictDoNothing();
  for (const [key, r] of Object.entries(ROLES)) await tx.insert(S.roles).values({ key, name: r.name, description: r.description }).onConflictDoNothing();
  const roleRows = await tx.select().from(S.roles);
  const permRows = await tx.select().from(S.permissions);
  const rid = Object.fromEntries(roleRows.map((r) => [r.key, r.id]));
  const pid = Object.fromEntries(permRows.map((p) => [p.key, p.id]));
  const values = [];
  for (const [key, r] of Object.entries(ROLES)) for (const p of new Set(r.permissions)) values.push({ roleId: rid[key], permissionId: pid[p] });
  if (values.length) await tx.insert(S.rolePermissions).values(values).onConflictDoNothing();
  return rid;
}

export async function wipeDemoHospital(tx, hospitalId) {
  const h = hospitalId;
  const stmts = [
    sql`delete from audit_events where hospital_id = ${h}`, sql`delete from dead_letters where hospital_id = ${h}`,
    sql`delete from approval_requests where hospital_id = ${h}`, sql`delete from verification_results where hospital_id = ${h}`,
    sql`delete from agent_executions where hospital_id = ${h}`, sql`delete from notifications where hospital_id = ${h}`,
    sql`delete from equipment_custody_events where hospital_id = ${h}`, sql`delete from equipment_reservations where hospital_id = ${h}`,
    sql`delete from equipment_maintenance where hospital_id = ${h}`, sql`delete from equipment where hospital_id = ${h}`,
    sql`delete from transport_requests where hospital_id = ${h}`, sql`delete from discharge_tasks where hospital_id = ${h}`,
    sql`delete from discharge_authorizations where hospital_id = ${h}`, sql`delete from transfer_requests where hospital_id = ${h}`,
    sql`delete from staff_shifts where hospital_id = ${h}`, sql`delete from staff where hospital_id = ${h}`,
    sql`delete from bed_assignments where hospital_id = ${h}`, sql`delete from bed_reservations where hospital_id = ${h}`,
    sql`delete from beds where hospital_id = ${h}`, sql`delete from wards where hospital_id = ${h}`, sql`delete from departments where hospital_id = ${h}`,
    // system_settings.updated_by points at users, so settings go first; otherwise a reset fails after any
    // settings change.
    sql`delete from system_settings where hospital_id = ${h}`,
    sql`delete from sessions where user_id in (select id from users where hospital_id = ${h})`,
    sql`delete from users where hospital_id = ${h}`,
  ];
  for (const s of stmts) await tx.execute(s);
}

export async function seedDemo({ reset = false } = {}) {
  const out = await seedTx({ reset });
  if (out.seeded) await scanAlerts(db, out.hospitalId);
  return out;
}

async function seedTx({ reset }) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(727001)`);
    const roleIds = await ensureRbac(tx);
    let [hospital] = await tx.select().from(S.hospitals).where(eq(S.hospitals.code, DEMO_HOSPITAL_CODE));
    if (hospital && !reset) return { seeded: false, hospitalId: hospital.id };
    if (hospital) await wipeDemoHospital(tx, hospital.id);
    else [hospital] = await tx.insert(S.hospitals).values({ code: DEMO_HOSPITAL_CODE, name: "MedFlow Demo General Hospital (SYNTHETIC DEMO DATA)", isDemo: true }).returning();
    const hid = hospital.id;

    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const at = (day, hour) => new Date(midnight + day * 24 * HOUR + hour * HOUR);
    const ago = (h) => new Date(Date.now() - h * HOUR);

    /* users */
    const hash = hashPassword(DEMO_PASSWORD);
    const userRows = await tx.insert(S.users).values(Object.entries(DEMO_USERS).map(([role, email]) => ({ hospitalId: hid, roleId: roleIds[role], email, displayName: `Demo ${ROLES[role].name}`, passwordHash: hash }))).returning();
    const uid = Object.fromEntries(userRows.map((u) => [Object.keys(DEMO_USERS).find((k) => DEMO_USERS[k] === u.email), u.id]));

    /* departments & wards */
    const deptDefs = [["EMERG", "Emergency"], ["MED", "Internal Medicine"], ["CRIT", "Critical Care"], ["SURG", "Surgery"], ["PEDS", "Pediatrics"]];
    const depts = await tx.insert(S.departments).values(deptDefs.map(([code, name]) => ({ hospitalId: hid, code, name }))).returning();
    const dept = Object.fromEntries(depts.map((d) => [d.code, d.id]));
    const wardDefs = [
      ["ED-OBS", "Emergency Observation", "EMERG", "GENERAL", 10, 10, 6, {}],
      ["MED-A", "Medical Ward A", "MED", "GENERAL", 16, 15, 12, {}],
      ["MED-B", "Medical Ward B", "MED", "GENERAL", 12, 12, 10, { isolation: 2 }],
      ["ICU-1", "Intensive Care Unit", "CRIT", "ICU", 8, 8, 7, { icu: true }],
      ["SURG-1", "Surgical Ward", "SURG", "SURGICAL", 14, 14, 9, {}],
      ["PED-1", "Pediatric Ward", "PEDS", "PEDIATRIC", 8, 8, 4, { ped: true }],
    ];
    const wardRows = await tx.insert(S.wards).values(wardDefs.map(([code, name, d, wardType, , capacityLimit]) => ({ hospitalId: hid, code, name, departmentId: dept[d], wardType, capacityLimit }))).returning();
    const ward = Object.fromEntries(wardRows.map((w) => [w.code, w.id]));

    /* beds */
    const bedValues = [];
    for (const [code, , , , count, , occupied, opt] of wardDefs) {
      for (let i = 1; i <= count; i++) {
        const label = `B${String(i).padStart(2, "0")}`;
        const iso = opt.isolation && i > count - opt.isolation;
        let status = i <= occupied ? "OCCUPIED" : "AVAILABLE";
        if (code === "MED-A" && i === 13) status = "CLEANING";
        if (code === "SURG-1" && i === 14) status = "OUT_OF_SERVICE";
        bedValues.push({ hospitalId: hid, wardId: ward[code], label, bedType: opt.icu ? "ICU" : iso ? "ISOLATION" : opt.ped ? "PEDIATRIC" : "STANDARD", hasIsolation: !!iso, hasMonitoring: !!opt.icu || code === "ED-OBS" && i <= 4, status, isActive: status !== "OUT_OF_SERVICE" });
      }
    }
    const bedRows = await tx.insert(S.beds).values(bedValues).returning();
    const bedBy = (wardCode, label) => bedRows.find((b) => b.wardId === ward[wardCode] && b.label === label);
    await tx.insert(S.bedAssignments).values(bedRows.filter((b) => b.status === "OCCUPIED").map((b, i) => ({ hospitalId: hid, bedId: b.id, assignmentRef: `SYN-ADM-${String(1000 + i)}`, assignedBy: uid.bed_coordinator, approvedBy: uid.bed_coordinator, startedAt: ago(12 + (i % 40)) })));
    await tx.insert(S.bedReservations).values([
      { hospitalId: hid, bedId: bedBy("MED-A", "B14").id, requestRef: "SYN-REQ-2001", requestedBy: uid.bed_coordinator, requiredBedType: "STANDARD", expiresAt: new Date(Date.now() + 3 * HOUR) },
      { hospitalId: hid, bedId: bedBy("SURG-1", "B11").id, requestRef: "SYN-REQ-2002", requestedBy: uid.bed_coordinator, requiredBedType: "STANDARD", expiresAt: new Date(Date.now() + 2 * HOUR) },
    ]);

    /* staff */
    const staffDefs = [];
    for (let i = 1; i <= 14; i++) staffDefs.push({ hospitalId: hid, employeeCode: `STF-${String(i).padStart(3, "0")}`, displayName: `Synthetic Staff ${String(i).padStart(2, "0")}`, staffRole: i % 5 === 0 ? "SUPERVISOR" : i % 4 === 0 ? "HCA" : "NURSE", departmentId: dept[i <= 3 || (i >= 4 && i <= 5) || i === 12 ? "MED" : i <= 8 || i === 13 ? "CRIT" : "SURG"] });
    const staffRows = await tx.insert(S.staff).values(staffDefs).returning();
    const stf = (n) => staffRows.find((s) => s.employeeCode === `STF-${String(n).padStart(3, "0")}`);
    const quals = [];
    for (const s of staffRows) quals.push({ staffId: s.id, code: "BLS", expiresAt: at(300, 0) });
    for (const n of [6, 7, 8, 13]) quals.push({ staffId: stf(n).id, code: "ICU_CERT", expiresAt: at(200, 0) });
    for (const n of [4, 5, 12, 2]) quals.push({ staffId: stf(n).id, code: "ISOLATION_TRAINING", expiresAt: at(200, 0) });
    quals.push({ staffId: stf(5).id, code: "SUPERVISOR", expiresAt: null });
    await tx.insert(S.staffQualifications).values(quals);

    /* shifts: pools of three per ward, deterministic rotation */
    const pools = { "MED-A": [1, 2, 3], "MED-B": [4, 5, 12], "ICU-1": [6, 7, 8], "SURG-1": [9, 10, 11] };
    const open = new Set(["ICU-1:n:1", "MED-B:d:1", "SURG-1:d:1", "MED-A:n:2"]);
    const shiftValues = [];
    for (let d = 0; d <= 2; d++) {
      for (const [w, pool] of Object.entries(pools)) {
        for (const [slot, startH, idxShift] of [["d", 7, 0], ["n", 19, 2]]) {
          const key = `${w}:${slot}:${d}`;
          const icu = w === "ICU-1";
          const isOpen = open.has(key);
          shiftValues.push({
            hospitalId: hid, wardId: ward[w], startsAt: at(d, startH), endsAt: at(d, startH + 12),
            requiredQualification: icu ? "ICU_CERT" : null, requiresSupervisorApproval: key === "ICU-1:n:1",
            status: isOpen ? "OPEN" : "ASSIGNED", staffId: isOpen ? null : stf(pool[(d + idxShift) % 3]).id,
          });
        }
      }
    }
    await tx.insert(S.staffShifts).values(shiftValues);

    /* equipment */
    const eqDefs = [];
    const mk = (type, prefix, n, category = "MEDICAL") => { for (let i = 1; i <= n; i++) eqDefs.push({ hospitalId: hid, assetTag: `${prefix}-${String(i).padStart(3, "0")}`, equipmentType: type, category, currentWardId: ward[i % 2 ? "ICU-1" : "MED-A"] }); };
    mk("VENTILATOR", "VNT", 4); mk("INFUSION_PUMP", "INF", 8); mk("PATIENT_MONITOR", "MON", 5); mk("WHEELCHAIR", "WCH", 8, "NONMEDICAL"); mk("STRETCHER", "STR", 4, "NONMEDICAL");
    const eqRows = await tx.insert(S.equipment).values(eqDefs).returning();
    const tag = (t) => eqRows.find((e) => e.assetTag === t);
    await tx.update(S.equipment).set({ status: "MAINTENANCE" }).where(eq(S.equipment.id, tag("VNT-001").id));
    await tx.update(S.equipment).set({ status: "MAINTENANCE" }).where(eq(S.equipment.id, tag("INF-003").id));
    await tx.insert(S.equipmentMaintenance).values([
      { hospitalId: hid, equipmentId: tag("VNT-001").id, status: "IN_PROGRESS", reason: "Scheduled calibration and filter replacement", expectedEndAt: new Date(Date.now() + 48 * HOUR) },
      { hospitalId: hid, equipmentId: tag("INF-003").id, status: "IN_PROGRESS", reason: "Occlusion sensor fault", expectedEndAt: new Date(Date.now() + 24 * HOUR) },
    ]);

    /* discharges */
    const occ = (w, n) => bedBy(w, `B${String(n).padStart(2, "0")}`).id;
    const dcDefs = [
      ["DC-1001", "MED-A", occ("MED-A", 1), "AUTHORIZED", false, -1, ["DOCUMENTATION", "BILLING_CLEARANCE"], "DONE"],
      ["DC-1002", "MED-A", occ("MED-A", 2), "AUTHORIZED", true, -3, ["DOCUMENTATION", "BILLING_CLEARANCE", "TRANSPORT_BOOKING", "EQUIPMENT_RETURN"], "PENDING"],
      ["DC-1003", "MED-B", occ("MED-B", 1), "AUTHORIZED", true, 2, ["DOCUMENTATION", "BILLING_CLEARANCE", "TRANSPORT_BOOKING"], "BLOCKED"],
      ["DC-1004", "SURG-1", occ("SURG-1", 1), "PENDING_CLINICIAN", false, 6, ["DOCUMENTATION", "BILLING_CLEARANCE"], "PENDING"],
      ["DC-1005", "SURG-1", occ("SURG-1", 2), "AUTHORIZED", true, 1, ["DOCUMENTATION", "BILLING_CLEARANCE", "TRANSPORT_BOOKING"], "DONE"],
      ["DC-1006", "ED-OBS", null, "LOGISTICS_COMPLETE", false, -20, ["DOCUMENTATION"], "DONE"],
    ];
    const dcRows = await tx.insert(S.dischargeAuthorizations).values(dcDefs.map(([caseRef, w, bedId, status, transport, hrs]) => ({
      hospitalId: hid, caseRef, wardId: ward[w], bedId, status, transportRequired: transport, expectedDischargeAt: new Date(Date.now() + hrs * HOUR),
      authorizedByRef: status === "PENDING_CLINICIAN" ? null : `CLIN-ORDER-${caseRef.slice(3)}`, authorizedAt: status === "PENDING_CLINICIAN" ? null : ago(6),
      logisticsCompletedAt: status === "LOGISTICS_COMPLETE" ? ago(19) : null,
    }))).returning();
    const dc = (ref) => dcRows.find((d) => d.caseRef === ref);
    const taskValues = [];
    for (const [caseRef, , , , , , types, mode] of dcDefs) {
      for (const t of types) {
        let status = mode === "DONE" ? "DONE" : "PENDING";
        if (mode === "PENDING" && t === "DOCUMENTATION") status = "DONE";
        if (mode === "BLOCKED" && t === "DOCUMENTATION") status = "BLOCKED";
        if (mode === "BLOCKED" && t !== "DOCUMENTATION") status = "PENDING";
        if (caseRef === "DC-1002" && t === "TRANSPORT_BOOKING") status = "PENDING";
        taskValues.push({ hospitalId: hid, dischargeId: dc(caseRef).id, taskType: t, status, blockedReason: status === "BLOCKED" ? "Awaiting signed consent form from administration" : null, completedAt: status === "DONE" ? ago(2) : null, completedBy: status === "DONE" ? uid.discharge_coordinator : null, dueAt: ago(-2) });
      }
    }
    await tx.insert(S.dischargeTasks).values(taskValues);
    await tx.insert(S.transportRequests).values([
      { hospitalId: hid, dischargeId: dc("DC-1005").id, mode: "WHEELCHAIR_VAN", status: "CONFIRMED", scheduledAt: new Date(Date.now() + 2 * HOUR), confirmedBy: uid.discharge_coordinator },
      { hospitalId: hid, dischargeId: dc("DC-1002").id, mode: "WHEELCHAIR_VAN", status: "REQUESTED" },
    ]);
    // Equipment checked out against DC-1002 (return not reconciled)
    const [wchRes] = await tx.insert(S.equipmentReservations).values({ hospitalId: hid, equipmentId: tag("WCH-001").id, wardId: ward["MED-A"], dischargeId: dc("DC-1002").id, requestRef: "SYN-EQ-3001", startsAt: ago(30), endsAt: new Date(Date.now() + 6 * HOUR), status: "CHECKED_OUT", requestedBy: uid.equipment_manager }).returning();
    await tx.update(S.equipment).set({ status: "IN_USE" }).where(eq(S.equipment.id, tag("WCH-001").id));
    await tx.insert(S.equipmentCustodyEvents).values({ hospitalId: hid, equipmentId: tag("WCH-001").id, reservationId: wchRes.id, eventType: "CHECK_OUT", toWardId: ward["MED-A"], actorUserId: uid.equipment_manager });
    const [vntRes] = await tx.insert(S.equipmentReservations).values({ hospitalId: hid, equipmentId: tag("VNT-002").id, wardId: ward["ICU-1"], requestRef: "SYN-EQ-3002", startsAt: ago(20), endsAt: new Date(Date.now() + 30 * HOUR), status: "CHECKED_OUT", requestedBy: uid.equipment_manager }).returning();
    await tx.update(S.equipment).set({ status: "IN_USE" }).where(eq(S.equipment.id, tag("VNT-002").id));
    await tx.insert(S.equipmentCustodyEvents).values({ hospitalId: hid, equipmentId: tag("VNT-002").id, reservationId: vntRes.id, eventType: "CHECK_OUT", toWardId: ward["ICU-1"], actorUserId: uid.equipment_manager });
    await tx.insert(S.equipmentReservations).values({ hospitalId: hid, equipmentId: tag("MON-001").id, wardId: ward["ED-OBS"], requestRef: "SYN-EQ-3003", startsAt: new Date(Date.now() + 2 * HOUR), endsAt: new Date(Date.now() + 10 * HOUR), status: "ACTIVE", requestedBy: uid.equipment_manager });

    /* transfers */
    const trDefs = [
      ["TRF-1001", "ED-OBS", "MED-A", "REQUESTED", "URGENT", 5, 60, []],
      ["TRF-1002", "ED-OBS", "MED-B", "APPROVED", "ROUTINE", 0.5, 120, ["SENDING_UNIT", "BED_MANAGEMENT"]],
      ["TRF-1003", "MED-A", "SURG-1", "ACCEPTED", "ROUTINE", 3, 120, ["SENDING_UNIT", "BED_MANAGEMENT"]],
      ["TRF-1004", "ICU-1", "MED-A", "IN_TRANSIT", "ROUTINE", 1, 120, ["SENDING_UNIT", "BED_MANAGEMENT"]],
      ["TRF-1005", "MED-B", "SURG-1", "COMPLETED", "ROUTINE", 10, 120, ["SENDING_UNIT", "BED_MANAGEMENT"]],
      ["TRF-1006", "PED-1", "MED-A", "REQUESTED", "ROUTINE", 0.2, 120, ["SENDING_UNIT"]],
    ];
    const trRows = await tx.insert(S.transferRequests).values(trDefs.map(([externalRef, f, t, status, priority, ageH, sla]) => ({
      hospitalId: hid, externalRef, fromWardId: ward[f], toWardId: ward[t], status, priority, slaMinutes: sla, requestedAt: ago(ageH), createdBy: uid.transfer_coordinator,
      receivingAckAt: ["ACCEPTED", "IN_TRANSIT", "COMPLETED"].includes(status) ? ago(ageH / 2) : null, receivingAckBy: ["ACCEPTED", "IN_TRANSIT", "COMPLETED"].includes(status) ? uid.transfer_coordinator : null,
      handoffRecordedAt: status === "COMPLETED" ? ago(ageH / 4) : null, handoffAckBy: status === "COMPLETED" ? uid.transfer_coordinator : null, completedAt: status === "COMPLETED" ? ago(ageH / 4) : null,
    }))).returning();
    const apv = [];
    for (const [i, def] of trDefs.entries()) for (const type of def[7]) apv.push({ transferId: trRows[i].id, approvalType: type, approvedBy: uid.transfer_coordinator });
    if (apv.length) await tx.insert(S.transferApprovals).values(apv);

    await tx.insert(S.auditEvents).values({ hospitalId: hid, actorLabel: "system", action: "demo.seed", entityType: "hospital", entityId: hid, details: { note: "Synthetic demo data (re)created" } });
    return { seeded: true, hospitalId: hid };
  });
}

let seeding = null;
export async function ensureSeeded() {
  const [{ n }] = (await db.execute(sql`select count(*)::int as n from hospitals`)).rows.map((r) => ({ n: r.n }));
  if (n > 0 || !autoSeedOn()) return false;
  seeding ??= seedDemo().finally(() => { seeding = null; });
  await seeding;
  return true;
}
