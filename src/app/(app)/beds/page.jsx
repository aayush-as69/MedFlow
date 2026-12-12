"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Card, Data, Field, Modal, PageHeader, StatusBadge, Badge } from "../../../components/ui";
import { fmtDate, useAction, useApi, useMe } from "../../../lib/client";

const schema = z.object({
  requestRef: z.string().min(3, "At least 3 characters").max(60).regex(/^[A-Za-z0-9._-]+$/, "Letters, digits, . _ - only"),
  bedType: z.string().optional(),
  isolationRequired: z.boolean().optional(),
  monitoringRequired: z.boolean().optional(),
});

function cardTone(b) {
  if (b.assignment || b.status === "OCCUPIED") return "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40";
  if (b.reservation) return "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40";
  if (b.status === "AVAILABLE") return "border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40";
  return "border-slate-300 bg-slate-100 dark:border-slate-700 dark:bg-slate-800";
}

function BedDialog({ bed, ward, onClose }) {
  const { can } = useMe();
  const idem = useMemo(() => crypto.randomUUID(), []);
  const act = useAction({ invalidate: ["/beds"], success: (d) => d?.message ?? "Done" });
  // Lazy initial state: the generated reference is created once per dialog, not on every render.
  const [defaultValues] = useState(() => ({ requestRef: `REQ-${Date.now().toString(36).toUpperCase()}`, bedType: "STANDARD" }));
  const { register, handleSubmit, formState: { errors } } = useForm({ resolver: zodResolver(schema), defaultValues });
  const free = bed.status === "AVAILABLE" && !bed.reservation && !bed.assignment;
  const run = (p) => act.mutate(p, { onSuccess: onClose });
  return (
    <Modal title={`${ward.code} / ${bed.label}`} onClose={onClose}>
      <div className="mb-3 flex flex-wrap gap-1.5">
        <StatusBadge status={bed.reservation ? "RESERVED" : bed.status} />
        <Badge tone="slate">{bed.bedType}</Badge>
        {bed.hasIsolation && <Badge tone="violet">isolation</Badge>}
        {bed.hasMonitoring && <Badge tone="blue">monitoring</Badge>}
        {!bed.isActive && <Badge tone="red">inactive</Badge>}
      </div>
      {bed.reservation && (
        <div className="mb-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm dark:border-amber-800 dark:bg-amber-950">
          Reservation <span className="mono">{bed.reservation.requestRef}</span> · expires {fmtDate(bed.reservation.expiresAt)}
          <div className="mt-2 flex gap-2">
            {can("beds:assign") && <button className="btn btn-primary btn-sm" disabled={act.isPending} onClick={() => run({ path: `/reservations/${bed.reservation.id}/assign` })}>Approve &amp; assign</button>}
            {can("beds:reserve") && <button className="btn btn-sm" disabled={act.isPending} onClick={() => run({ path: `/reservations/${bed.reservation.id}/release` })}>Release reservation</button>}
          </div>
        </div>
      )}
      {bed.assignment && <p className="mb-3 text-sm">Active assignment <span className="mono">{bed.assignment.ref}</span> since {fmtDate(bed.assignment.startedAt)}.</p>}
      {free && can("beds:reserve") && (
        <form className="space-y-3" noValidate onSubmit={handleSubmit((v) => act.mutate({ path: `/beds/${bed.id}/reserve`, idempotencyKey: idem, body: { requestRef: v.requestRef, requirement: { ...(v.bedType ? { bedType: v.bedType } : {}), isolationRequired: v.isolationRequired || undefined, monitoringRequired: v.monitoringRequired || undefined } } }, { onSuccess: onClose }))}>
          <h3 className="card-t">Reserve this bed</h3>
          <Field label="Request reference (opaque, no patient identifiers)" error={errors.requestRef?.message}><input className="input" aria-invalid={!!errors.requestRef} {...register("requestRef")} /></Field>
          <p className="muted text-xs">Recorded operational placement requirement (supplied by the approved request; MedFlow does not infer clinical needs):</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Required bed type"><select className="input" {...register("bedType")}><option value="">No constraint recorded</option>{["STANDARD", "ICU", "ISOLATION", "PEDIATRIC", "BARIATRIC"].map((t) => <option key={t}>{t}</option>)}</select></Field>
            <div className="space-y-1 pt-5 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" {...register("isolationRequired")} /> Isolation capability</label>
              <label className="flex items-center gap-2"><input type="checkbox" {...register("monitoringRequired")} /> Monitoring capability</label>
            </div>
          </div>
          <button className="btn btn-primary" disabled={act.isPending}>{act.isPending ? "Verifying…" : "Verify & reserve"}</button>
        </form>
      )}
      {!free && !bed.reservation && !bed.assignment && <p className="muted text-sm">This bed is {bed.status.toLowerCase().replace("_", " ")}.</p>}
      {can("beds:manage") && !bed.reservation && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
          <span className="card-t">Operational status</span>
          {(bed.assignment ? ["CLEANING"] : ["AVAILABLE", "CLEANING", "OUT_OF_SERVICE"]).filter((s) => s !== bed.status).map((s) => (
            <button key={s} className="btn btn-sm" disabled={act.isPending} onClick={() => run({ path: `/beds/${bed.id}/status`, method: "PATCH", body: { status: s } })}>{bed.assignment ? "End assignment → " : "Set "}{s.replace("_", " ")}</button>
          ))}
        </div>
      )}
    </Modal>
  );
}

