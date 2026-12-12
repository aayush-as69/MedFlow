"use client";
import { Bar, BarChart, CartesianGrid, Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card, Data, Empty, Metric, PageHeader } from "../../../components/ui";
import { fmtDate, useApi } from "../../../lib/client";

const COLORS = { VERIFIED: "#0f766e", REJECTED: "#b91c1c", NEEDS_REVIEW: "#d97706", INSUFFICIENT_EVIDENCE: "#7c3aed", COMPLETED: "#0f766e", FAILED: "#b91c1c", AWAITING_APPROVAL: "#d97706", CANCELLED: "#64748b", NEEDS_REVIEW_: "#d97706", RECOVERY_PENDING: "#ea580c", TIMED_OUT: "#991b1b" };
const palette = ["#0f766e", "#0369a1", "#d97706", "#7c3aed", "#b91c1c", "#475569", "#be185d"];

function Chart({ label, children, empty }) {
  return <div className="h-64" role="img" aria-label={label}>{empty ? <Empty title="No data yet" /> : <ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer>}</div>;
}

export default function AnalyticsPage() {
  const q = useApi("/analytics", { poll: 30000 });
  return (
    <>
      <PageHeader title="Operational Analytics" subtitle="Utilisation, workflow outcomes and verification quality. All series are aggregated from the database." />
      <Data q={q}>
        {({ analytics: a, metrics: m }) => {
          const vByStatus = Object.values(a.verificationByStatus.reduce((acc, r) => { (acc[r.category] ??= { category: r.category })[r.status] = r.n; return acc; }, {}));
          const execByStatus = Object.entries(a.executionsByStatus.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + r.n }), {})).map(([name, value]) => ({ name, value }));
          const total = a.verificationByStatus.reduce((s, r) => s + r.n, 0), rej = a.verificationByStatus.filter((r) => r.status === "REJECTED").reduce((s, r) => s + r.n, 0);
          return (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Metric label="Occupancy" value={`${m.beds.occupancyPct}%`} sub={`${m.beds.occupied}/${m.beds.total} beds`} />
                <Metric label="Verification rejection rate" value={total ? `${Math.round((rej / total) * 100)}%` : "—"} sub={`${rej} of ${total} checks`} />
                <Metric label="Avg workflow latency" value={a.latency.total ? `${a.latency.avg_ms} ms` : "—"} sub={`${a.latency.total} finished workflows`} />
                <Metric label="LLM cost (total)" value={`$${Number(a.latency.total_cost).toFixed(4)}`} sub="0 when provider = none" />
              </div>
              <div className="grid gap-4 xl:grid-cols-2">
                <Card title="Ward load (occupied / reserved vs. operational limit)">
                  <Chart label="Ward load bar chart" empty={!a.wardUtil.length}>
                    <BarChart data={a.wardUtil}><CartesianGrid strokeDasharray="3 3" strokeOpacity={0.3} /><XAxis dataKey="code" tick={{ fontSize: 11 }} /><YAxis allowDecimals={false} tick={{ fontSize: 11 }} /><Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} /><Bar dataKey="occupied" name="Occupied" stackId="a" fill="#b91c1c" /><Bar dataKey="reserved" name="Reserved" stackId="a" fill="#d97706" /><Bar dataKey="capacity_limit" name="Limit" fill="#94a3b8" /></BarChart>
                  </Chart>
                </Card>
                <Card title="Equipment by type and status">
                  <Chart label="Equipment status chart" empty={!a.equipmentByType.length}>
                    <BarChart data={a.equipmentByType.map((e) => ({ ...e, equipment_type: e.equipment_type.replace("_", " ") }))}><CartesianGrid strokeDasharray="3 3" strokeOpacity={0.3} /><XAxis dataKey="equipment_type" tick={{ fontSize: 10 }} /><YAxis allowDecimals={false} tick={{ fontSize: 11 }} /><Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} /><Bar dataKey="available" name="Available" stackId="a" fill="#0f766e" /><Bar dataKey="in_use" name="In use" stackId="a" fill="#0369a1" /><Bar dataKey="maintenance" name="Maintenance" stackId="a" fill="#b91c1c" /></BarChart>
                  </Chart>
                </Card>
                <Card title="Verification outcomes by category">
                  <Chart label="Verification outcomes chart" empty={!vByStatus.length}>
                    <BarChart data={vByStatus}><CartesianGrid strokeDasharray="3 3" strokeOpacity={0.3} /><XAxis dataKey="category" tick={{ fontSize: 11 }} /><YAxis allowDecimals={false} tick={{ fontSize: 11 }} /><Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} />{["VERIFIED", "REJECTED", "NEEDS_REVIEW", "INSUFFICIENT_EVIDENCE"].map((s) => <Bar key={s} dataKey={s} stackId="a" fill={COLORS[s]} />)}</BarChart>
                  </Chart>
                </Card>
                <Card title="Workflow executions by status">
                  <Chart label="Workflow status pie chart" empty={!execByStatus.length}>
                    <PieChart><Pie data={execByStatus} dataKey="value" nameKey="name" outerRadius={90} label={(e) => `${e.name.replaceAll("_", " ")} (${e.value})`} labelLine={false} fontSize={10}>{execByStatus.map((e, i) => <Cell key={e.name} fill={COLORS[e.name] ?? palette[i % palette.length]} />)}</Pie><Tooltip /></PieChart>
                  </Chart>
                </Card>
              </div>
              <div className="grid gap-4 xl:grid-cols-2">
                <Card title="Top verification rejection reasons" pad={false}>
                  {a.rejectionReasons.length === 0 ? <Empty title="No rejections recorded" /> : <ul>{a.rejectionReasons.map((r) => <li key={r.code} className="tr flex justify-between px-4 py-2 text-sm"><span className="mono">{r.code}</span><span className="tabular-nums">{r.n}</span></li>)}</ul>}
                </Card>
                <Card title="Agent task performance" pad={false}>
                  {a.taskLatency.length === 0 ? <Empty title="No agent tasks yet" /> : (
                    <table className="w-full text-sm"><thead><tr><th className="th">Agent</th><th className="th">Runs</th><th className="th">Avg ms</th><th className="th">Failures</th><th className="th">Retries</th></tr></thead><tbody>{a.taskLatency.map((t) => <tr key={t.agent_key} className="tr"><td className="td mono">{t.agent_key}</td><td className="td tabular-nums">{t.runs}</td><td className="td tabular-nums">{t.avg_ms}</td><td className="td tabular-nums">{t.failures}</td><td className="td tabular-nums">{t.retries}</td></tr>)}</tbody></table>
                  )}
                </Card>
              </div>
              <p className="muted text-right text-xs">Source: {a.source} · {fmtDate(a.generatedAt)}</p>
            </div>
          );
        }}
      </Data>
    </>
  );
}
