"use client";
import { useState } from "react";
import { Badge, Card, Data, PageHeader } from "../../../../components/ui";
import { useAction, useApi } from "../../../../lib/client";

const HELP = {
  "bed.require_assignment_approval": "Require a recorded approver (beds:assign) for every bed assignment.",
  "staff.min_rest_hours": "Minimum rest between two shifts for the same person.",
  "staff.hours_warning_ratio": "Share of the weekly-hour limit that triggers NEEDS_REVIEW.",
  "transfer.required_approvals": "Administrative approvals required before a transfer is APPROVED (comma separated: SENDING_UNIT, BED_MANAGEMENT, RECEIVING_UNIT).",
  "transfer.default_sla_minutes": "Default delay threshold for transfer alerts.",
  "workflow.max_attempts": "Per-agent-task retries after the first attempt.",
  "workflow.timeout_seconds": "Execution timeout for agent workflows.",
  "workflow.four_eyes": "Requester cannot approve their own workflow.",
  "workflow.min_confidence": "Agent proposals below this confidence are forced to NEEDS_REVIEW.",
  "agent.llm_provider": "Narrative provider for supervisor summaries (none = deterministic). LLM text is untrusted and never triggers actions.",
  "retention.notification_days": "Resolved alerts older than this are purged by the retention job.",
  "retention.execution_days": "Finished workflows older than this are purged by the retention job.",
  "retention.audit_days": "Audit events older than this are purged by the retention job.",
  "security.session_hours": "Session lifetime for new sign-ins.",
};

function Row({ k, value, def }) {
  const act = useAction({ invalidate: ["/admin/settings"], success: `Saved ${k}` });
  const [v, setV] = useState(Array.isArray(value) ? value.join(", ") : value);
  const type = Array.isArray(def) ? "list" : typeof def;
  const parse = () => (type === "list" ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : type === "number" ? Number(v) : v);
  const dirty = JSON.stringify(parse()) !== JSON.stringify(value);
  return (
    <li className="tr flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1"><div className="mono font-semibold">{k}</div><div className="muted text-xs">{HELP[k]}</div></div>
      {type === "boolean" ? <input type="checkbox" aria-label={k} checked={!!v} onChange={(e) => setV(e.target.checked)} />
        : k === "agent.llm_provider" ? <select aria-label={k} className="input w-40" value={v} onChange={(e) => setV(e.target.value)}><option>none</option><option>gemini</option><option>openai</option></select>
        : <input aria-label={k} className="input w-56" type={type === "number" ? "number" : "text"} step="any" min="0" value={v} onChange={(e) => setV(e.target.value)} />}
      <button className="btn btn-sm btn-primary" disabled={!dirty || act.isPending} onClick={() => act.mutate({ path: "/admin/settings", method: "PUT", body: { key: k, value: parse() } })}>Save</button>
    </li>
  );
}

export default function SettingsPage() {
  const q = useApi("/admin/settings");
  const retention = useAction({ success: (d) => `Retention run: ${d.notificationsDeleted} alerts, ${d.executionsDeleted} workflows, ${d.auditEventsDeleted} audit events deleted` });
  return (
    <>
      <PageHeader title="System Configuration" subtitle="Hospital-level policy settings. Every change is audited with before/after values." />
      <Data q={q}>
        {({ settings, defaults, llm }) => (
          <div className="space-y-4">
            <Card title="LLM providers (server-side keys)">
              <div className="flex flex-wrap gap-2 text-sm"><Badge tone={llm.geminiConfigured ? "green" : "slate"}>Gemini key {llm.geminiConfigured ? "configured" : "not configured"}</Badge><Badge tone={llm.openaiConfigured ? "green" : "slate"}>OpenAI key {llm.openaiConfigured ? "configured" : "not configured"}</Badge></div>
              <p className="muted mt-2 text-xs">Keys are read from environment variables on the server and never sent to the browser. If a provider fails or is unconfigured the supervisor falls back to a deterministic summary.</p>
            </Card>
            <Card title="Policy settings" pad={false}><ul>{Object.keys(defaults).map((k) => <Row key={`${k}:${JSON.stringify(settings[k])}`} k={k} value={settings[k]} def={defaults[k]} />)}</ul></Card>
            <Card title="Data retention">
              <p className="muted mb-2 text-sm">Run the retention job now using the retention windows above. Audit events are retained for the configured period.</p>
              <button className="btn" disabled={retention.isPending} onClick={() => { if (confirm("Delete records older than the configured retention windows?")) retention.mutate({ path: "/admin/retention/run" }); }}>Run retention job</button>
            </Card>
          </div>
        )}
      </Data>
    </>
  );
}
