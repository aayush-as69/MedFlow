"use client";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity, BarChart3, Bed, Bell, CalendarClock, FlaskConical, LayoutDashboard, LogOut, Menu, Moon, Settings, ShieldCheck, Stethoscope, Sun, Truck, Users, Wrench, ArrowRightLeft,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import { api, useApi, useMe } from "../lib/client";
import { Badge, ErrorBox, Spinner } from "./ui";

const NAV = [
  { href: "/", label: "Command Center", icon: LayoutDashboard, perm: "dashboard:read" },
  { href: "/beds", label: "Bed Management", icon: Bed, perm: "beds:read" },
  { href: "/staff", label: "Staff Scheduling", icon: CalendarClock, perm: "staff:read" },
  { href: "/equipment", label: "Equipment", icon: Wrench, perm: "equipment:read" },
  { href: "/transfers", label: "Transfers", icon: ArrowRightLeft, perm: "transfers:read" },
  { href: "/discharge", label: "Discharge Logistics", icon: Truck, perm: "discharge:read" },
  { href: "/agents", label: "Agent Execution", icon: Activity, perm: "agents:read" },
  { href: "/verification", label: "Verification & Audit", icon: ShieldCheck, perm: "verification:read" },
  { href: "/alerts", label: "Alerts & Escalations", icon: Bell, perm: "alerts:read" },
  { href: "/analytics", label: "Analytics", icon: BarChart3, perm: "analytics:read" },
  { href: "/admin/users", label: "Users & Roles", icon: Users, perm: "users:manage" },
  { href: "/admin/settings", label: "Configuration", icon: Settings, perm: "settings:manage" },
  { href: "/demo", label: "Demo Lab", icon: FlaskConical, perm: "demo:manage" },
];

// The theme lives on <html class="dark">; read it as an external store so the server render and the first
// client render agree (light), and the button follows the class without an effect that sets state.
const subscribeTheme = (cb) => {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => mo.disconnect();
};
const readTheme = () => document.documentElement.classList.contains("dark");

export function ThemeToggle() {
  const dark = useSyncExternalStore(subscribeTheme, readTheme, () => false);
  return (
    <button className="btn btn-sm" aria-label={dark ? "Switch to light theme" : "Switch to dark theme"} onClick={() => {
      const next = !dark;
      document.documentElement.classList.toggle("dark", next);
      localStorage.setItem("medflow-theme", next ? "dark" : "light");
    }}>
      {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
    </button>
  );
}

export function AppShell({ children }) {
  const { me, isLoading, isError, error, can } = useMe();
  const pathname = usePathname();
  const router = useRouter();
  const qc = useQueryClient();
  // The mobile menu remembers which page it was opened on, so it closes by itself after navigating.
  const [openOn, setOpenOn] = useState(null);
  const open = openOn === pathname;
  const setOpen = (v) => setOpenOn(v ? pathname : null);
  const alerts = useApi("/dashboard", { poll: 30000, enabled: !!me && can("dashboard:read") });

  if (isLoading) return <div className="min-h-screen"><Spinner label="Checking session" /></div>;
  if (isError) return <ErrorBox error={error} />;
  const nav = NAV.filter((n) => can(n.perm));
  const crit = alerts.data?.metrics.alerts.critical ?? 0;
  const pend = alerts.data?.metrics.workflows.pendingApprovals ?? 0;
  const current = NAV.find((n) => (n.href === "/" ? pathname === "/" : pathname.startsWith(n.href)));
  const allowed = !current || can(current.perm);

  return (
    <div className="flex min-h-screen">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-white focus:p-2 dark:focus:bg-slate-900">Skip to content</a>
      <aside className={`${open ? "flex" : "hidden"} fixed inset-y-0 left-0 z-40 w-60 flex-col border-r border-slate-800 bg-slate-900 text-slate-200 md:static md:flex`}>
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
          <Stethoscope className="h-5 w-5 text-teal-400" aria-hidden />
          <div>
            <div className="text-sm font-semibold tracking-tight text-white">MedFlow</div>
            <div className="text-[10px] uppercase tracking-widest text-slate-400">Operations Command</div>
          </div>
        </div>
        <nav aria-label="Primary" className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {nav.map((n) => {
            const active = n === current;
            const Icon = n.icon;
            return (
              <Link key={n.href} href={n.href} aria-current={active ? "page" : undefined} className={`flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm ${active ? "bg-teal-700/30 font-medium text-white ring-1 ring-teal-500/40" : "text-slate-300 hover:bg-slate-800"}`}>
                <Icon className="h-4 w-4 shrink-0" aria-hidden />
                <span className="flex-1">{n.label}</span>
                {n.href === "/alerts" && crit > 0 && <span className="rounded bg-red-600 px-1.5 text-[10px] font-semibold text-white" aria-label={`${crit} critical`}>{crit}</span>}
                {n.href === "/agents" && pend > 0 && <span className="rounded bg-amber-500 px-1.5 text-[10px] font-semibold text-slate-900" aria-label={`${pend} approvals pending`}>{pend}</span>}
              </Link>
            );
          })}
        </nav>
        <div className="border-t border-slate-800 p-3 text-xs text-slate-400">
          Decision support for <strong className="text-slate-200">operations only</strong>. Clinical decisions stay with licensed clinicians.
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-slate-200 bg-white/90 px-4 py-2 backdrop-blur dark:border-slate-800 dark:bg-slate-900/90">
          <button className="btn btn-sm md:hidden" aria-label="Toggle navigation" aria-expanded={open} onClick={() => setOpen(!open)}><Menu className="h-4 w-4" /></button>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{me.hospital.name}</div>
          </div>
          {me.hospital.isDemo && <Badge tone="amber">DEMO · SYNTHETIC DATA</Badge>}
          <ThemeToggle />
          <div className="hidden text-right text-xs sm:block">
            <div className="font-medium">{me.user.displayName}</div>
            <div className="muted">{me.user.roleName}</div>
          </div>
          <button className="btn btn-sm" aria-label="Sign out" onClick={async () => { await api("/auth/logout", { method: "POST" }); qc.clear(); router.push("/login"); }}>
            <LogOut className="h-3.5 w-3.5" /> <span className="hidden sm:inline">Sign out</span>
          </button>
        </header>
        <main id="main" className="mx-auto w-full max-w-[1500px] flex-1 p-4 md:p-6">
          {allowed ? children : <ErrorBox error={{ status: 403, message: `Your role (${me.user.roleName}) cannot view ${current.label}.` }} />}
        </main>
      </div>
    </div>
  );
}
