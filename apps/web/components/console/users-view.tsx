"use client";

import { type ReactNode, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ColumnDef } from "@tanstack/react-table";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { MoreActionsMenu } from "./more-actions-menu";

import {
  ApiRequestError,
  createUserRequest,
  listRolesRequest,
  listUsersRequest,
  resetUserPasswordRequest,
  revokeUserSessionsRequest,
  updateUserRolesRequest,
  updateUserStatusRequest,
  type ManagedUser,
  type Role,
} from "./api";
import { DataTable } from "./data-table";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

type CreateDraft = {
  name: string;
  email: string;
  temporaryPassword: string;
  requirePasswordChange: boolean;
  roleIds: string[];
};

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiRequestError) return error.message;
  return error instanceof Error ? error.message : fallback;
}

function statusLabel(status: ManagedUser["status"]): string {
  return status === "password_change_required" ? "Password change required" : status === "disabled" ? "Disabled" : "Active";
}

function statusTone(status: ManagedUser["status"]): "danger" | "warn" | "ok" {
  return status === "disabled" ? "danger" : status === "password_change_required" ? "warn" : "ok";
}

function RoleChecks({ roles, selected, disabled, onChange }: { roles: Role[]; selected: string[]; disabled?: boolean; onChange: (roleIds: string[]) => void }) {
  return (
    <div className="grid gap-1 rounded-md border p-2">
      {roles.map((role) => (
        <label key={role.id} className="flex items-start gap-2 px-1 py-1 text-xs">
          <Checkbox
            checked={selected.includes(role.id)}
            disabled={disabled}
            onCheckedChange={(value) => onChange(value === true ? [...new Set([...selected, role.id])] : selected.filter((id) => id !== role.id))}
          />
          <span className="grid gap-0.5"><span>{role.name}{role.system ? <Badge variant="info" className="ml-1">Administrator</Badge> : null}</span><span className="text-muted-foreground">{role.description || (role.system ? "All current and future permissions" : `${role.permissions.length} permissions`)}</span></span>
        </label>
      ))}
      {!roles.length ? <span className="text-muted-foreground text-xs">No roles are available.</span> : null}
    </div>
  );
}

