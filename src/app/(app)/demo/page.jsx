"use client";
import { CheckCircle2, XCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Badge, Card, Data, PageHeader } from "../../../components/ui";
import { api, useAction, useApi, useUi } from "../../../lib/client";

export default function DemoLab() {
  const q = useApi("/demo/scenarios");
  const [results, setResults] = useState({});
  const [running, setRunning] = useState(null);
  const ui = useUi();
  const router = useRouter();
  const reset = useAction({ success: "Demo data reset" });
  const run = async (key) => {
    setRunning(key);
    try {
      const r = await api(`/demo/scenarios/${key}`, { method: "POST" });
      setResults((s) => ({ ...s, [key]: r }));
    } catch (e) {
      ui.toast(e.message, "error");
    } finally {
      setRunning(null);
    }
  };
  return (
    <>
      <PageHeader title="Demo Lab" subtitle="Executable scenarios that drive the real code paths (transactions, verification engine, workflow engine) against the synthetic demo hospital. Results below are observed, not scripted.">
        <Badge tone="amber">DEMO MODE · SYNTHETIC DATA</Badge>
        <button className="btn btn-danger" disabled={reset.isPending} onClick={() => { if (confirm("Reset all demo data? This deletes demo records and signs everyone out.")) reset.mutate({ path: "/demo/reset" }, { onSuccess: () => router.push("/login") }); }}>Reset demo data</button>
      </PageHeader>
      <Data q={q}>
        {({ scenarios }) => (
          <div className="space-y-4">
            {scenarios.map((s) => {
              const r = results[s.key];
              return (
                <Card key={s.key} title={`Scenario ${s.key} · ${s.title}`} actions={<button className="btn btn-primary btn-sm" disabled={running !== null} onClick={() => run(s.key)}>{running === s.key ? "Running…" : "Run scenario"}</button>}>
                  <p className="text-sm">{s.description}</p>
                  {r && (
                    <div className="mt-3 rounded-md border border-slate-200 p-3 dark:border-slate-800">
                      <div className="mb-2 flex items-center gap-2 text-sm font-semibold">{r.passed ? <Badge tone="green">ALL CHECKS PASSED</Badge> : <Badge tone="red">CHECKS FAILED</Badge>}{r.executionId && <Link className="text-xs font-normal underline" href={`/agents/${r.executionId}`}>inspect workflow</Link>}</div>
                      <ul className="space-y-1.5">
                        {r.steps.map((st, i) => (
                          <li key={i} className="flex gap-2 text-sm">
                            {st.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-label="passed" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-label="failed" />}
                            <div><div>{st.label}</div><div className="muted mono break-all">{st.detail}</div></div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </Data>
    </>
  );
}
