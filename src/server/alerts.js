import { raiseNotification } from "./core";
import { computeMetrics } from "./metrics";

// Derives operational alerts from live database state. Deduplicated while unresolved.
export async function scanAlerts(executor, hospitalId) {
  const m = await computeMetrics(hospitalId);
  let raised = 0;
  const raise = async (n) => { await raiseNotification(executor, hospitalId, n); raised += 1; };
  for (const t of m.transfers.delayedList) {
    await raise({ severity: t.priority === "URGENT" ? "CRITICAL" : "WARNING", category: "TRANSFER", title: `Transfer ${t.external_ref} delayed (${t.age_minutes} min, SLA ${t.sla_minutes})`, body: `Status ${t.status}. Check approvals, receiving acknowledgement or handoff record.`, entityType: "transfer_requests", entityId: t.id, dedupeKey: `transfer-delay:${t.id}` });
  }
  for (const s of m.staffing.openShifts) {
    if (new Date(s.starts_at).getTime() < Date.now() + 48 * 3600_000) {
      await raise({ severity: "WARNING", category: "STAFFING", title: `Uncovered shift in ${s.ward_code} starting ${new Date(s.starts_at).toISOString().slice(0, 16).replace("T", " ")}Z`, body: s.required_qualification ? `Requires ${s.required_qualification}` : "No special qualification required", entityType: "staff_shifts", entityId: s.id, dedupeKey: `shift-gap:${s.id}` });
    }
  }
  for (const d of m.discharge.delayedList) {
    await raise({ severity: "WARNING", category: "DISCHARGE", title: `Authorized discharge ${d.case_ref} past expected time`, body: `${d.open_tasks} administrative step(s) open.`, entityType: "discharge_authorizations", entityId: d.id, dedupeKey: `discharge-delay:${d.id}` });
  }
  for (const w of m.wards) {
    if (w.occupied + w.reserved >= w.capacity_limit) {
      await raise({ severity: "WARNING", category: "CAPACITY", title: `Ward ${w.code} at operational capacity limit`, body: `${w.occupied} occupied + ${w.reserved} reserved of ${w.capacity_limit}.`, entityType: "wards", entityId: w.id, dedupeKey: `ward-capacity:${w.id}` });
    }
  }
  return { raised, scannedAt: new Date().toISOString() };
}
