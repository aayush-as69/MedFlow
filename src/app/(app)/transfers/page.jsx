"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Badge, Card, Data, Empty, Field, Modal, PageHeader, StatusBadge, Table } from "../../../components/ui";
import { fmtDate, fmtDur, useAction, useApi, useMe } from "../../../lib/client";

const schema = z.object({ externalRef: z.string().min(3, "At least 3 characters").regex(/^[A-Za-z0-9._-]+$/, "Letters, digits, . _ - only"), fromWardId: z.string().uuid("Choose sending ward"), toWardId: z.string().uuid("Choose receiving ward"), priority: z.enum(["ROUTINE", "URGENT"]) })
  .refine((v) => v.fromWardId !== v.toWardId, { path: ["toWardId"], message: "Receiving ward must differ" });

function NewTransfer({ wards, onClose }) {
  const idem = useMemo(() => crypto.randomUUID(), []);
  const act = useAction({ invalidate: ["/transfers"], success: "Transfer request created" });
  const [defaultValues] = useState(() => ({ externalRef: `TRF-${Date.now().toString(36).toUpperCase()}`, priority: "ROUTINE" }));
  const { register, handleSubmit, formState: { errors } } = useForm({ resolver: zodResolver(schema), defaultValues });
  return (
    <Modal title="New transfer request" onClose={onClose}>
      <form className="space-y-3" noValidate onSubmit={handleSubmit((v) => act.mutate({ path: "/transfers", body: v, idempotencyKey: idem }, { onSuccess: onClose }))}>
        <Field label="Transfer reference (opaque)" error={errors.externalRef?.message}><input className="input" {...register("externalRef")} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="From ward" error={errors.fromWardId?.message}><select className="input" {...register("fromWardId")}><option value="">Select…</option>{wards.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}</select></Field>
          <Field label="To ward" error={errors.toWardId?.message}><select className="input" {...register("toWardId")}><option value="">Select…</option>{wards.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}</select></Field>
        </div>
        <Field label="Priority"><select className="input" {...register("priority")}><option>ROUTINE</option><option>URGENT</option></select></Field>
        <button className="btn btn-primary" disabled={act.isPending}>Create</button>
      </form>
    </Modal>
  );
}

const NEXT = { REQUESTED: "APPROVED", APPROVED: "ACCEPTED", ACCEPTED: "IN_TRANSIT", IN_TRANSIT: "COMPLETED" };
const NEXT_LABEL = { APPROVED: "Mark approved", ACCEPTED: "Receiving unit accepts", IN_TRANSIT: "Start transit", COMPLETED: "Complete" };
const STAGES = ["REQUESTED", "APPROVED", "ACCEPTED", "IN_TRANSIT", "COMPLETED"];

export default function TransfersPage() {
  const q = useApi("/transfers", { poll: 20000 });
  const { can } = useMe();
  const act = useAction({ invalidate: ["/transfers"], success: "Transfer updated (verified)" });
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader title="Transfer Coordination" subtitle="Administrative prerequisites, receiving-unit acknowledgement and handoff records. Clinical suitability is outside MedFlow.">
        {can("transfers:manage") && <button className="btn btn-primary" onClick={() => setCreating(true)}>New transfer</button>}
      </PageHeader>
      <Data q={q} isEmpty={(d) => d.transfers.length === 0} empty={<Card><Empty title="No transfer requests" hint="Create one to start coordination." /></Card>}>
        {({ transfers, wards, requiredApprovals }) => (
          <Card pad={false}>
            <Table head={["Reference", "Route", "Priority", "Progress", "Age / SLA", "Approvals", "Actions"]}>
              {transfers.map((t) => {
                const next = NEXT[t.status];
                const missing = requiredApprovals.filter((a) => !t.approvals.includes(a));
                return (
                  <tr key={t.id} className="tr">
                    <td className="td mono font-semibold">{t.externalRef}</td>
                    <td className="td">{t.fromWard} → {t.toWard}</td>
                    <td className="td"><Badge tone={t.priority === "URGENT" ? "red" : "slate"}>{t.priority}</Badge></td>
                    <td className="td">
                      <StatusBadge status={t.status} />
                      <div className="mt-1 flex gap-0.5" aria-hidden>{STAGES.map((s, i) => <span key={s} className={`h-1 w-5 rounded ${STAGES.indexOf(t.status) >= i ? "bg-teal-600" : "bg-slate-300 dark:bg-slate-700"}`} />)}</div>
                      {t.status === "IN_TRANSIT" && <div className="muted mt-1 text-xs">{t.handoffRecordedAt ? `handoff recorded ${fmtDate(t.handoffRecordedAt)}` : "handoff not recorded"}</div>}
                    </td>
                    <td className="td tabular-nums">{t.status === "COMPLETED" || t.status === "CANCELLED" ? "—" : <span className={t.delayed ? "font-semibold text-red-600 dark:text-red-400" : ""}>{fmtDur(t.ageMinutes)} / {t.slaMinutes}m{t.delayed ? " · DELAYED" : ""}</span>}</td>
                    <td className="td text-xs">{t.approvals.map((a) => <Badge key={a} tone="green">{a.replace("_", " ")}</Badge>)} {!["COMPLETED", "CANCELLED"].includes(t.status) && missing.map((a) => can("transfers:approve") ? <button key={a} className="btn btn-sm mr-1" disabled={act.isPending} onClick={() => act.mutate({ path: `/transfers/${t.id}/approve`, body: { approvalType: a } })}>Approve {a.replace("_", " ").toLowerCase()}</button> : <Badge key={a} tone="amber">needs {a.replace("_", " ")}</Badge>)}</td>
                    <td className="td space-x-1 whitespace-nowrap">
                      {can("transfers:manage") && next && <button className="btn btn-sm btn-primary" disabled={act.isPending} onClick={() => act.mutate({ path: `/transfers/${t.id}/advance`, body: { targetStatus: next } })}>{NEXT_LABEL[next]}</button>}
                      {can("transfers:manage") && t.status === "IN_TRANSIT" && !t.handoffRecordedAt && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/transfers/${t.id}/handoff` })}>Record handoff</button>}
                      {can("transfers:manage") && !["COMPLETED", "CANCELLED"].includes(t.status) && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/transfers/${t.id}/cancel` })}>Cancel</button>}
                    </td>
                  </tr>
                );
              })}
            </Table>
            {creating && <NewTransfer wards={wards} onClose={() => setCreating(false)} />}
          </Card>
        )}
      </Data>
    </>
  );
}
