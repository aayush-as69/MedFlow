"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Badge, Card, Data, Empty, Field, Modal, PageHeader, StatusBadge, Table } from "../../../components/ui";
import { fmtDate, useAction, useApi, useMe, short } from "../../../lib/client";

const KINDS = [
  ["AUTO", "Let the supervisor interpret my request"], ["BED_ASSIGNMENT", "Bed assignment"], ["EQUIPMENT_ALLOCATION", "Equipment allocation"], ["STAFF_COVERAGE", "Staff coverage"],
  ["TRANSFER_COORDINATION", "Transfer coordination"], ["DISCHARGE_COMPLETION", "Discharge logistics completion"], ["OPS_REVIEW", "Operations review"],
];
const schema = z.object({ kind: z.string(), requestText: z.string().max(500).optional(), wardId: z.string().optional(), bedType: z.string().optional(), isolationRequired: z.boolean().optional(), requestRef: z.string().optional(), equipmentType: z.string().optional(), startsAt: z.string().optional(), endsAt: z.string().optional(), shiftId: z.string().optional(), transferId: z.string().optional(), dischargeId: z.string().optional() })
  .superRefine((v, ctx) => {
    const need = (k, m) => !v[k] && ctx.addIssue({ code: "custom", path: [k], message: m });
    if (v.kind === "AUTO" && !v.requestText?.trim()) need("requestText", "Describe the request");
    if (v.kind === "EQUIPMENT_ALLOCATION") { need("equipmentType", "Required"); need("startsAt", "Required"); need("endsAt", "Required"); }
    if (v.kind === "STAFF_COVERAGE") need("shiftId", "Choose a shift");
    if (v.kind === "TRANSFER_COORDINATION") need("transferId", "Choose a transfer");
    if (v.kind === "DISCHARGE_COMPLETION") need("dischargeId", "Choose a case");
    if (v.kind === "BED_ASSIGNMENT" && v.requestRef && !/^[A-Za-z0-9._-]+$/.test(v.requestRef)) ctx.addIssue({ code: "custom", path: ["requestRef"], message: "Letters, digits, . _ - only" });
  });

