"use client";
import { CheckCircle2, Circle, OctagonAlert } from "lucide-react";
import { useState } from "react";
import { Badge, Card, Data, Empty, Modal, PageHeader, StatusBadge } from "../../../components/ui";
import { fmtDate, useAction, useApi, useMe } from "../../../lib/client";

function BlockDialog({ task, dischargeId, onClose }) {
  const act = useAction({ invalidate: ["/discharge"], success: "Task marked blocked" });
  const [reason, setReason] = useState("");
  return (
    <Modal title={`Block ${task.taskType.replaceAll("_", " ")}`} onClose={onClose}>
      <label className="label" htmlFor="reason">Reason (administrative; no clinical details)</label>
      <input id="reason" className="input" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
      <button className="btn btn-primary mt-3" disabled={reason.trim().length < 3 || act.isPending} onClick={() => act.mutate({ path: `/discharge/${dischargeId}/tasks/${task.id}`, method: "PATCH", body: { status: "BLOCKED", blockedReason: reason } }, { onSuccess: onClose })}>Save</button>
    </Modal>
  );
}

function TransportDialog({ dischargeId, onClose }) {
  const act = useAction({ invalidate: ["/discharge"], success: "Transport confirmed" });
  const [mode, setMode] = useState("WHEELCHAIR_VAN");
  return (
    <Modal title="Confirm transport arrangement" onClose={onClose}>
      <label className="label" htmlFor="mode">Mode</label>
      <select id="mode" className="input" value={mode} onChange={(e) => setMode(e.target.value)}>{["WHEELCHAIR_VAN", "AMBULANCE", "TAXI_VOUCHER", "FAMILY_PICKUP"].map((m) => <option key={m}>{m}</option>)}</select>
      <button className="btn btn-primary mt-3" disabled={act.isPending} onClick={() => act.mutate({ path: `/discharge/${dischargeId}/transport`, body: { mode, scheduledAt: new Date(Date.now() + 2 * 3600e3).toISOString() } }, { onSuccess: onClose })}>Confirm</button>
    </Modal>
  );
}

export default function DischargePage() {
  const q = useApi("/discharge", { poll: 20000 });
  const { can } = useMe();
  const act = useAction({ invalidate: ["/discharge", "/alerts"], success: (d) => d?.message ?? "Updated" });
  const [dlg, setDlg] = useState(null);
  return (
    <>
      <PageHeader title="Discharge Logistics" subtitle="Administrative steps for discharges already authorized by a clinician. MedFlow never makes or overrides clinical discharge decisions." />
      <Data q={q} isEmpty={(d) => d.discharges.length === 0} empty={<Card><Empty title="No discharge records" /></Card>}>
        {({ discharges }) => (
          <div className="grid gap-4 xl:grid-cols-2">
            {discharges.map((d) => {
              const authorized = d.status === "AUTHORIZED";
              return (
                <Card key={d.id} title={`${d.caseRef} · ${d.wardCode}`} actions={<><StatusBadge status={d.status} />{d.delayed && <Badge tone="red">DELAYED</Badge>}</>}>
                  {d.status === "PENDING_CLINICIAN" && (
                    <p className="mb-3 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"><OctagonAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />No clinician authorization is recorded in the system of record. Logistics cannot be completed; attempts are blocked and escalated.</p>
                  )}
                  <dl className="mb-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    <dt className="muted">Clinician authorization ref</dt><dd className="mono">{d.authorizedByRef ?? "—"}</dd>
                    <dt className="muted">Authorized at</dt><dd>{fmtDate(d.authorizedAt)}</dd>
                    <dt className="muted">Expected discharge</dt><dd>{fmtDate(d.expectedDischargeAt)}</dd>
                    <dt className="muted">Transport</dt><dd>{d.transportRequired ? (d.transport.some((t) => ["CONFIRMED", "COMPLETED"].includes(t.status)) ? "Confirmed" : "Required — not confirmed") : "Not required"}</dd>
                    <dt className="muted">Equipment to return</dt><dd>{d.equipment.length ? d.equipment.map((e) => `${e.assetTag} (${e.status.toLowerCase().replace("_", " ")})`).join(", ") : "None"}</dd>
                  </dl>
                  <ul className="space-y-1">
                    {d.tasks.map((t) => (
                      <li key={t.id} className="flex items-center gap-2 text-sm">
                        {t.status === "DONE" ? <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-label="done" /> : t.status === "BLOCKED" ? <OctagonAlert className="h-4 w-4 text-red-600" aria-label="blocked" /> : <Circle className="h-4 w-4 text-slate-400" aria-label="pending" />}
                        <span className="flex-1">{t.taskType.replaceAll("_", " ")}{t.blockedReason && <span className="muted"> — {t.blockedReason}</span>}</span>
                        {can("discharge:manage") && d.status !== "LOGISTICS_COMPLETE" && (
                          <span className="space-x-1">
                            {t.status !== "DONE" && t.taskType !== "TRANSPORT_BOOKING" && t.taskType !== "EQUIPMENT_RETURN" && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/discharge/${d.id}/tasks/${t.id}`, method: "PATCH", body: { status: "DONE" } })}>Done</button>}
                            {t.status !== "BLOCKED" && t.status !== "DONE" && <button className="btn btn-sm" onClick={() => setDlg({ kind: "block", task: t, id: d.id })}>Block…</button>}
                            {t.taskType === "TRANSPORT_BOOKING" && t.status !== "DONE" && <button className="btn btn-sm" onClick={() => setDlg({ kind: "transport", id: d.id })}>Confirm transport…</button>}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  {d.equipment.filter((e) => e.status === "CHECKED_OUT").map((e) => (
                    <div key={e.id} className="mt-2 flex items-center justify-between rounded border border-slate-200 p-2 text-xs dark:border-slate-700"><span>{e.assetTag} checked out against this discharge</span>{can("equipment:reserve") && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/equipment-reservations/${e.id}/return` })}>Record return</button>}</div>
                  ))}
                  {can("discharge:complete") && d.status !== "LOGISTICS_COMPLETE" && (
                    <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-800">
                      <button className="btn btn-primary btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/discharge/${d.id}/complete` })}>{act.isPending ? "Verifying…" : "Verify & acknowledge logistics complete"}</button>
                      {!authorized && <span className="muted ml-2 text-xs">Will be blocked: no clinician authorization.</span>}
                    </div>
                  )}
                </Card>
              );
            })}
            {dlg?.kind === "block" && <BlockDialog task={dlg.task} dischargeId={dlg.id} onClose={() => setDlg(null)} />}
            {dlg?.kind === "transport" && <TransportDialog dischargeId={dlg.id} onClose={() => setDlg(null)} />}
          </div>
        )}
      </Data>
    </>
  );
}
