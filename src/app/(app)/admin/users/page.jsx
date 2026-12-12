"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Badge, Card, Data, Field, Modal, PageHeader, StatusBadge, Table } from "../../../../components/ui";
import { fmtDate, useAction, useApi, useMe } from "../../../../lib/client";

const schema = z.object({ email: z.string().min(1, "Required").email("Invalid email"), displayName: z.string().min(2, "At least 2 characters").max(80), role: z.string().min(1, "Choose a role"), password: z.string().min(10, "At least 10 characters") });

function NewUser({ roles, onClose }) {
  const act = useAction({ invalidate: ["/admin/users"], success: "User created" });
  const { register, handleSubmit, formState: { errors } } = useForm({ resolver: zodResolver(schema) });
  return (
    <Modal title="Create user" onClose={onClose}>
      <form className="space-y-3" noValidate onSubmit={handleSubmit((v) => act.mutate({ path: "/admin/users", body: v }, { onSuccess: onClose }))}>
        <Field label="Email" error={errors.email?.message}><input className="input" type="email" autoComplete="off" {...register("email")} /></Field>
        <Field label="Display name" error={errors.displayName?.message}><input className="input" {...register("displayName")} /></Field>
        <Field label="Role" error={errors.role?.message}><select className="input" {...register("role")}><option value="">Select…</option>{roles.map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}</select></Field>
        <Field label="Initial password" error={errors.password?.message} hint="Minimum 10 characters. Stored as a salted scrypt hash."><input className="input" type="password" autoComplete="new-password" {...register("password")} /></Field>
        <button className="btn btn-primary" disabled={act.isPending}>Create user</button>
      </form>
    </Modal>
  );
}

export default function UsersPage() {
  const q = useApi("/admin/users");
  const roles = useApi("/admin/roles");
  const { me } = useMe();
  const act = useAction({ invalidate: ["/admin/users"], success: "User updated (sessions revoked where needed)" });
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader title="Users & Roles" subtitle="Server-side least-privilege roles. Role and status changes revoke active sessions and are audited.">
        <button className="btn btn-primary" onClick={() => setCreating(true)}>New user</button>
      </PageHeader>
      <div className="space-y-4">
        <Card pad={false}>
          <Data q={q}>
            {({ users }) => (
              <Table head={["User", "Role", "Status", "Last sign-in", "Actions"]}>
                {users.map((u) => (
                  <tr key={u.id} className="tr">
                    <td className="td"><div className="font-medium">{u.displayName}</div><div className="muted mono">{u.email}</div></td>
                    <td className="td"><select aria-label={`Role for ${u.email}`} className="input w-auto" value={u.role} disabled={u.id === me?.user.id || act.isPending} onChange={(e) => act.mutate({ path: `/admin/users/${u.id}`, method: "PATCH", body: { role: e.target.value } })}>{(roles.data?.roles ?? [{ key: u.role, name: u.roleName }]).map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}</select></td>
                    <td className="td"><StatusBadge status={u.isActive ? "ACTIVE" : "REVOKED"} />{u.lockedUntil && new Date(u.lockedUntil) > new Date() && <Badge tone="red">locked</Badge>}</td>
                    <td className="td">{fmtDate(u.lastLoginAt)}</td>
                    <td className="td"><button className="btn btn-sm" disabled={u.id === me?.user.id || act.isPending} onClick={() => act.mutate({ path: `/admin/users/${u.id}`, method: "PATCH", body: { isActive: !u.isActive } })}>{u.isActive ? "Deactivate" : "Reactivate"}</button></td>
                  </tr>
                ))}
              </Table>
            )}
          </Data>
        </Card>
        <Card title="Role permission matrix">
          <Data q={roles}>
            {({ roles: rs }) => (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {rs.map((r) => (
                  <div key={r.key} className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
                    <div className="text-sm font-semibold">{r.name}</div><div className="muted mb-2 text-xs">{r.description}</div>
                    <div className="flex flex-wrap gap-1">{r.permissions.filter(Boolean).sort().map((p) => <span key={p} className="mono rounded bg-slate-100 px-1 dark:bg-slate-800">{p}</span>)}</div>
                  </div>
                ))}
              </div>
            )}
          </Data>
        </Card>
      </div>
      {creating && roles.data && <NewUser roles={roles.data.roles} onClose={() => setCreating(false)} />}
    </>
  );
}