function StartDialog({ onClose }) {
  const { can } = useMe();
  const idem = useMemo(() => crypto.randomUUID(), []);
  const beds = useApi("/beds", { enabled: can("beds:read") });
  const staff = useApi("/staff", { enabled: can("staff:read") });
  const tr = useApi("/transfers", { enabled: can("transfers:read") });
  const dc = useApi("/discharge", { enabled: can("discharge:read") });
  const act = useAction({ invalidate: ["/agents/executions"], success: (d) => `Workflow ${d.duplicate ? "already exists (idempotent)" : "started"}: ${d.execution.status.replaceAll("_", " ")}` });
  const [defaultValues] = useState(() => ({ kind: "BED_ASSIGNMENT", bedType: "STANDARD", requestRef: `REQ-${Date.now().toString(36).toUpperCase()}` }));
  const router = useRouter();
  const { register, handleSubmit, watch, formState: { errors } } = useForm({ resolver: zodResolver(schema), defaultValues });
  const kind = watch("kind");
  const local = (ms) => new Date(Date.now() + ms - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const submit = (v) => {
    let params = {};
    if (v.kind === "BED_ASSIGNMENT") params = { requestRef: v.requestRef, requirement: { wardId: v.wardId || undefined, bedType: v.bedType || undefined, isolationRequired: v.isolationRequired || undefined } };
    if (v.kind === "EQUIPMENT_ALLOCATION") params = { equipmentType: v.equipmentType, startsAt: new Date(v.startsAt).toISOString(), endsAt: new Date(v.endsAt).toISOString(), wardId: v.wardId || undefined, requestRef: v.requestRef };
    if (v.kind === "STAFF_COVERAGE") params = { shiftId: v.shiftId };
    if (v.kind === "TRANSFER_COORDINATION") params = { transferId: v.transferId };
    if (v.kind === "DISCHARGE_COMPLETION") params = { dischargeId: v.dischargeId };
    act.mutate({ path: "/agents/executions", idempotencyKey: idem, body: { kind: v.kind === "AUTO" ? undefined : v.kind, requestText: v.requestText ?? "", params } }, { onSuccess: (d) => { onClose(); router.push(`/agents/${d.execution.id}`); } });
  };
  const wards = beds.data?.wards ?? [];
  return (
    <Modal title="Start agent workflow" onClose={onClose} wide>
      <form className="space-y-3" noValidate onSubmit={handleSubmit(submit)}>
        <Field label="Workflow"><select className="input" {...register("kind")}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Request (optional context; interpreted by the supervisor when no workflow is chosen)" error={errors.requestText?.message}><input className="input" maxLength={500} {...register("requestText")} placeholder="e.g. Summarise bottlenecks in surgical wards" /></Field>
        {kind === "BED_ASSIGNMENT" && (
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Request ref" error={errors.requestRef?.message}><input className="input" {...register("requestRef")} /></Field>
            <Field label="Ward"><select className="input" {...register("wardId")}><option value="">Any</option>{wards.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}</select></Field>
            <Field label="Bed type"><select className="input" {...register("bedType")}><option value="">No requirement recorded</option>{["STANDARD", "ICU", "ISOLATION", "PEDIATRIC", "BARIATRIC"].map((t) => <option key={t}>{t}</option>)}</select></Field>
            <label className="flex items-center gap-2 pt-5 text-sm"><input type="checkbox" {...register("isolationRequired")} /> Isolation</label>
          </div>
        )}
        {kind === "EQUIPMENT_ALLOCATION" && (
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Equipment type" error={errors.equipmentType?.message}><select className="input" {...register("equipmentType")}><option value="">Select…</option>{["VENTILATOR", "INFUSION_PUMP", "PATIENT_MONITOR", "WHEELCHAIR", "STRETCHER"].map((t) => <option key={t}>{t}</option>)}</select></Field>
            <Field label="From" error={errors.startsAt?.message}><input type="datetime-local" className="input" defaultValue={local(3600e3)} {...register("startsAt")} /></Field>
            <Field label="Until" error={errors.endsAt?.message}><input type="datetime-local" className="input" defaultValue={local(5 * 3600e3)} {...register("endsAt")} /></Field>
            <Field label="Ward"><select className="input" {...register("wardId")}><option value="">—</option>{wards.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}</select></Field>
          </div>
        )}
        {kind === "STAFF_COVERAGE" && <Field label="Open shift" error={errors.shiftId?.message}><select className="input" {...register("shiftId")}><option value="">Select…</option>{(staff.data?.shifts ?? []).filter((s) => s.status === "OPEN").map((s) => <option key={s.id} value={s.id}>{s.wardCode} · {fmtDate(s.startsAt)}{s.requiredQualification ? ` · ${s.requiredQualification}` : ""}</option>)}</select></Field>}
        {kind === "TRANSFER_COORDINATION" && <Field label="Transfer" error={errors.transferId?.message}><select className="input" {...register("transferId")}><option value="">Select…</option>{(tr.data?.transfers ?? []).filter((t) => !["COMPLETED", "CANCELLED"].includes(t.status)).map((t) => <option key={t.id} value={t.id}>{t.externalRef} · {t.status}</option>)}</select></Field>}
        {kind === "DISCHARGE_COMPLETION" && <Field label="Discharge case" error={errors.dischargeId?.message}><select className="input" {...register("dischargeId")}><option value="">Select…</option>{(dc.data?.discharges ?? []).filter((d) => d.status !== "LOGISTICS_COMPLETE").map((d) => <option key={d.id} value={d.id}>{d.caseRef} · {d.status}</option>)}</select></Field>}
        <p className="muted text-xs">Agents propose; the verification engine checks every proposal against the database; an authorized human other than you must approve before anything is committed.</p>
        <button className="btn btn-primary" disabled={act.isPending}>{act.isPending ? "Running workflow…" : "Start workflow"}</button>
      </form>
    </Modal>
  );
}

function approvalOutcome(d) {
  if (d.execution) return `Approval recorded; workflow is ${d.execution.status.replaceAll("_", " ")}`;
  if (!d.commit) return "Approval rejected; nothing was committed";
  return d.commit.ok ? "Approved and committed" : `Approved, but not committed: ${d.commit.codes.join(", ") || d.commit.status}`;
}

function Approvals() {
  const q = useApi("/approvals?status=PENDING", { poll: 10000 });
  const act = useAction({ invalidate: ["/approvals?status=PENDING", "/agents/executions"], success: approvalOutcome });
  return (
    <Card title="Human approval queue" pad={false}>
      <Data q={q} isEmpty={(d) => d.approvals.length === 0} empty={<Empty title="No approvals waiting" />}>
        {({ approvals }) => (
          <ul>
            {approvals.map((a) => (
              <li key={a.id} className="tr px-4 py-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div><span className="mono font-semibold">{a.actionType}</span> {a.needsEnhancedReview && <Badge tone="amber">enhanced review</Badge>}
                    <div className="muted text-xs">Requires <span className="mono">{a.requiredPermission}</span> · {a.executionId ? <Link className="underline" href={`/agents/${a.executionId}`}>inspect workflow {short(a.executionId)}</Link> : <span>manual action</span>} · verification <StatusBadge status={a.verification?.status ?? "—"} /></div></div>
                  <div className="flex gap-2">
                    <button className="btn btn-primary btn-sm" disabled={!a.canDecide || act.isPending} title={a.canDecide ? "" : "Your role cannot decide this approval"} onClick={() => act.mutate({ path: `/approvals/${a.id}/decide`, body: { decision: "APPROVED" } })}>Approve</button>
                    <button className="btn btn-sm" disabled={!a.canDecide || act.isPending} onClick={() => act.mutate({ path: `/approvals/${a.id}/decide`, body: { decision: "REJECTED" } })}>Reject</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Data>
    </Card>
  );
}

export default function AgentsPage() {
  const q = useApi("/agents/executions", { poll: 5000 });
  const reg = useApi("/agents/registry");
  const { can } = useMe();
  const [open, setOpen] = useState(false);
  const recover = useAction({ invalidate: ["/agents/executions"], success: (d) => `${d.recovered.length} execution(s) recovered` });
  return (
    <>
      <PageHeader title="Agent Execution Monitor" subtitle="Supervisor, six specialist agents, independent verification and human approval gates.">
        {can("agents:run") && <button className="btn" onClick={() => recover.mutate({ path: "/agents/recover" })} disabled={recover.isPending}>Run recovery sweep</button>}
        {can("agents:run") && <button className="btn btn-primary" onClick={() => setOpen(true)}>Start workflow</button>}
      </PageHeader>
      <div className="space-y-4">
        {reg.data && (
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            {Object.entries(reg.data.agents).map(([k, a]) => <div key={k} className="card p-3"><div className="text-sm font-semibold">{a.name}</div><div className="muted text-xs">{a.role}</div></div>)}
          </div>
        )}
        <Approvals />
        <Card title="Executions" pad={false}>
          <Data q={q} isEmpty={(d) => d.executions.length === 0} empty={<Empty title="No workflows yet" hint="Start one to see agents, verification and approvals in action." />}>
            {({ executions }) => (
              <Table head={["Started", "Workflow", "Status", "Requested by", "Attempt", "Outcome", ""]}>
                {executions.map((e) => (
                  <tr key={e.id} className="tr">
                    <td className="td">{fmtDate(e.createdAt)}</td><td className="td font-medium">{e.kind.replaceAll("_", " ")}</td>
                    <td className="td"><StatusBadge status={e.status} /> {e.deadLettered && <Badge tone="red">dead-letter</Badge>}</td>
                    <td className="td">{e.requester ?? "—"}</td><td className="td tabular-nums">{e.attempt}/{e.maxAttempts}</td>
                    <td className="td text-xs">{e.result?.outcome ?? e.error ?? "—"}</td>
                    <td className="td text-right"><Link className="btn btn-sm" href={`/agents/${e.id}`}>Inspect</Link></td>
                  </tr>
                ))}
              </Table>
            )}
          </Data>
        </Card>
      </div>
      {open && <StartDialog onClose={() => setOpen(false)} />}
    </>
  );
}
