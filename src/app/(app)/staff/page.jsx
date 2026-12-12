"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Badge, Card, Data, Empty, Field, Modal, PageHeader, StatusBadge, Table } from "../../../components/ui";
import { fmtDate, useAction, useApi, useMe } from "../../../lib/client";

const shiftSchema = z.object({ wardId: z.string().uuid("Choose a ward"), startsAt: z.string().min(1, "Required"), endsAt: z.string().min(1, "Required"), requiredQualification: z.string().optional(), requiresSupervisorApproval: z.boolean().optional() })
  .refine((v) => !v.startsAt || !v.endsAt || new Date(v.endsAt) > new Date(v.startsAt), { path: ["endsAt"], message: "Must end after it starts" });

function NewShift({ wards, onClose }) {
  const act = useAction({ invalidate: ["/staff"], success: "Open shift created" });
  const { register, handleSubmit, formState: { errors } } = useForm({ resolver: zodResolver(shiftSchema) });
  return (
    <Modal title="Create open shift" onClose={onClose}>
      <form className="space-y-3" noValidate onSubmit={handleSubmit((v) => act.mutate({ path: "/shifts", body: { wardId: v.wardId, startsAt: new Date(v.startsAt).toISOString(), endsAt: new Date(v.endsAt).toISOString(), requiredQualification: v.requiredQualification || null, requiresSupervisorApproval: !!v.requiresSupervisorApproval } }, { onSuccess: onClose }))}>
        <Field label="Ward" error={errors.wardId?.message}><select className="input" {...register("wardId")}><option value="">Select…</option>{wards.map((w) => <option key={w.id} value={w.id}>{w.code} · {w.name}</option>)}</select></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Starts" error={errors.startsAt?.message}><input type="datetime-local" className="input" {...register("startsAt")} /></Field>
          <Field label="Ends" error={errors.endsAt?.message}><input type="datetime-local" className="input" {...register("endsAt")} /></Field>
        </div>
        <Field label="Required qualification (optional)"><select className="input" {...register("requiredQualification")}><option value="">None</option><option>ICU_CERT</option><option>ISOLATION_TRAINING</option><option>BLS</option></select></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" {...register("requiresSupervisorApproval")} /> Requires supervisor approval</label>
        <button className="btn btn-primary" disabled={act.isPending}>Create shift</button>
      </form>
    </Modal>
  );
}

function AssignDialog({ shift, staff, onClose }) {
  const act = useAction({ invalidate: ["/staff"], success: "Shift assigned (verified)" });
  const [id, setId] = useState("");
  return (
    <Modal title={`Assign ${shift.wardCode} shift`} onClose={onClose}>
      <p className="muted mb-3 text-sm">{fmtDate(shift.startsAt)} → {fmtDate(shift.endsAt)}{shift.requiredQualification ? ` · requires ${shift.requiredQualification}` : ""}{shift.requiresSupervisorApproval ? " · supervisor approval required" : ""}</p>
      <Field label="Staff member" hint="The verification engine re-checks overlap, rest period, weekly hours, qualifications and approvals on commit.">
        <select className="input" value={id} onChange={(e) => setId(e.target.value)}>
          <option value="">Select…</option>
          {staff.map((s) => <option key={s.id} value={s.id}>{s.employeeCode} · {s.staffRole}{s.qualifications.length ? ` · ${s.qualifications.join("/")}` : ""}{s.isAvailable ? "" : " (unavailable)"}</option>)}
        </select>
      </Field>
      <button className="btn btn-primary mt-3" disabled={!id || act.isPending} onClick={() => act.mutate({ path: `/shifts/${shift.id}/assign`, body: { staffId: id } }, { onSuccess: onClose })}>{act.isPending ? "Verifying…" : "Verify & assign"}</button>
    </Modal>
  );
}

export default function StaffPage() {
  const q = useApi("/staff", { poll: 20000 });
  const { can } = useMe();
  const act = useAction({ invalidate: ["/staff"], success: "Shift updated" });
  const [assign, setAssign] = useState(null);
  const [creating, setCreating] = useState(false);
  const [tab, setTab] = useState("shifts");
  return (
    <>
      <PageHeader title="Staff Scheduling" subtitle="Coverage gaps and assignments. Every assignment is verified for overlap, rest period, weekly hours, qualifications and approvals.">
        {can("staff:assign") && <button className="btn btn-primary" onClick={() => setCreating(true)}>New open shift</button>}
      </PageHeader>
      <Data q={q}>
        {({ shifts, staff, wards }) => {
          const gaps = shifts.filter((s) => s.status === "OPEN" && new Date(s.endsAt) > new Date());
          return (
            <div className="space-y-4">
              <div className="flex gap-1.5" role="tablist">
                {[["shifts", `Shifts (${shifts.length})`], ["gaps", `Coverage gaps (${gaps.length})`], ["roster", `Roster (${staff.length})`]].map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={`btn btn-sm ${tab === k ? "btn-primary" : ""}`} onClick={() => setTab(k)}>{l}</button>)}
              </div>
              {tab !== "roster" && (
                <Card pad={false}>
                  {(tab === "gaps" ? gaps : shifts).length === 0 ? <Empty title={tab === "gaps" ? "No coverage gaps" : "No shifts scheduled"} /> : (
                    <Table head={["Ward", "Start", "End", "Requirement", "Status", "Staff", ""]}>
                      {(tab === "gaps" ? gaps : shifts).map((s) => (
                        <tr key={s.id} className="tr">
                          <td className="td font-medium">{s.wardCode}</td><td className="td">{fmtDate(s.startsAt)}</td><td className="td">{fmtDate(s.endsAt)}</td>
                          <td className="td">{s.requiredQualification ? <Badge tone="blue">{s.requiredQualification}</Badge> : <span className="muted">—</span>} {s.requiresSupervisorApproval && <Badge tone="amber">supervisor</Badge>}</td>
                          <td className="td"><StatusBadge status={s.status} /></td><td className="td mono">{s.staffCode ?? "—"}</td>
                          <td className="td text-right">
                            {can("staff:assign") && s.status === "OPEN" && <button className="btn btn-sm" onClick={() => setAssign(s)}>Assign…</button>}
                            {can("staff:assign") && s.status === "ASSIGNED" && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/shifts/${s.id}/unassign` })}>Unassign</button>}
                          </td>
                        </tr>
                      ))}
                    </Table>
                  )}
                </Card>
              )}
              {tab === "roster" && (
                <Card pad={false}>
                  <Table head={["Code", "Role", "Qualifications (recorded)", "Max weekly h", "Max shift h", "Available"]}>
                    {staff.map((s) => (
                      <tr key={s.id} className="tr"><td className="td mono">{s.employeeCode}</td><td className="td">{s.staffRole}</td>
                        <td className="td space-x-1">{s.qualifications.map((c) => <Badge key={c} tone="slate">{c}</Badge>)}</td>
                        <td className="td tabular-nums">{s.maxWeeklyHours}</td><td className="td tabular-nums">{s.maxShiftHours}</td><td className="td"><StatusBadge status={s.isAvailable ? "AVAILABLE" : "RETIRED"} /></td></tr>
                    ))}
                  </Table>
                </Card>
              )}
              {assign && <AssignDialog shift={assign} staff={staff} onClose={() => setAssign(null)} />}
              {creating && <NewShift wards={wards} onClose={() => setCreating(false)} />}
            </div>
          );
        }}
      </Data>
    </>
  );
}
