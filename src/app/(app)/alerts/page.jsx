"use client";
import Link from "next/link";
import { useState } from "react";
import { Badge, Card, Data, Empty, PageHeader, StatusBadge } from "../../../components/ui";
import { fmtDate, useAction, useApi, useMe } from "../../../lib/client";

const LINKS = { transfer_requests: "/transfers", staff_shifts: "/staff", discharge_authorizations: "/discharge", wards: "/beds" };

export default function AlertsPage() {
  const [status, setStatus] = useState("ACTIVE");
  const q = useApi(`/alerts?status=${status}&limit=200`, { poll: 15000 });
  const { can } = useMe();
  const act = useAction({ invalidate: [`/alerts?status=${status}&limit=200`], success: (d) => (d?.raised != null ? `Scan complete (${d.raised} condition(s) checked)` : "Updated") });
  return (
    <>
      <PageHeader title="Alerts & Escalations" subtitle="Operational alerts derived from live data, and escalations raised by verification and agents. Duplicates are suppressed while unresolved.">
        {can("alerts:manage") && <button className="btn" disabled={act.isPending} onClick={() => act.mutate({ path: "/alerts/scan" })}>Scan operations now</button>}
      </PageHeader>
      <div className="mb-3 flex gap-1.5" role="tablist">
        {[["ACTIVE", "Active"], ["ACKNOWLEDGED", "Acknowledged"], ["RESOLVED", "Resolved"]].map(([k, l]) => <button key={k} role="tab" aria-selected={status === k} className={`btn btn-sm ${status === k ? "btn-primary" : ""}`} onClick={() => setStatus(k)}>{l}</button>)}
      </div>
      <Card pad={false}>
        <Data q={q} isEmpty={(d) => d.alerts.length === 0} empty={<Empty title="No alerts in this view" />}>
          {({ alerts }) => (
            <ul>
              {alerts.map((a) => (
                <li key={a.id} className="tr flex flex-wrap items-start gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5"><StatusBadge status={a.severity} /><Badge tone={a.kind === "ESCALATION" ? "red" : "amber"}>{a.kind}</Badge><Badge tone="slate">{a.category}</Badge><StatusBadge status={a.status} /></div>
                    <p className="mt-1 text-sm font-medium">{a.title}</p>
                    {a.body && <p className="muted text-xs">{a.body}</p>}
                    <p className="muted mt-0.5 text-xs">{fmtDate(a.createdAt)}{a.entityType === "agent_execution" && <> · <Link className="underline" href={`/agents/${a.entityId}`}>open workflow</Link></>}{LINKS[a.entityType] && <> · <Link className="underline" href={LINKS[a.entityType]}>open module</Link></>}</p>
                  </div>
                  {can("alerts:manage") && a.status !== "RESOLVED" && (
                    <div className="flex gap-2">
                      {a.status === "OPEN" && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/alerts/${a.id}/ack` })}>Acknowledge</button>}
                      <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/alerts/${a.id}/resolve` })}>Resolve</button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Data>
      </Card>
    </>
  );
}
