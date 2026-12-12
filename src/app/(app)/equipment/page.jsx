"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Badge, Card, Data, Empty, Field, Modal, PageHeader, StatusBadge, Table } from "../../../components/ui";
import { fmtDate, useAction, useApi, useMe } from "../../../lib/client";

const schema = z.object({ requestRef: z.string().min(3, "At least 3 characters").regex(/^[A-Za-z0-9._-]+$/, "Letters, digits, . _ - only"), startsAt: z.string().min(1, "Required"), endsAt: z.string().min(1, "Required"), wardId: z.string().optional() })
  .refine((v) => !v.startsAt || !v.endsAt || new Date(v.endsAt) > new Date(v.startsAt), { path: ["endsAt"], message: "Must end after it starts" });

const local = (ms) => new Date(Date.now() + ms - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function ReserveDialog({ item, wards, onClose }) {
  const idem = useMemo(() => crypto.randomUUID(), []);
  const act = useAction({ invalidate: ["/equipment"], success: "Equipment reserved (verified)" });
  const [defaultValues] = useState(() => ({ requestRef: `EQ-${Date.now().toString(36).toUpperCase()}`, startsAt: local(3600e3), endsAt: local(4 * 3600e3) }));
  const { register, handleSubmit, formState: { errors } } = useForm({ resolver: zodResolver(schema), defaultValues });
  return (
    <Modal title={`Reserve ${item.assetTag}`} onClose={onClose}>
      <form className="space-y-3" noValidate onSubmit={handleSubmit((v) => act.mutate({ path: `/equipment/${item.id}/reserve`, idempotencyKey: idem, body: { requestRef: v.requestRef, startsAt: new Date(v.startsAt).toISOString(), endsAt: new Date(v.endsAt).toISOString(), wardId: v.wardId || null } }, { onSuccess: onClose }))}>
        <Field label="Request reference" error={errors.requestRef?.message}><input className="input" {...register("requestRef")} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="From" error={errors.startsAt?.message}><input type="datetime-local" className="input" {...register("startsAt")} /></Field>
          <Field label="Until" error={errors.endsAt?.message}><input type="datetime-local" className="input" {...register("endsAt")} /></Field>
        </div>
        <Field label="Destination ward (optional)"><select className="input" {...register("wardId")}><option value="">—</option>{wards.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}</select></Field>
        <button className="btn btn-primary" disabled={act.isPending}>{act.isPending ? "Verifying…" : "Verify & reserve"}</button>
      </form>
    </Modal>
  );
}

function MaintDialog({ item, onClose }) {
  const act = useAction({ invalidate: ["/equipment"], success: "Maintenance updated" });
  const [reason, setReason] = useState("");
  const starting = item.status !== "MAINTENANCE";
  return (
    <Modal title={`${starting ? "Start" : "Complete"} maintenance · ${item.assetTag}`} onClose={onClose}>
      {starting && <Field label="Reason (required)"><input className="input" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} /></Field>}
      {!starting && <p className="text-sm">Mark maintenance complete and return the unit to AVAILABLE?</p>}
      <button className="btn btn-primary mt-3" disabled={act.isPending || (starting && reason.trim().length < 3)} onClick={() => act.mutate({ path: `/equipment/${item.id}/maintenance`, body: { start: starting, reason: starting ? reason : undefined } }, { onSuccess: onClose })}>{starting ? "Start maintenance" : "Complete maintenance"}</button>
    </Modal>
  );
}

