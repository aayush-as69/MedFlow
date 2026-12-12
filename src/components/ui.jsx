"use client";
import { AlertTriangle, CheckCircle2, CircleHelp, Inbox, Loader2, ShieldAlert, X, XCircle } from "lucide-react";
import { useEffect, useRef } from "react";

const TONES = {
  green: "bg-emerald-50 text-emerald-800 ring-emerald-600/30 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-500/30",
  red: "bg-red-50 text-red-800 ring-red-600/30 dark:bg-red-950 dark:text-red-300 dark:ring-red-500/30",
  amber: "bg-amber-50 text-amber-900 ring-amber-600/30 dark:bg-amber-950 dark:text-amber-300 dark:ring-amber-500/30",
  blue: "bg-sky-50 text-sky-800 ring-sky-600/30 dark:bg-sky-950 dark:text-sky-300 dark:ring-sky-500/30",
  violet: "bg-violet-50 text-violet-800 ring-violet-600/30 dark:bg-violet-950 dark:text-violet-300 dark:ring-violet-500/30",
  slate: "bg-slate-100 text-slate-700 ring-slate-500/20 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-500/30",
};

export const toneFor = (s) =>
  ({
    VERIFIED: "green", COMPLETED: "green", AVAILABLE: "green", DONE: "green", ASSIGNED: "green", APPROVED: "green", CONFIRMED: "green", SUCCEEDED: "green", LOGISTICS_COMPLETE: "green", RETURNED: "green", RESOLVED: "green", SUCCESS: "green", INFO: "slate",
    REJECTED: "red", FAILED: "red", TIMED_OUT: "red", CRITICAL: "red", OCCUPIED: "red", OUT_OF_SERVICE: "red", MAINTENANCE: "red", BLOCKED: "red", DENIED: "red", CONFLICT: "red", ERROR: "red", FAIL: "red", ESCALATION: "red",
    NEEDS_REVIEW: "amber", AWAITING_APPROVAL: "amber", WARNING: "amber", PENDING: "amber", RECOVERY_PENDING: "amber", CLEANING: "amber", REVIEW: "amber", OPEN: "amber", PENDING_CLINICIAN: "amber", REQUESTED: "amber", ACKNOWLEDGED: "blue",
    INSUFFICIENT_EVIDENCE: "violet", MISSING: "violet", CANCELLED: "slate", EXPIRED: "slate", RETIRED: "slate", REVOKED: "slate",
    IN_USE: "blue", RUNNING: "blue", PLANNING: "blue", AGENT_EXECUTION: "blue", VERIFICATION: "blue", COMMITTING: "blue", ACTIVE: "blue", IN_TRANSIT: "blue", ACCEPTED: "blue", AUTHORIZED: "blue", CHECKED_OUT: "blue", ALERT: "amber",
  })[s] ?? "slate";

export function Badge({ children, tone, status }) {
  const t = tone ?? toneFor(status ?? children);
  return <span className={`badge ${TONES[t]}`}>{children}</span>;
}
export const StatusBadge = ({ status }) => <Badge status={status}>{String(status ?? "—").replaceAll("_", " ")}</Badge>;

export function PageHeader({ title, subtitle, children }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="muted mt-0.5 max-w-3xl text-sm">{subtitle}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

export function Card({ title, actions, children, className = "", pad = true }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card-h">
          <h2 className="card-t">{title}</h2>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className={pad ? "p-4" : ""}>{children}</div>
    </section>
  );
}

export function Spinner({ label = "Loading" }) {
  return (
    <div role="status" className="muted flex items-center gap-2 p-6 text-sm">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {label}…
    </div>
  );
}

export function Empty({ title = "Nothing to show", hint }) {
  return (
    <div className="muted flex flex-col items-center gap-1 p-8 text-center text-sm">
      <Inbox className="h-6 w-6" aria-hidden />
      <p className="font-medium text-slate-700 dark:text-slate-200">{title}</p>
      {hint && <p>{hint}</p>}
    </div>
  );
}

export function ErrorBox({ error, retry }) {
  return (
    <div role="alert" className="m-4 flex items-start gap-2 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div className="flex-1">
        <p className="font-medium">{error?.status === 403 ? "You do not have access to this data" : "Could not load data"}</p>
        <p className="opacity-80">{error?.message}</p>
      </div>
      {retry && <button className="btn btn-sm" onClick={retry}>Retry</button>}
    </div>
  );
}

