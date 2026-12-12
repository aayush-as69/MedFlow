"use client";
import { ArrowLeft, ChevronRight } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Badge, Card, Data, Empty, EvidenceChip, PageHeader, StatusBadge, VerificationView } from "../../../../components/ui";
import { fmtDate, short, useAction, useApi, useMe } from "../../../../lib/client";

const FLOW = ["REQUESTED", "PLANNING", "AGENT_EXECUTION", "VERIFICATION", "AWAITING_APPROVAL", "COMMITTING", "COMPLETED"];
const ACTIVE = ["REQUESTED", "PLANNING", "AGENT_EXECUTION", "VERIFICATION", "COMMITTING"];

function StateStrip({ status, resume }) {
  const effective = status === "RECOVERY_PENDING" ? resume : status;
  const idx = FLOW.indexOf(effective);
  return (
    <div>
      <ol className="flex flex-wrap items-center gap-1 text-xs" aria-label="Workflow state machine">
        {FLOW.map((s, i) => (
          <li key={s} className="flex items-center gap-1">
            <span aria-current={s === status ? "step" : undefined} className={`rounded px-2 py-1 font-medium ${s === status ? "bg-teal-700 text-white" : idx > i || (status === "COMPLETED") ? "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200" : "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400"}`}>{s.replaceAll("_", " ")}</span>
            {i < FLOW.length - 1 && <ChevronRight className="h-3 w-3 text-slate-400" aria-hidden />}
          </li>
        ))}
      </ol>
      {!FLOW.includes(status) && <div className="mt-2 flex items-center gap-2 text-sm">Alternative state: <StatusBadge status={status} />{status === "RECOVERY_PENDING" && <span className="muted">resumes at {resume?.replaceAll("_", " ")}</span>}</div>}
    </div>
  );
}