export default function EquipmentPage() {
  const q = useApi("/equipment", { poll: 20000 });
  const { can } = useMe();
  const act = useAction({ invalidate: ["/equipment"], success: "Updated (verified, custody recorded)" });
  const [type, setType] = useState("ALL");
  const [status, setStatus] = useState("ALL");
  const [dlg, setDlg] = useState(null);
  return (
    <>
      <PageHeader title="Equipment Inventory" subtitle="Availability, reservations, maintenance restrictions and custody trail." />
      <Data q={q} isEmpty={(d) => d.equipment.length === 0}>
        {({ equipment, wards, custody }) => {
          const types = [...new Set(equipment.map((e) => e.equipmentType))];
          const rows = equipment.filter((e) => (type === "ALL" || e.equipmentType === type) && (status === "ALL" || e.status === status));
          return (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-3">
                <label className="text-xs">Type <select className="input ml-1 w-auto" value={type} onChange={(e) => setType(e.target.value)}><option>ALL</option>{types.map((t) => <option key={t}>{t}</option>)}</select></label>
                <label className="text-xs">Status <select className="input ml-1 w-auto" value={status} onChange={(e) => setStatus(e.target.value)}><option>ALL</option>{["AVAILABLE", "IN_USE", "MAINTENANCE", "RETIRED"].map((t) => <option key={t}>{t}</option>)}</select></label>
              </div>
              <Card pad={false}>
                {rows.length === 0 ? <Empty title="No equipment matches the filters" /> : (
                  <Table head={["Asset", "Type", "Status", "Location", "Reservations / restrictions", "Actions"]}>
                    {rows.map((e) => (
                      <tr key={e.id} className="tr">
                        <td className="td mono font-semibold">{e.assetTag}</td>
                        <td className="td">{e.equipmentType.replace("_", " ")} <span className="muted text-xs">({e.category.toLowerCase()})</span></td>
                        <td className="td"><StatusBadge status={e.status} /></td><td className="td">{e.wardCode ?? "—"}</td>
                        <td className="td space-y-1 text-xs">
                          {e.maintenance.map((m) => <div key={m.id}><Badge tone="red">maintenance</Badge> {m.reason}</div>)}
                          {e.reservations.map((r) => (
                            <div key={r.id} className="flex flex-wrap items-center gap-1"><StatusBadge status={r.status} /><span className="mono">{r.requestRef}</span><span className="muted">{fmtDate(r.startsAt)}–{fmtDate(r.endsAt)}</span>
                              {can("equipment:reserve") && r.status === "ACTIVE" && <><button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/equipment-reservations/${r.id}/checkout` })}>Check out</button><button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/equipment-reservations/${r.id}/cancel` })}>Cancel</button></>}
                              {can("equipment:reserve") && r.status === "CHECKED_OUT" && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/equipment-reservations/${r.id}/return` })}>Return</button>}
                            </div>
                          ))}
                          {!e.maintenance.length && !e.reservations.length && <span className="muted">—</span>}
                        </td>
                        <td className="td space-x-1 whitespace-nowrap">
                          {can("equipment:reserve") && e.status !== "RETIRED" && <button className="btn btn-sm" onClick={() => setDlg({ kind: "reserve", item: e })}>Reserve…</button>}
                          {can("equipment:maintain") && e.status !== "IN_USE" && e.status !== "RETIRED" && <button className="btn btn-sm" onClick={() => setDlg({ kind: "maint", item: e })}>{e.status === "MAINTENANCE" ? "Complete maint." : "Maintenance…"}</button>}
                        </td>
                      </tr>
                    ))}
                  </Table>
                )}
              </Card>
              <Card title="Custody trail (latest 25)" pad={false}>
                {custody.length === 0 ? <Empty title="No custody events" /> : (
                  <Table head={["When", "Asset", "Event", "To ward"]}>
                    {custody.map((c) => <tr key={c.id} className="tr"><td className="td">{fmtDate(c.occurredAt)}</td><td className="td mono">{c.assetTag}</td><td className="td"><StatusBadge status={c.eventType === "CHECK_OUT" ? "CHECKED_OUT" : "RETURNED"} /></td><td className="td">{c.toWardCode ?? "—"}</td></tr>)}
                  </Table>
                )}
              </Card>
              {dlg?.kind === "reserve" && <ReserveDialog item={dlg.item} wards={wards} onClose={() => setDlg(null)} />}
              {dlg?.kind === "maint" && <MaintDialog item={dlg.item} onClose={() => setDlg(null)} />}
            </div>
          );
        }}
      </Data>
    </>
  );
}