/** Loading / error / empty wrapper for react-query results. */
export function Data({ q, isEmpty, empty, children }) {
  if (q.isLoading) return <Spinner />;
  if (q.isError) return <ErrorBox error={q.error} retry={() => q.refetch()} />;
  if (isEmpty?.(q.data)) return empty ?? <Empty />;
  return children(q.data);
}

export function Modal({ title, onClose, children, wide }) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    const onKey = (e) => e.key === "Escape" && onClose();
    el?.addEventListener("cancel", (e) => { e.preventDefault(); onClose(); });
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <dialog ref={ref} aria-labelledby="modal-title" className={`m-auto w-full ${wide ? "max-w-3xl" : "max-w-md"} rounded-lg border border-slate-300 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-900/50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100`}>
      <div className="card-h">
        <h2 id="modal-title" className="text-sm font-semibold">{title}</h2>
        <button className="btn btn-sm" onClick={onClose} aria-label="Close dialog"><X className="h-3.5 w-3.5" /></button>
      </div>
      <div className="max-h-[75vh] overflow-auto p-4">{children}</div>
    </dialog>
  );
}

export function Field({ label, error, children, hint }) {
  return (
    <div>
      <label className="label">{label}{children.props?.id ? null : null}</label>
      {children}
      {hint && !error && <p className="muted mt-1 text-xs">{hint}</p>}
      {error && <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

export function Metric({ label, value, sub, tone, href, icon: Icon }) {
  const body = (
    <div className={`card flex h-full flex-col justify-between p-3 ${href ? "transition-shadow hover:shadow-md" : ""}`}>
      <div className="flex items-center justify-between">
        <span className="card-t">{label}</span>
        {Icon && <Icon className={`h-4 w-4 ${tone === "red" ? "text-red-500" : tone === "amber" ? "text-amber-500" : "muted"}`} aria-hidden />}
      </div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone === "red" ? "text-red-600 dark:text-red-400" : tone === "amber" ? "text-amber-600 dark:text-amber-400" : ""}`}>{value ?? "—"}</div>
      {sub && <div className="muted mt-0.5 text-xs">{sub}</div>}
    </div>
  );
  return href ? <a href={href} className="block focus-visible:rounded-lg">{body}</a> : body;
}

/* ---- verification display ------------------------------------------------ */
const KIND_ICON = { PASS: CheckCircle2, INFO: CheckCircle2, FAIL: XCircle, REVIEW: AlertTriangle, MISSING: CircleHelp };
const KIND_COLOR = { PASS: "text-emerald-600", INFO: "text-slate-400", FAIL: "text-red-600", REVIEW: "text-amber-600", MISSING: "text-violet-600" };

export function EvidenceChip({ e }) {
  const label = [e.table, e.id ? String(e.id).slice(0, 8) : null, e.field && `${e.field}${e.value != null ? `=${e.value}` : ""}`, e.count != null ? `n=${e.count}` : null].filter(Boolean).join(" · ");
  return <span className="mono rounded bg-slate-100 px-1.5 py-0.5 text-slate-600 dark:bg-slate-800 dark:text-slate-300" title={JSON.stringify(e)}>{label}</span>;
}

export function VerificationView({ v, compact }) {
  const reasons = (v.reasons ?? []).filter((r) => !compact || r.kind !== "INFO");
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={v.status} />
        <span className="muted text-xs">{v.category} · {v.actionType} · by {v.verifier}</span>
      </div>
      <ul className="space-y-1.5">
        {reasons.map((r, i) => {
          const Icon = KIND_ICON[r.kind] ?? CircleHelp;
          return (
            <li key={i} className="flex gap-2 text-sm">
              <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${KIND_COLOR[r.kind]}`} aria-label={r.kind} />
              <div className="min-w-0">
                <span className="mono font-semibold">{r.code}</span> <span>{r.message}</span>
                {r.evidence?.length > 0 && <div className="mt-1 flex flex-wrap gap-1">{r.evidence.map((e, j) => <EvidenceChip key={j} e={e} />)}</div>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function VerificationDialog({ dialog, onClose }) {
  return (
    <Modal title={dialog.title ?? "Verification result"} onClose={onClose} wide>
      <p className="muted mb-3 text-sm">The independent verification engine did not allow this action. No data was changed.</p>
      <VerificationView v={dialog.verification} />
    </Modal>
  );
}

export function Table({ head, children }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse">
        <thead><tr>{head.map((h) => <th key={h} scope="col" className="th">{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