export default function BedsPage() {
  const q = useApi("/beds", { poll: 15000 });
  const [filter, setFilter] = useState("ALL");
  const [sel, setSel] = useState(null);
  return (
    <>
      <PageHeader title="Bed Management" subtitle="Reservations and assignments are verified inside a database transaction with row locks; double assignment is impossible." />
      <Data q={q} isEmpty={(d) => d.wards.length === 0}>
        {({ wards }) => (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Ward filter">
              {["ALL", ...wards.map((w) => w.code)].map((c) => <button key={c} role="tab" aria-selected={filter === c} className={`btn btn-sm ${filter === c ? "btn-primary" : ""}`} onClick={() => setFilter(c)}>{c}</button>)}
            </div>
            <div className="flex flex-wrap gap-3 text-xs">
              {[["Available", "bg-emerald-500"], ["Reserved", "bg-amber-500"], ["Occupied", "bg-red-500"], ["Cleaning / out of service", "bg-slate-400"]].map(([l, c]) => <span key={l} className="flex items-center gap-1"><span className={`h-2.5 w-2.5 rounded-sm ${c}`} aria-hidden />{l}</span>)}
            </div>
            {wards.filter((w) => filter === "ALL" || w.code === filter).map((w) => {
              const occ = w.beds.filter((b) => b.status === "OCCUPIED").length, res = w.beds.filter((b) => b.reservation).length;
              return (
                <Card key={w.id} title={`${w.code} · ${w.name}`} actions={<span className="text-xs tabular-nums"><Badge tone={occ + res >= w.capacityLimit ? "red" : "slate"}>{occ} occupied + {res} reserved / limit {w.capacityLimit}</Badge></span>}>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8">
                    {w.beds.map((b) => (
                      <button key={b.id} onClick={() => setSel({ bed: b, ward: w })} className={`rounded-md border p-2 text-left text-xs transition-shadow hover:shadow-md ${cardTone(b)}`} aria-label={`${w.code} bed ${b.label}, ${b.reservation ? "reserved" : b.status.toLowerCase()}`}>
                        <div className="flex items-center justify-between"><span className="font-semibold">{b.label}</span><span className="muted">{b.bedType.slice(0, 3)}</span></div>
                        <div className="mt-1 truncate">{b.reservation ? "Reserved" : b.status.replace("_", " ")}</div>
                      </button>
                    ))}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </Data>
      {sel && <BedDialog bed={q.data.wards.find((w) => w.id === sel.ward.id).beds.find((b) => b.id === sel.bed.id) ?? sel.bed} ward={sel.ward} onClose={() => setSel(null)} />}
    </>
  );
}
