// Single source of operational metrics. Every number is computed from database rows at request time.
import { sql } from "drizzle-orm";
import { db } from "../db";

const rows = async (q) => (await db.execute(q)).rows;
const one = async (q) => (await rows(q))[0] ?? {};

export async function computeMetrics(hospitalId) {
  const h = hospitalId;
  // The queries are independent, so they run in parallel instead of one after another.
  const [
    beds, wardRows, transfers, delayedTransfers, discharge, dischargeBlocked, delayedDischarges, eq, eqRes, staffing, openShifts, wf, approvals, ver, alerts, dueRow,
  ] = await Promise.all([
    one(sql`
      select
        count(*) filter (where is_active and deleted_at is null)::int as total,
        count(*) filter (where is_active and status = 'OCCUPIED')::int as occupied,
        count(*) filter (where is_active and status = 'CLEANING')::int as cleaning,
        count(*) filter (where status = 'OUT_OF_SERVICE' or not is_active)::int as out_of_service,
        count(*) filter (where is_active and status = 'AVAILABLE' and not exists (select 1 from bed_reservations r where r.bed_id = beds.id and r.status = 'ACTIVE' and (r.expires_at is null or r.expires_at > now())))::int as available,
        count(*) filter (where is_active and status = 'AVAILABLE' and exists (select 1 from bed_reservations r where r.bed_id = beds.id and r.status = 'ACTIVE' and (r.expires_at is null or r.expires_at > now())))::int as reserved
      from beds where hospital_id = ${h}`),
    rows(sql`
      select w.id, w.code, w.name, w.ward_type, w.capacity_limit,
        (select count(*)::int from beds b where b.ward_id = w.id and b.is_active and b.status = 'OCCUPIED') as occupied,
        (select count(*)::int from bed_reservations r join beds b on b.id = r.bed_id where b.ward_id = w.id and b.is_active and r.status = 'ACTIVE' and (r.expires_at is null or r.expires_at > now())) as reserved,
        (select count(*)::int from beds b where b.ward_id = w.id and b.is_active and b.status = 'AVAILABLE'
           and not exists (select 1 from bed_reservations r where r.bed_id = b.id and r.status = 'ACTIVE' and (r.expires_at is null or r.expires_at > now()))) as available,
        (select count(*)::int from beds b where b.ward_id = w.id and b.is_active) as total_beds
      from wards w where w.hospital_id = ${h} order by w.code`),
    one(sql`
      select
        count(*) filter (where status in ('REQUESTED','APPROVED','ACCEPTED','IN_TRANSIT'))::int as pending,
        count(*) filter (where status in ('REQUESTED','APPROVED','ACCEPTED','IN_TRANSIT') and now() - requested_at > make_interval(mins => sla_minutes))::int as delayed,
        count(*) filter (where status = 'COMPLETED')::int as completed
      from transfer_requests where hospital_id = ${h}`),
    rows(sql`
      select id, external_ref, status, priority, requested_at, sla_minutes,
        floor(extract(epoch from (now() - requested_at)) / 60)::int as age_minutes
      from transfer_requests
      where hospital_id = ${h} and status in ('REQUESTED','APPROVED','ACCEPTED','IN_TRANSIT')
        and now() - requested_at > make_interval(mins => sla_minutes)
      order by requested_at limit 20`),
    one(sql`
      select
        count(*) filter (where status = 'AUTHORIZED')::int as authorized_pending,
        count(*) filter (where status = 'AUTHORIZED' and expected_discharge_at < now())::int as delayed,
        count(*) filter (where status = 'PENDING_CLINICIAN')::int as awaiting_clinician,
        count(*) filter (where status = 'LOGISTICS_COMPLETE')::int as completed
      from discharge_authorizations where hospital_id = ${h}`),
    one(sql`select count(*)::int as n from discharge_tasks where hospital_id = ${h} and status = 'BLOCKED'`),
    rows(sql`
      select id, case_ref, expected_discharge_at,
        (select count(*)::int from discharge_tasks t where t.discharge_id = d.id and t.status <> 'DONE') as open_tasks
      from discharge_authorizations d
      where hospital_id = ${h} and status = 'AUTHORIZED' and expected_discharge_at < now() order by expected_discharge_at limit 20`),
    one(sql`
      select
        count(*) filter (where deleted_at is null and status <> 'RETIRED')::int as total,
        count(*) filter (where status = 'AVAILABLE' and deleted_at is null)::int as available,
        count(*) filter (where status = 'IN_USE')::int as in_use,
        count(*) filter (where status = 'MAINTENANCE')::int as maintenance
      from equipment where hospital_id = ${h}`),
    one(sql`select count(*)::int as n from equipment_reservations where hospital_id = ${h} and status = 'ACTIVE'`),
    one(sql`
      select
        count(*) filter (where status = 'OPEN' and ends_at > now())::int as open_total,
        count(*) filter (where status = 'OPEN' and starts_at < now() + interval '48 hours' and ends_at > now())::int as gaps_48h,
        count(*) filter (where status = 'ASSIGNED' and ends_at > now())::int as covered
      from staff_shifts where hospital_id = ${h}`),
    rows(sql`
      select s.id, s.starts_at, s.ends_at, s.required_qualification, w.code as ward_code
      from staff_shifts s join wards w on w.id = s.ward_id
      where s.hospital_id = ${h} and s.status = 'OPEN' and s.ends_at > now() order by s.starts_at limit 20`),
    one(sql`
      select
        count(*) filter (where status in ('REQUESTED','PLANNING','AGENT_EXECUTION','VERIFICATION','COMMITTING','RECOVERY_PENDING'))::int as active,
        count(*) filter (where status = 'AWAITING_APPROVAL')::int as awaiting_approval,
        count(*) filter (where status in ('FAILED','TIMED_OUT') or dead_lettered)::int as failed
      from agent_executions where hospital_id = ${h}`),
    one(sql`select count(*)::int as pending from approval_requests where hospital_id = ${h} and status = 'PENDING'`),
    one(sql`
      select
        count(*) filter (where status = 'REJECTED' and created_at > now() - interval '24 hours')::int as rejected_24h,
        count(*) filter (where created_at > now() - interval '24 hours')::int as total_24h,
        count(*) filter (where status = 'VERIFIED' and created_at > now() - interval '24 hours')::int as verified_24h
      from verification_results where hospital_id = ${h}`),
    one(sql`
      select
        count(*) filter (where status <> 'RESOLVED')::int as open,
        count(*) filter (where status <> 'RESOLVED' and severity = 'CRITICAL')::int as critical,
        count(*) filter (where status <> 'RESOLVED' and kind = 'ESCALATION')::int as escalations
      from notifications where hospital_id = ${h}`),
    one(sql`select count(*)::int as n from discharge_authorizations where hospital_id = ${h} and status = 'AUTHORIZED' and expected_discharge_at < now() + interval '24 hours'`),
  ]);

  const occupancyPct = beds.total ? Math.round((beds.occupied / beds.total) * 1000) / 10 : 0;
  // Heuristic non-clinical projection: authorized discharges due in 24h free beds; pending inbound transfers consume beds.
  const dueDischarges = dueRow.n;
  const inbound = transfers.pending;
  const projectedOccupied = Math.max(0, beds.occupied - dueDischarges + inbound);
  const forecast = {
    method: "heuristic: occupied − authorized discharges due ≤24h + pending transfers (non-clinical, not a patient-level prediction)",
    projectedOccupied,
    projectedOccupancyPct: beds.total ? Math.round((projectedOccupied / beds.total) * 1000) / 10 : 0,
    inputs: { occupied: beds.occupied, dueDischarges24h: dueDischarges, pendingTransfers: inbound },
  };

  return {
    generatedAt: new Date().toISOString(),
    source: "database",
    beds: { ...beds, occupancyPct },
    wards: wardRows,
    transfers: { ...transfers, delayedList: delayedTransfers },
    discharge: { ...discharge, blockedTasks: dischargeBlocked.n, delayedList: delayedDischarges },
    equipment: { ...eq, activeReservations: eqRes.n },
    staffing: { ...staffing, openShifts },
    workflows: { ...wf, pendingApprovals: approvals.pending },
    verification: ver,
    alerts,
    forecast,
  };
}

