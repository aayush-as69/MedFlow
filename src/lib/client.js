"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useState } from "react";

export class ApiError extends Error {
  constructor(status, error) {
    super(error?.message ?? "Request failed");
    this.status = status;
    this.code = error?.code;
    this.details = error?.details;
  }
}

export async function api(path, { method = "GET", body, idempotencyKey } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-medflow-csrf": "1", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // Outside React (no router here). A full reload on an expired session also drops every cached query.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    if (res.status === 401 && !path.startsWith("/auth/login") && typeof window !== "undefined") window.location.assign("/login");
    throw new ApiError(res.status, json?.error ?? { message: res.statusText });
  }
  return json;
}

export function useApi(path, opts = {}) {
  return useQuery({ queryKey: [path], queryFn: () => api(path), refetchInterval: opts.poll ?? false, enabled: opts.enabled ?? true, retry: false });
}

/* ---- toasts + verification dialog -------------------------------------- */
const UiCtx = createContext(null);
export const useUi = () => useContext(UiCtx);

export function UiProvider({ children, renderVerification }) {
  const [toasts, setToasts] = useState([]);
  const [dialog, setDialog] = useState(null);
  const toast = useCallback((message, tone = "ok") => {
    const id = Math.random().toString(36).slice(2);
    setToasts((t) => [...t, { id, message, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);
  return (
    <UiCtx.Provider value={{ toast, showVerification: setDialog }}>
      {children}
      <div aria-live="polite" role="status" className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-80 flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} className={`pointer-events-auto rounded-md border px-3 py-2 text-sm shadow-lg ${t.tone === "error" ? "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-100" : "border-teal-300 bg-teal-50 text-teal-900 dark:border-teal-800 dark:bg-teal-950 dark:text-teal-100"}`}>
            {t.message}
          </div>
        ))}
      </div>
      {dialog && renderVerification(dialog, () => setDialog(null))}
    </UiCtx.Provider>
  );
}

/** Mutation helper: invalidates queries, toasts, and surfaces verification failures with evidence. */
export function useAction({ invalidate = [], success } = {}) {
  const qc = useQueryClient();
  const ui = useUi();
  return useMutation({
    mutationFn: ({ path, method = "POST", body, idempotencyKey }) => api(path, { method, body, idempotencyKey }),
    onSuccess: (data) => {
      for (const k of invalidate) qc.invalidateQueries({ queryKey: [k] });
      qc.invalidateQueries({ queryKey: ["/dashboard"] });
      if (data?.status === "AWAITING_APPROVAL") {
        // A manual action that needs a second person's approval was queued instead of committed.
        qc.invalidateQueries({ queryKey: ["/approvals?status=PENDING"] });
        ui.toast(data.message ?? "Sent for approval");
      } else if (success) ui.toast(typeof success === "function" ? success(data) : success);
    },
    onError: (e) => {
      for (const k of invalidate) qc.invalidateQueries({ queryKey: [k] });
      const v = e.details?.verification;
      if (v) ui.showVerification({ verification: v, title: e.message });
      else ui.toast(e.message, "error");
    },
  });
}

export function useMe() {
  const q = useApi("/auth/me");
  const can = (p) => !!q.data?.user.permissions.includes(p);
  return { ...q, me: q.data, can };
}

export const fmtDate = (d) => (d ? new Date(d).toLocaleString(undefined, { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
export const fmtDur = (min) => (min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`);
export const short = (id) => (id ? String(id).slice(0, 8) : "—");