function Graph({ tasks, agents }) {
  const level = {};
  const byKey = Object.fromEntries(tasks.map((t) => [t.taskKey, t]));
  const lv = (t) => (level[t.taskKey] ??= t.dependsOn.length ? 1 + Math.max(...t.dependsOn.map((d) => lv(byKey[d]))) : 0);
  tasks.forEach(lv);
  const cols = Math.max(...Object.values(level)) + 1;
  const rows = {};
  const pos = {};
  tasks.forEach((t) => { const l = level[t.taskKey]; rows[l] = (rows[l] ?? 0) + 1; pos[t.taskKey] = { x: l * 230 + 10, y: (rows[l] - 1) * 64 + 10 }; });
  const h = Math.max(...Object.values(rows)) * 64 + 10;
  const color = { SUCCEEDED: "#0f766e", FAILED: "#b91c1c", RUNNING: "#0369a1", PENDING: "#94a3b8", SKIPPED: "#94a3b8" };
  return (
    <div className="overflow-x-auto">
      <svg width={cols * 230 + 10} height={h} role="img" aria-label="Task dependency graph" className="min-w-full">
        <defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z" fill="#94a3b8" /></marker></defs>
        {tasks.flatMap((t) => t.dependsOn.map((d) => <line key={`${d}-${t.taskKey}`} x1={pos[d].x + 200} y1={pos[d].y + 22} x2={pos[t.taskKey].x} y2={pos[t.taskKey].y + 22} stroke="#94a3b8" strokeWidth="1.5" markerEnd="url(#arrow)" />))}
        {tasks.map((t) => (
          <g key={t.id} transform={`translate(${pos[t.taskKey].x},${pos[t.taskKey].y})`}>
            <rect width="200" height="44" rx="6" className="fill-white stroke-2 dark:fill-slate-900" stroke={color[t.status]} />
            <text x="10" y="18" className="fill-slate-900 text-[12px] font-semibold dark:fill-slate-100">{agents[t.agentKey]?.name ?? t.agentKey}</text>
            <text x="10" y="34" className="fill-slate-500 text-[10px]">{t.taskKey} · {t.status}{t.attempts > 1 ? ` · ${t.attempts} attempts` : ""}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

function TaskRow({ t, agents }) {
  const [open, setOpen] = useState(false);
  const o = t.output;
  return (
    <li className="tr px-4 py-2">
      <button className="flex w-full items-center gap-2 text-left text-sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className={`h-4 w-4 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden />
        <span className="font-medium">{agents[t.agentKey]?.name ?? t.agentKey}</span><span className="mono muted">{t.taskKey}</span>
        <StatusBadge status={t.status} /><span className="muted ml-auto text-xs">{t.durationMs != null ? `${t.durationMs} ms` : ""} · {t.toolCalls?.length ?? 0} tool call(s)</span>
      </button>
      {open && (
        <div className="mt-2 space-y-3 pl-6 text-sm">
          {o?.summary && <p>{o.summary}</p>}
          {o?.confidence != null && <p className="muted text-xs">Confidence {Math.round(o.confidence * 100)}% — {o.uncertainty}</p>}
          {o?.narrativeSource && <p className="muted text-xs">Narrative source: {o.narrativeSource} (untrusted text; never used to take actions)</p>}
          {t.error && <p className="text-red-600 dark:text-red-400">Error: {t.error}</p>}
          {t.retryHistory?.length > 0 && <div><div className="card-t mb-1">Retry history</div><ul className="space-y-0.5 text-xs">{t.retryHistory.map((r, i) => <li key={i}>Attempt {r.attempt} failed at {fmtDate(r.at)} — {r.error} {r.willRetry ? "→ retried" : "→ exhausted"}</li>)}</ul></div>}
          {t.toolCalls?.length > 0 && <div><div className="card-t mb-1">Tool executions (read-only)</div><ul className="space-y-0.5 text-xs">{t.toolCalls.map((c, i) => <li key={i} className="mono">{c.ok ? "✓" : "✗"} {c.name}({JSON.stringify(c.args)}) → {c.result ?? c.error} · {c.ms}ms</li>)}</ul></div>}
          {o?.findings?.length > 0 && <div><div className="card-t mb-1">Findings &amp; evidence</div><ul className="space-y-1.5">{o.findings.map((f, i) => <li key={i} className="text-xs"><StatusBadge status={f.severity} /> <span className="mono font-semibold">{f.code}</span> {f.message}<div className="mt-0.5 flex flex-wrap gap-1">{f.evidence.map((e, j) => <EvidenceChip key={j} e={e} />)}</div></li>)}</ul></div>}
          {o?.candidates?.length > 0 && <div><div className="card-t mb-1">Candidates</div><ul className="space-y-0.5 text-xs">{o.candidates.map((c) => <li key={c.id}><span className="mono font-semibold">{c.label}</span> score {c.score} — {c.explanation.join("; ")}{c.warnings?.length ? ` ⚠ ${c.warnings.join("; ")}` : ""}</li>)}</ul></div>}
          {o?.proposedActions?.length > 0 && <div><div className="card-t mb-1">Proposed actions (not authoritative)</div><ul className="space-y-0.5 text-xs">{o.proposedActions.map((a, i) => <li key={i}><span className="mono font-semibold">{a.type}</span> — {a.rationale} (confidence {Math.round(a.confidence * 100)}%)</li>)}</ul></div>}
        </div>
      )}
    </li>
  );
}

export default function ExecutionDetail() {
  const { id } = useParams();
  const q = useApi(`/agents/executions/${id}`, { poll: 3000 });
  const { can } = useMe();
  const act = useAction({ invalidate: [`/agents/executions/${id}`, "/agents/executions"], success: "Updated" });
  const decide = useAction({ invalidate: [`/agents/executions/${id}`], success: (d) => `Decision recorded; workflow is ${d.execution.status.replaceAll("_", " ")}` });
  return (
    <>
      <Link href="/agents" className="muted mb-2 inline-flex items-center gap-1 text-xs underline"><ArrowLeft className="h-3 w-3" /> All executions</Link>
      <Data q={q}>
        {({ execution: e, tasks, messages, verifications, approvals, deadLetters, agents }) => (
          <div className="space-y-4">
            <PageHeader title={e.kind.replaceAll("_", " ")} subtitle={`Execution ${short(e.id)} · started ${fmtDate(e.startedAt ?? e.createdAt)}${e.finishedAt ? ` · finished ${fmtDate(e.finishedAt)}` : ""}`}>
              <StatusBadge status={e.status} />
              {can("agents:run") && (["RECOVERY_PENDING", "FAILED", "TIMED_OUT"].includes(e.status)) && <button className="btn btn-primary btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/agents/executions/${id}/resume` })}>{e.status === "RECOVERY_PENDING" ? "Resume" : "Retry"}</button>}
              {can("agents:run") && !["COMPLETED", "REJECTED", "CANCELLED", "COMMITTING"].includes(e.status) && <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/agents/executions/${id}/cancel` })}>Cancel</button>}
            </PageHeader>
            <Card title="Workflow state"><StateStrip status={e.status} resume={e.checkpoint?.resumeStatus} />
              <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
                <div><dt className="muted">Attempt</dt><dd>{e.attempt}/{e.maxAttempts}</dd></div><div><dt className="muted">Idempotency key</dt><dd className="mono truncate" title={e.idempotencyKey}>{e.idempotencyKey.slice(0, 14)}…</dd></div>
                <div><dt className="muted">LLM provider</dt><dd>{e.llmProvider === "none" ? "none (deterministic)" : e.llmProvider}</dd></div><div><dt className="muted">Tokens in/out</dt><dd>{e.tokensIn}/{e.tokensOut}</dd></div><div><dt className="muted">Cost</dt><dd>${e.costUsd.toFixed(4)}</dd></div>
              </dl>
              {e.error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{e.error}</p>}
              {e.checkpoint?.interpretation && <p className="muted mt-2 text-xs">Supervisor interpretation: {e.checkpoint.interpretation.kind} via {e.checkpoint.interpretation.method} ({Math.round(e.checkpoint.interpretation.confidence * 100)}%)</p>}
              {e.params?.faults && <p className="mt-2"><Badge tone="amber">fault injection active (demo)</Badge></p>}
            </Card>
            <div className="grid gap-4 xl:grid-cols-2">
              <Card title="Task dependency graph (supervisor → specialists)">{tasks.length ? <Graph tasks={tasks} agents={agents} /> : <Empty title="Not planned yet" />}</Card>
              <Card title="Outcome">
                {e.result ? (
                  <div className="space-y-2 text-sm">
                    <div className="flex items-center gap-2"><Badge tone="slate">{e.result.outcome}</Badge>{e.result.humanReviewAvailable && <Badge tone="amber">human review available</Badge>}</div>
                    {e.result.summary && <p>{e.result.summary}</p>}
                    {e.result.codes?.length > 0 && <p className="text-xs">Rejection reasons: {e.result.codes.map((c) => <span key={c} className="mono mr-1 rounded bg-red-50 px-1 dark:bg-red-950">{c}</span>)}</p>}
                    {e.result.reason && <p className="text-xs">{e.result.reason}</p>}
                    {e.result.alternatives?.length > 0 && <div><div className="card-t mb-1">Suggested alternatives</div><ul className="text-xs">{e.result.alternatives.map((a) => <li key={a.id}><span className="mono font-semibold">{a.label}</span> — {a.explanation.join("; ")}</li>)}</ul></div>}
                    {e.result.committed && <div><div className="card-t mb-1">Committed</div><ul className="mono text-xs">{e.result.committed.map((c, i) => <li key={i}>{c.actionType} → {short(c.entityId)}{c.replayed ? " (replayed via idempotency key)" : ""}</li>)}</ul></div>}
                    {e.result.evidenceCheck && <p className="text-xs">Evidence check: {e.result.evidenceCheck.accepted} accepted, {e.result.evidenceCheck.dropped} dropped.</p>}
                  </div>
                ) : <Empty title="No outcome yet" />}
                {deadLetters.length > 0 && <p className="mt-2 rounded border border-red-300 bg-red-50 p-2 text-xs text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">Dead-lettered: {deadLetters[0].reason}</p>}
              </Card>
            </div>
            <Card title="Agent tasks" pad={false}>{tasks.length ? <ul>{tasks.map((t) => <TaskRow key={t.id} t={t} agents={agents} />)}</ul> : <Empty title="No tasks" />}</Card>
            <div className="grid gap-4 xl:grid-cols-2">
              <Card title="Independent verification">
                {verifications.length === 0 ? <Empty title="No verification yet" hint="Verification runs after agents finish." /> : <div className="space-y-4">{verifications.map((v) => <div key={v.id} className="rounded-md border border-slate-200 p-3 dark:border-slate-800"><div className="muted mb-1 text-xs">{v.phase} · {fmtDate(v.createdAt)}</div><VerificationView v={v} compact /></div>)}</div>}
              </Card>
              <Card title="Human approvals">
                {approvals.length === 0 ? <Empty title="No approval requested" /> : approvals.map((a) => (
                  <div key={a.id} className="mb-2 rounded-md border border-slate-200 p-3 text-sm dark:border-slate-800">
                    <div className="flex items-center justify-between gap-2"><span className="mono font-semibold">{a.actionType}</span><StatusBadge status={a.status} /></div>
                    <pre className="mono mt-1 overflow-x-auto rounded bg-slate-50 p-2 dark:bg-slate-950">{JSON.stringify(a.proposedAction.params, null, 1)}</pre>
                    <p className="muted mt-1 text-xs">Requires {a.requiredPermission}{a.decidedAt ? ` · decided ${fmtDate(a.decidedAt)}` : ""}{a.decisionNote ? ` · “${a.decisionNote}”` : ""}</p>
                    {a.status === "PENDING" && can("approvals:decide") && (
                      <div className="mt-2 flex gap-2"><button className="btn btn-primary btn-sm" disabled={decide.isPending} onClick={() => decide.mutate({ path: `/approvals/${a.id}/decide`, body: { decision: "APPROVED" } })}>Approve</button><button className="btn btn-sm" disabled={decide.isPending} onClick={() => decide.mutate({ path: `/approvals/${a.id}/decide`, body: { decision: "REJECTED" } })}>Reject</button></div>
                    )}
                  </div>
                ))}
              </Card>
            </div>
            <Card title="Structured agent messages" pad={false}>
              <ol className="max-h-80 overflow-auto">{messages.map((m) => <li key={m.id} className="tr px-4 py-1.5 text-xs"><span className="muted">{fmtDate(m.createdAt)}</span> <span className="mono font-semibold">{m.fromAgent}</span> → <span className="mono">{m.toAgent}</span> <Badge tone="slate">{m.messageType}</Badge> <span className="mono muted break-all">{JSON.stringify(m.payload).slice(0, 180)}</span></li>)}</ol>
            </Card>
            {ACTIVE.includes(e.status) && <p className="muted text-xs">This page refreshes every 3 seconds while the workflow is active.</p>}
          </div>
        )}
      </Data>
    </>
  );
}