export async function computeAnalytics(hospitalId) {
  const h = hospitalId;
  const verificationByStatus = await rows(sql`select category, status, count(*)::int as n from verification_results where hospital_id = ${h} group by 1, 2 order by 1, 2`);
  const executionsByStatus = await rows(sql`select kind, status, count(*)::int as n from agent_executions where hospital_id = ${h} group by 1, 2 order by 1, 2`);
  const rejectionReasons = await rows(sql`
    select r->>'code' as code, count(*)::int as n
    from verification_results v, jsonb_array_elements(v.reasons) r
    where v.hospital_id = ${h} and r->>'kind' = 'FAIL' group by 1 order by 2 desc limit 10`);
  const latency = await one(sql`
    select coalesce(round(avg(extract(epoch from (finished_at - started_at)) * 1000))::int, 0) as avg_ms,
           coalesce(round(sum(cost_usd)::numeric, 4), 0)::float as total_cost,
           count(*)::int as total
    from agent_executions where hospital_id = ${h} and finished_at is not null and started_at is not null`);
  const taskLatency = await rows(sql`
    select agent_key, count(*)::int as runs, coalesce(round(avg(duration_ms))::int, 0) as avg_ms,
      count(*) filter (where status = 'FAILED')::int as failures,
      coalesce(sum(attempts - 1) filter (where attempts > 1), 0)::int as retries
    from agent_tasks where hospital_id = ${h} group by 1 order by 1`);
  const wardUtil = await rows(sql`
    select w.code, w.capacity_limit,
      (select count(*)::int from beds b where b.ward_id = w.id and b.status = 'OCCUPIED' and b.is_active) as occupied,
      (select count(*)::int from bed_reservations r join beds b on b.id = r.bed_id where b.ward_id = w.id and b.is_active and r.status = 'ACTIVE' and (r.expires_at is null or r.expires_at > now())) as reserved
    from wards w where w.hospital_id = ${h} order by w.code`);
  const equipmentByType = await rows(sql`
    select equipment_type, count(*)::int as total,
      count(*) filter (where status = 'AVAILABLE')::int as available,
      count(*) filter (where status = 'IN_USE')::int as in_use,
      count(*) filter (where status = 'MAINTENANCE')::int as maintenance
    from equipment where hospital_id = ${h} and deleted_at is null group by 1 order by 1`);
  const transfersByStatus = await rows(sql`select status, count(*)::int as n from transfer_requests where hospital_id = ${h} group by 1 order by 1`);
  const escalations = await one(sql`
    select count(*) filter (where status = 'NEEDS_REVIEW' or status = 'REJECTED')::int as human_attention, count(*)::int as total
    from agent_executions where hospital_id = ${h}`);
  return { generatedAt: new Date().toISOString(), source: "database", verificationByStatus, executionsByStatus, rejectionReasons, latency, taskLatency, wardUtil, equipmentByType, transfersByStatus, escalations };
}