function CreateUserDialog({ roles, open, onOpenChange, onCreated }: { roles: Role[]; open: boolean; onOpenChange: (open: boolean) => void; onCreated: (user: ManagedUser) => Promise<void> | void }) {
  const [draft, setDraft] = useState<CreateDraft>({ name: "", email: "", temporaryPassword: "", requirePasswordChange: true, roleIds: [] });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setDraft({ name: "", email: "", temporaryPassword: "", requirePasswordChange: true, roleIds: [] });
    setError(null);
  }

  async function submit() {
    if (pending) return;
    if (!draft.name.trim() || !draft.email.trim() || !draft.temporaryPassword || !draft.roleIds.length) {
      setError("Name, email, temporary password, and at least one role are required.");
      return;
    }
    if (draft.temporaryPassword.length < MIN_PASSWORD_LENGTH || draft.temporaryPassword.length > MAX_PASSWORD_LENGTH) {
      setError(`Temporary password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const user = await createUserRequest({ ...draft, name: draft.name.trim(), email: draft.email.trim() });
      await onCreated(user);
      reset();
      onOpenChange(false);
    } catch (cause) {
      setError(messageOf(cause, "Could not create user."));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending && !next) reset(); onOpenChange(next); }}>
      <DialogContent className="max-h-[min(90dvh,48rem)] overflow-y-auto" aria-label="Create user">
        <DialogHeader><DialogTitle>Create user</DialogTitle><DialogDescription>Provision a local credential. The user must change the temporary password when required.</DialogDescription></DialogHeader>
        {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <Field><FieldLabel htmlFor="user-name">Name</FieldLabel><Input id="user-name" value={draft.name} maxLength={100} disabled={pending} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></Field>
          <Field><FieldLabel htmlFor="user-email">Email</FieldLabel><Input id="user-email" type="email" autoComplete="email" value={draft.email} maxLength={320} disabled={pending} onChange={(event) => setDraft({ ...draft, email: event.target.value })} /></Field>
          <Field><FieldLabel htmlFor="user-temporary-password">Temporary password</FieldLabel><Input id="user-temporary-password" type="password" autoComplete="new-password" value={draft.temporaryPassword} minLength={MIN_PASSWORD_LENGTH} maxLength={MAX_PASSWORD_LENGTH} disabled={pending} onChange={(event) => setDraft({ ...draft, temporaryPassword: event.target.value })} /><FieldDescription>{MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters.</FieldDescription></Field>
          <label className="flex items-start gap-2 text-xs"><Checkbox checked={draft.requirePasswordChange} disabled={pending} onCheckedChange={(value) => setDraft({ ...draft, requirePasswordChange: value === true })} /><span>Require password change at first login</span></label>
          <fieldset className="grid gap-2" disabled={pending}><legend className="text-xs font-medium">Roles</legend><RoleChecks roles={roles} selected={draft.roleIds} onChange={(roleIds) => setDraft({ ...draft, roleIds })} /></fieldset>
          <DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button><Button type="submit" size="sm" disabled={pending}>{pending ? "Creating…" : "Create user"}</Button></DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RolesDialog({ user, roles, open, onOpenChange, onSaved }: { user: ManagedUser | null; roles: Role[]; open: boolean; onOpenChange: (open: boolean) => void; onSaved: () => Promise<void> | void }) {
  const [selected, setSelected] = useState<string[]>(user?.roles.map((role) => role.id) ?? []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;
  const selectedUser = user;
  async function save() {
    if (pending) return;
    if (!selected.length) { setError("Select at least one role."); return; }
    setPending(true); setError(null);
    try { await updateUserRolesRequest(selectedUser, selected); await onSaved(); onOpenChange(false); }
    catch (cause) { setError(messageOf(cause, "Could not update roles.")); }
    finally { setPending(false); }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent aria-label={`Replace roles for ${user.name}`}><DialogHeader><DialogTitle>Replace roles for {user.name}</DialogTitle><DialogDescription>Role changes take effect on the next authorization check.</DialogDescription></DialogHeader>{error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}<RoleChecks roles={roles} selected={selected} disabled={pending} onChange={setSelected} /><DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button><Button type="button" size="sm" disabled={pending} onClick={() => void save()}>{pending ? "Saving…" : "Save roles"}</Button></DialogFooter></DialogContent></Dialog>;
}

function ResetPasswordDialog({ user, open, onOpenChange, onSaved }: { user: ManagedUser | null; open: boolean; onOpenChange: (open: boolean) => void; onSaved: () => Promise<void> | void }) {
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;
  const selectedUser = user;
  async function save() {
    if (pending) return;
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) { setError(`Temporary password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`); return; }
    setPending(true); setError(null);
    try { await resetUserPasswordRequest(selectedUser, password); await onSaved(); setPassword(""); onOpenChange(false); }
    catch (cause) { setError(messageOf(cause, "Could not reset password.")); }
    finally { setPending(false); }
  }
  return <Dialog open={open} onOpenChange={(next) => { if (!pending && !next) { setPassword(""); setError(null); } onOpenChange(next); }}><DialogContent aria-label={`Reset password for ${user.name}`}><DialogHeader><DialogTitle>Reset password for {user.name}</DialogTitle><DialogDescription>The user will be signed out and required to change this temporary password.</DialogDescription></DialogHeader>{error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}<Field><FieldLabel htmlFor="reset-temporary-password">Temporary password</FieldLabel><Input id="reset-temporary-password" type="password" autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} maxLength={MAX_PASSWORD_LENGTH} value={password} disabled={pending} onChange={(event) => setPassword(event.target.value)} /></Field><DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button><Button type="button" size="sm" disabled={pending} onClick={() => void save()}>{pending ? "Resetting…" : "Reset password"}</Button></DialogFooter></DialogContent></Dialog>;
}

export function UsersView({ initialUsers, initialRoles, canManageIdentities = false, children }: { initialUsers: ManagedUser[]; initialRoles: Role[]; canManageIdentities?: boolean; children?: ReactNode }) {
  const queryClient = useQueryClient();
  const usersQuery = useQuery({ queryKey: ["control", "users"], queryFn: ({ signal }) => listUsersRequest(signal), initialData: { users: initialUsers } });
  const rolesQuery = useQuery({ queryKey: ["control", "roles"], queryFn: ({ signal }) => listRolesRequest(signal), initialData: { roles: initialRoles } });
  const users = usersQuery.data?.users ?? initialUsers;
  const roles = rolesQuery.data?.roles ?? initialRoles;
  const [createOpen, setCreateOpen] = useState(false);
  const [rolesUser, setRolesUser] = useState<ManagedUser | null>(null);
  const [resetUser, setResetUser] = useState<ManagedUser | null>(null);
  const [confirm, setConfirm] = useState<{ user: ManagedUser; kind: "status" | "revoke" } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function refresh() {
    const fresh = await queryClient.fetchQuery({ queryKey: ["control", "users"], queryFn: ({ signal }) => listUsersRequest(signal) });
    queryClient.setQueryData(["control", "users"], fresh);
  }

  async function updateAfter(action: () => Promise<unknown>, success: string) {
    setPending(true); setError(null);
    try { await action(); await refresh(); setNotice(success); setConfirm(null); }
    catch (cause) { setError(messageOf(cause, "Could not update user.")); }
    finally { setPending(false); }
  }

  const columns = useMemo<ColumnDef<ManagedUser, unknown>[]>(() => [
    { accessorKey: "name", header: "User", cell: ({ row }) => <span className="grid"><strong>{row.original.name}</strong><span className="text-muted-foreground">{row.original.email}</span></span> },
    { accessorKey: "identityProviders", header: "Identity provider", cell: ({ row }) => row.original.identityProviders.join(", ") || "—" },
    { accessorKey: "roles", header: "Roles", cell: ({ row }) => row.original.roles.map((role) => role.name).join(", ") || "—" },
    { accessorKey: "status", header: "Status", cell: ({ row }) => <Badge variant={statusTone(row.original.status)}>{statusLabel(row.original.status)}</Badge> },
    { accessorKey: "sessionCount", header: "Sessions", meta: { numeric: true } },
    { accessorKey: "revision", header: "Revision", meta: { numeric: true } },
    { id: "actions", header: "Actions", meta: { actions: true, width: "320px" }, cell: ({ row }) => { const user = row.original; return <div className="flex flex-wrap justify-end gap-1"><Button type="button" variant="outline" size="xs" onClick={() => setRolesUser(user)}>Roles</Button>{canManageIdentities && <><Button type="button" variant="outline" size="xs" onClick={() => setResetUser(user)}>Reset password</Button><Button type="button" variant="outline" size="xs" onClick={() => setConfirm({ user, kind: "revoke" })}>Revoke sessions</Button>{user.status === "disabled" ? <Button type="button" variant="outline" size="xs" onClick={() => setConfirm({ user, kind: "status" })}>Reactivate</Button> : <MoreActionsMenu actions={[{ label: "Disable user…", destructive: true, onSelect: () => setConfirm({ user, kind: "status" }) }]} />}</>}</div>; } },
  ], [canManageIdentities]);

  return (
    <View>
      <ViewHeader title="Users" caption="Manage organization members and role assignments." actions={canManageIdentities && <Button size="sm" onClick={() => { setError(null); setCreateOpen(true); }}>New user</Button>} />
      <Toolbar><span className="text-muted-foreground">Showing</span><span className="font-mono tabular-nums">{users.length}</span><span className="text-muted-foreground">{users.length === 1 ? "user" : "users"}</span></Toolbar>
      <Surface label="Users">
        {notice ? <Alert variant="ok" role="status" className="m-2"><AlertDescription>{notice}</AlertDescription></Alert> : null}
        {usersQuery.error ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{messageOf(usersQuery.error, "Could not load users.")}</AlertDescription></Alert> : null}
        {error ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <DataTable columns={columns} rows={users} getRowId={(user) => user.id} label="Users" empty={<Empty><EmptyHeader><EmptyTitle>No users</EmptyTitle><EmptyDescription>Provision a local user to grant console access.</EmptyDescription></EmptyHeader></Empty>} />
        {children}
      </Surface>
      <CreateUserDialog roles={roles} open={createOpen} onOpenChange={setCreateOpen} onCreated={async (user) => { await refresh(); setNotice(`Created user ${user.name}.`); }} />
      <RolesDialog key={rolesUser?.id ?? "roles-none"} user={rolesUser} roles={roles} open={rolesUser !== null} onOpenChange={(open) => { if (!open) setRolesUser(null); }} onSaved={async () => { await refresh(); setNotice(`Updated roles for ${rolesUser?.name ?? "user"}.`); }} />
      <ResetPasswordDialog key={resetUser?.id ?? "reset-none"} user={resetUser} open={resetUser !== null} onOpenChange={(open) => { if (!open) setResetUser(null); }} onSaved={async () => { await refresh(); setNotice(`Reset password for ${resetUser?.name ?? "user"}.`); }} />
      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!pending && !open) setConfirm(null); }}>
        <DialogContent aria-label={confirm?.kind === "status" ? `${confirm?.user.status === "disabled" ? "Reactivate" : "Disable"} ${confirm?.user.name}` : `Revoke sessions for ${confirm?.user.name}`}>
          <DialogHeader><DialogTitle>{confirm?.kind === "status" ? `${confirm.user.status === "disabled" ? "Reactivate" : "Disable"} ${confirm.user.name}?` : `Revoke all sessions for ${confirm?.user.name}?`}</DialogTitle><DialogDescription>{confirm?.kind === "status" ? "Disabling signs the user out and blocks future sign-ins. Reactivation does not restore stale sessions." : "All browser and OAuth sessions will be invalidated."}</DialogDescription></DialogHeader>
          {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
          <DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setConfirm(null)}>Cancel</Button><Button type="button" variant={confirm?.kind === "status" && confirm.user.status !== "disabled" ? "destructive" : "default"} size="sm" disabled={pending} onClick={() => { if (!confirm) return; if (confirm.kind === "status") { const disabled = confirm.user.status !== "disabled"; void updateAfter(() => updateUserStatusRequest(confirm.user, disabled), disabled ? `Disabled ${confirm.user.name}.` : `Reactivated ${confirm.user.name}.`); } else { void updateAfter(() => revokeUserSessionsRequest(confirm.user), `Revoked sessions for ${confirm.user.name}.`); } }}>{pending ? "Working…" : confirm?.kind === "status" ? confirm.user.status === "disabled" ? "Reactivate" : "Disable" : "Revoke sessions"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
