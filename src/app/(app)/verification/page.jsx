"use client";
import Link from "next/link";
import { useState } from "react";
import { Badge, Card, Data, Empty, Metric, PageHeader, StatusBadge, Table, VerificationView } from "../../../components/ui";
import { fmtDate, short, useApi, useMe } from "../../../lib/client";

function Results() {
  const [status, setStatus] = useState("");
  const [category, setCategory] = useState("");
  const [open, setOpen] = useState(null);
  const qs = new URLSearchParams({ ...(status && { status }), ...(category && { category }), limit: "100" }).toString();
  const q = useApi(`/verification?${qs}`, { poll: 15000 });
  return (
    <div className="space-y-4">
      {q.data && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          <Metric label="Total checks" value={q.data.counts.total} />
          <Metric label="Verified" value={q.data.counts.verified} />
          <Metric label="Rejected" value={q.data.counts.rejected} tone={q.data.counts.rejected ? "red" : undefined} />
          <Metric label="Needs review" value={q.data.counts.needs_review} tone={q.data.counts.needs_review ? "amber" : undefined} />
          <Metric label="Insufficient evidence" value={q.data.counts.insufficient} />
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <label className="text-xs">Status <select className="input ml-1 w-auto" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{["VERIFIED", "REJECTED", "NEEDS_REVIEW", "INSUFFICIENT_EVIDENCE"].map((s) => <option key={s}>{s}</option>)}</select></label>
        <label className="text-xs">Category <select className="input ml-1 w-auto" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">All</option>{["BED", "STAFF", "EQUIPMENT", "TRANSFER", "DISCHARGE", "ANALYTICS"].map((s) => <option key={s}>{s}</option>)}</select></label>
      </div>
      <Card pad={false}>
        <Data q={q} isEmpty={(d) => d.results.length === 0} empty={<Empty title="No verification results match" />}>
          {({ results }) => (
            <ul>
              {results.map((v) => (
                <li key={v.id} className="tr px-4 py-2">
                  <button className="flex w-full flex-wrap items-center gap-2 text-left text-sm" aria-expanded={open === v.id} onClick={() => setOpen(open === v.id ? null : v.id)}>
                    <StatusBadge status={v.status} /><Badge tone="slate">{v.category}</Badge><span className="mono font-semibold">{v.actionType}</span>
                    <span className="muted text-xs">{v.source} · {v.phase} · {fmtDate(v.createdAt)}</span>
                    <span className="ml-auto text-xs">{v.reasons.filter((r) => r.kind === "FAIL").map((r) => r.code).join(", ")}</span>
                  </button>
                  {open === v.id && (
                    <div className="mt-3 rounded-md border border-slate-200 p-3 dark:border-slate-800">
                      <VerificationView v={v} />
                      <p className="muted mt-2 text-xs">Subject {v.subjectType} {v.subjectId ? short(v.subjectId) : ""}{v.executionId && <> · <Link className="underline" href={`/agents/${v.executionId}`}>workflow {short(v.executionId)}</Link></>}</p>
                      <details className="mt-2"><summary className="muted cursor-pointer text-xs">Proposal payload</summary><pre className="mono mt-1 overflow-x-auto rounded bg-slate-50 p-2 dark:bg-slate-950">{JSON.stringify(v.proposal, null, 1)}</pre></details>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Data>
      </Card>
    </div>
  );
}

function Audit() {
  const [outcome, setOutcome] = useState("");
  const q = useApi(`/audit?limit=200${outcome ? `&outcome=${outcome}` : ""}`, { poll: 20000 });
  return (
    <div className="space-y-3">
      <label className="text-xs">Outcome <select className="input ml-1 w-auto" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">All</option>{["SUCCESS", "DENIED", "CONFLICT", "REJECTED", "ERROR"].map((s) => <option key={s}>{s}</option>)}</select></label>
      <Card pad={false}>
        <Data q={q} isEmpty={(d) => d.events.length === 0} empty={<Empty title="No audit events" />}>
          {({ events }) => (
            <Table head={["Time", "Actor", "Action", "Entity", "Outcome", "Details"]}>
              {events.map((e) => (
                <tr key={e.id} className="tr"><td className="td whitespace-nowrap">{fmtDate(e.createdAt)}</td><td className="td text-xs">{e.actorLabel}</td><td className="td mono">{e.action}</td><td className="td text-xs">{e.entityType} <span className="mono">{short(e.entityId)}</span></td><td className="td"><StatusBadge status={e.outcome} /></td><td className="td mono muted max-w-md truncate" title={JSON.stringify(e.details)}>{JSON.stringify(e.details)}</td></tr>
              ))}
            </Table>
          )}
        </Data>
      </Card>
    </div>
  );
}

export default function VerificationPage() {
  const { can } = useMe();
  const [tab, setTab] = useState("results");
  return (
    <>
      <PageHeader title="Verification & Audit Center" subtitle="Every proposed action is independently verified against database state. Sensitive fields are redacted in audit details." />
      <div className="mb-4 flex gap-1.5" role="tablist">
        <button role="tab" aria-selected={tab === "results"} className={`btn btn-sm ${tab === "results" ? "btn-primary" : ""}`} onClick={() => setTab("results")}>Verification results</button>
        {can("audit:read") && <button role="tab" aria-selected={tab === "audit"} className={`btn btn-sm ${tab === "audit" ? "btn-primary" : ""}`} onClick={() => setTab("audit")}>Audit trail</button>}
      </div>
      {tab === "results" ? <Results /> : <Audit />}
    </>
  );
}
