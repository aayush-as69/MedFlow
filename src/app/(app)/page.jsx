"use client";
import { Activity, AlertTriangle, Bed, CalendarClock, ClipboardCheck, ShieldX, Truck, Wrench, ArrowRightLeft, Siren } from "lucide-react";
import Link from "next/link";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card, Data, Empty, Metric, PageHeader, StatusBadge, Badge } from "../../components/ui";
import { fmtDate, useApi } from "../../lib/client";

export default function CommandCenter() {
  const q = useApi("/dashboard", { poll: 15000 });
  return (
    <>
      <PageHeader title="Hospital Operations Command Center" subtitle="Live operational picture. Every figure is computed from the database at request time." />
      <Data q={q}>
        {({ metrics: m, hospital, executions, alerts, approvals }) => (
          <div className="space-y-4">
            {hospital.isDemo && <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">Demo hospital: all records are synthetic and reproducible. No patient names or identifiable records exist in this dataset.</p>}
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              <Metric icon={Bed} label="Bed occupancy" value={`${m.beds.occupancyPct}%`} sub={`${m.beds.occupied} of ${m.beds.total} active beds`} tone={m.beds.occupancyPct >= 95 ? "red" : m.beds.occupancyPct >= 85 ? "amber" : undefined} href="/beds" />
              <Metric icon={Bed} label="Available beds" value={m.beds.available} sub={`${m.beds.reserved} reserved · ${m.beds.cleaning} cleaning · ${m.beds.out_of_service} out of service`} href="/beds" />
              <Metric icon={ArrowRightLeft} label="Pending transfers" value={m.transfers.pending} sub={`${m.transfers.delayed} past SLA`} tone={m.transfers.delayed ? "red" : undefined} href="/transfers" />
              <Metric icon={Truck} label="Discharge delays" value={m.discharge.delayed} sub={`${m.discharge.authorized_pending} authorized awaiting logistics · ${m.discharge.blockedTasks} blocked tasks`} tone={m.discharge.delayed ? "amber" : undefined} href="/discharge" />
              <Metric icon={Wrench} label="Equipment available" value={`${m.equipment.available}/${m.equipment.total}`} sub={`${m.equipment.in_use} in use · ${m.equipment.maintenance} maintenance`} href="/equipment" />
              <Metric icon={CalendarClock} label="Staffing gaps (48h)" value={m.staffing.gaps_48h} sub={`${m.staffing.open_total} open shifts in total`} tone={m.staffing.gaps_48h ? "amber" : undefined} href="/staff" />
              <Metric icon={Activity} label="Active agent workflows" value={m.workflows.active} sub={`${m.workflows.failed} failed / dead-lettered`} href="/agents" />
              <Metric icon={ClipboardCheck} label="Pending human approvals" value={m.workflows.pendingApprovals} sub="awaiting authorized approver" tone={m.workflows.pendingApprovals ? "amber" : undefined} href="/agents" />
              <Metric icon={ShieldX} label="Verification failures (24h)" value={m.verification.rejected_24h} sub={`of ${m.verification.total_24h} checks · ${m.verification.verified_24h} verified`} tone={m.verification.rejected_24h ? "amber" : undefined} href="/verification" />
              <Metric icon={Siren} label="Critical alerts" value={m.alerts.critical} sub={`${m.alerts.open} open · ${m.alerts.escalations} escalations`} tone={m.alerts.critical ? "red" : undefined} href="/alerts" />
            </div>

            <div className="grid gap-4 xl:grid-cols-3">
              <Card title="Ward utilisation (operational capacity limits)" className="xl:col-span-2">
                <div className="h-64" role="img" aria-label="Stacked bar chart of occupied, reserved and available beds per ward">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={m.wards.map((w) => ({ ward: w.code, Occupied: w.occupied, Reserved: w.reserved, Available: w.available }))}>
                      <CartesianGrid strokeDasharray="3 3" strokeOpacity={0.3} />
                      <XAxis dataKey="ward" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Legend wrapperStyle={{ fontSize: 12 }} />
                      <Bar dataKey="Occupied" stackId="a" fill="#b91c1c" />
                      <Bar dataKey="Reserved" stackId="a" fill="#d97706" />
                      <Bar dataKey="Available" stackId="a" fill="#0f766e" />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </Card>
              <Card title="24h capacity outlook (heuristic)">
                <div className="text-3xl font-semibold tabular-nums">{m.forecast.projectedOccupancyPct}%</div>
                <p className="muted mt-1 text-xs">Projected occupancy. {m.forecast.method}.</p>
                <dl className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
                  <div><dt className="muted">Occupied</dt><dd className="text-base font-semibold">{m.forecast.inputs.occupied}</dd></div>
                  <div><dt className="muted">Discharges ≤24h</dt><dd className="text-base font-semibold">−{m.forecast.inputs.dueDischarges24h}</dd></div>
                  <div><dt className="muted">Pending transfers</dt><dd className="text-base font-semibold">+{m.forecast.inputs.pendingTransfers}</dd></div>
                </dl>
              </Card>
            </div>

            <div className="grid gap-4 lg:grid-cols-3">
              <Card title="Open alerts" actions={<Link href="/alerts" className="text-xs underline">All</Link>} pad={false}>
                {alerts.length === 0 ? <Empty title="No open alerts" /> : (
                  <ul>{alerts.map((a) => (
                    <li key={a.id} className="tr flex items-start gap-2 px-4 py-2 text-sm">
                      <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${a.severity === "CRITICAL" ? "text-red-500" : "text-amber-500"}`} aria-hidden />
                      <div className="min-w-0"><div className="truncate">{a.title}</div><div className="muted text-xs">{a.kind} · {a.category} · {fmtDate(a.createdAt)}</div></div>
                    </li>
                  ))}</ul>
                )}
              </Card>
              <Card title="Pending approvals" actions={<Link href="/agents" className="text-xs underline">Review</Link>} pad={false}>
                {approvals.length === 0 ? <Empty title="No approvals pending" /> : (
                  <ul>{approvals.map((a) => (
                    <li key={a.id} className="tr px-4 py-2 text-sm"><div className="flex items-center justify-between gap-2"><span className="mono">{a.actionType}</span><StatusBadge status={a.needsEnhancedReview ? "NEEDS_REVIEW" : "PENDING"} /></div>{a.executionId ? <Link className="muted text-xs underline" href={`/agents/${a.executionId}`}>workflow {a.executionId.slice(0, 8)}</Link> : <Link className="muted text-xs underline" href="/agents">manual action</Link>}</li>
                  ))}</ul>
                )}
              </Card>
              <Card title="Recent agent workflows" actions={<Link href="/agents" className="text-xs underline">Monitor</Link>} pad={false}>
                {executions.length === 0 ? <Empty title="No workflows yet" /> : (
                  <ul>{executions.map((e) => (
                    <li key={e.id} className="tr px-4 py-2 text-sm"><div className="flex items-center justify-between gap-2"><Link className="underline" href={`/agents/${e.id}`}>{e.kind.replaceAll("_", " ")}</Link><StatusBadge status={e.status} /></div><div className="muted text-xs">{fmtDate(e.createdAt)}</div></li>
                  ))}</ul>
                )}
              </Card>
            </div>
            <p className="muted text-right text-xs">Source: {m.source} · generated {fmtDate(m.generatedAt)} <Badge tone="slate">auto-refresh 15s</Badge></p>
          </div>
        )}
      </Data>
    </>
  );
}
