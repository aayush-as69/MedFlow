"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import { Stethoscope } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Field, Spinner } from "../../components/ui";
import { ThemeToggle } from "../../components/shell";
import { api, useApi } from "../../lib/client";

const schema = z.object({ email: z.string().min(1, "Email is required").email("Enter a valid email"), password: z.string().min(1, "Password is required") });

export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState("");
  const demo = useApi("/demo/status");
  const { register, handleSubmit, setValue, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(schema), defaultValues: { email: "", password: "" } });
  const onSubmit = async (values) => {
    setError("");
    try {
      await api("/auth/login", { method: "POST", body: values });
      router.push("/");
    } catch (e) {
      setError(e.message);
    }
  };
  return (
    <div className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <div className="hidden flex-col justify-between bg-slate-900 p-10 text-slate-200 lg:flex">
        <div className="flex items-center gap-2"><Stethoscope className="h-6 w-6 text-teal-400" /><span className="text-lg font-semibold text-white">MedFlow</span></div>
        <div className="max-w-md space-y-4">
          <h1 className="text-3xl font-semibold leading-tight text-white">Verified hospital operations, coordinated.</h1>
          <p className="text-slate-400">Specialist agents propose. An independent verification engine checks every proposal against the database. Qualified staff approve. Nothing is committed on an AI&apos;s word alone.</p>
          <p className="text-xs text-slate-500">MedFlow coordinates operations only. It never diagnoses, prescribes, or authorizes clinical discharge. Synthetic demonstration data; no regulatory compliance is claimed.</p>
        </div>
        <div className="text-xs text-slate-500">Beds · Staffing · Equipment · Transfers · Discharge logistics</div>
      </div>
      <div className="flex items-center justify-center p-6">
        <div className="w-full max-w-sm space-y-5">
          <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">Sign in</h2><ThemeToggle /></div>
          <form method="post" action="/login" onSubmit={handleSubmit(onSubmit)} className="space-y-3" noValidate>
            <Field label="Email" error={errors.email?.message}><input id="email" className="input" type="email" autoComplete="username" aria-invalid={!!errors.email} {...register("email")} /></Field>
            <Field label="Password" error={errors.password?.message}><input id="password" className="input" type="password" autoComplete="current-password" aria-invalid={!!errors.password} {...register("password")} /></Field>
            {error && <p role="alert" className="rounded-md border border-red-300 bg-red-50 p-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{error}</p>}
            <button className="btn btn-primary w-full" disabled={isSubmitting}>{isSubmitting ? "Signing in…" : "Sign in"}</button>
          </form>
          {demo.isLoading && <Spinner label="Loading demo accounts" />}
          {demo.data?.demoMode && (
            <div className="card p-3 text-sm">
              <div className="card-t mb-2">Demo mode · synthetic data</div>
              <p className="muted mb-2 text-xs">Shared demo password: <code className="mono">{demo.data.password}</code>. Pick a role to fill the form.</p>
              <ul className="grid gap-1">
                {demo.data.users.map((u) => (
                  <li key={u.email}>
                    <button type="button" className="btn btn-sm w-full justify-between" onClick={() => { setValue("email", u.email); setValue("password", demo.data.password); }}>
                      <span>{u.roleName}</span><span className="mono muted">{u.email.split("@")[0]}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
