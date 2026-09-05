"use client";

import { useMemo, useState } from "react";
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
import { Textarea } from "@/components/ui/textarea";
import { MoreActionsMenu } from "./more-actions-menu";
import {
  ALL_CONTROL_PERMISSIONS,
  ApiRequestError,
  createRoleRequest,
  deleteRoleRequest,
  listRolesRequest,
  listNamespacesRequest,
  NAMESPACE_PERMISSIONS,
  ROLE_PERMISSION_LABELS,
  updateRoleRequest,
  type ControlPermission,
  type Namespace,
  type Role,
  type RoleNamespaceAccess,
} from "./api";
import { DataTable } from "./data-table";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";

const IMPLIED_READ: Partial<Record<ControlPermission, ControlPermission>> = {
  "definitions:write": "definitions:read",
  "descriptors:write": "descriptors:read",
  "ingestion_keys:write": "ingestion_keys:read",
  "suggestions:write": "suggestions:read",
};

const MANAGE_FOR_READ: Partial<Record<ControlPermission, ControlPermission>> = {
  "definitions:read": "definitions:write",
  "descriptors:read": "descriptors:write",
  "ingestion_keys:read": "ingestion_keys:write",
  "suggestions:read": "suggestions:write",
};
const DEPLOYMENT_PERMISSIONS = ALL_CONTROL_PERMISSIONS.filter((permission) => !NAMESPACE_PERMISSIONS[permission]);
const NAMESPACE_PERMISSION_LIST = ALL_CONTROL_PERMISSIONS.filter((permission) => NAMESPACE_PERMISSIONS[permission]);

type Draft = {
  name: string;
  description: string;
  permissions: ControlPermission[];
  namespaceScope: "all" | "selected";
  namespaceIds: string[];
};

function draftFrom(role?: Role): Draft {
  return {
    name: role?.name ?? "",
    description: role?.description ?? "",
    permissions: [...(role?.permissions ?? [])],
    namespaceScope: role?.namespaceAccess.kind ?? "all",
    namespaceIds: role?.namespaceAccess.kind === "selected" ? [...role.namespaceAccess.namespaceIds] : [],
  };
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiRequestError) return error.message;
  return error instanceof Error ? error.message : fallback;
}

function PermissionCheckbox({
  permission,
  checked,
  disabled,
  onChange,
}: {
  permission: ControlPermission;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/55">
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onChange(value === true)}
        aria-label={ROLE_PERMISSION_LABELS[permission]}
      />
      <span className="grid gap-0.5">
        <span>{ROLE_PERMISSION_LABELS[permission]}</span>
        <span className="text-muted-foreground font-mono text-[10px]">{permission}</span>
      </span>
    </label>
  );
}

function RoleDialog({
  role,
  namespaces,
  open,
  onOpenChange,
  onSaved,
}: {
  role: Role | null;
  namespaces: Namespace[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (role: Role) => Promise<void> | void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(role ?? undefined));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isEdit = role !== null;
  const hasScopedPermission = draft.permissions.some((permission) => Boolean(NAMESPACE_PERMISSIONS[permission]));

  function reset(nextRole: Role | null) {
    setDraft(draftFrom(nextRole ?? undefined));
    setError(null);
  }

  function changeOpen(next: boolean) {
    if (pending) return;
    if (!next) reset(null);
    onOpenChange(next);
  }

  function togglePermission(permission: ControlPermission, checked: boolean) {
    setDraft((current) => {
      const next = new Set(current.permissions);
      if (checked) {
        next.add(permission);
        const implied = IMPLIED_READ[permission];
        if (implied) next.add(implied);
      } else {
        next.delete(permission);
      }
      return { ...current, permissions: ALL_CONTROL_PERMISSIONS.filter((candidate) => next.has(candidate)) };
    });
  }

  async function save() {
    if (pending) return;
    const name = draft.name.trim();
    if (!name) {
      setError("Role name is required.");
      return;
    }
    if (!draft.permissions.length) {
      setError("Select at least one permission.");
      return;
    }
    const namespaceAccess: RoleNamespaceAccess = hasScopedPermission && draft.namespaceScope === "selected"
      ? { kind: "selected", namespaceIds: [...new Set(draft.namespaceIds)] }
      : { kind: "all" };
    if (namespaceAccess.kind === "selected" && !namespaceAccess.namespaceIds.length) {
      setError("Select at least one namespace for a selected scope.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      const input = { name, description: draft.description.trim() || undefined, permissions: draft.permissions, namespaceAccess };
      const saved = role ? await updateRoleRequest(role, input) : await createRoleRequest(input);
      await onSaved(saved);
      onOpenChange(false);
      reset(null);
    } catch (cause) {
      setError(messageOf(cause, isEdit ? "Could not update role." : "Could not create role."));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="max-h-[min(90dvh,48rem)] overflow-y-auto" aria-label={isEdit ? `Edit ${role?.name}` : "Create role"}>
        <DialogHeader>
          <DialogTitle>{isEdit ? `Edit ${role?.name}` : "Create role"}</DialogTitle>
          <DialogDescription>Permissions are stored on each role grant and never combined with another role’s namespace scope.</DialogDescription>
        </DialogHeader>
        {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <Field>
            <FieldLabel htmlFor="role-name">Role name</FieldLabel>
            <Input id="role-name" value={draft.name} maxLength={63} disabled={pending} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            <FieldDescription>1–63 characters.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="role-description">Description</FieldLabel>
            <Textarea id="role-description" value={draft.description} maxLength={255} disabled={pending} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
          </Field>
          <fieldset className="grid gap-2">
            <legend className="text-xs font-medium">Deployment-wide permissions</legend>
            <p className="text-muted-foreground text-[11px]">These permissions apply across the deployment and are not restricted by namespace.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {DEPLOYMENT_PERMISSIONS.map((permission) => (
                <PermissionCheckbox
                  key={permission}
                  permission={permission}
                  checked={draft.permissions.includes(permission)}
                  disabled={Boolean(MANAGE_FOR_READ[permission] && draft.permissions.includes(MANAGE_FOR_READ[permission]!))}
                  onChange={(checked) => togglePermission(permission, checked)}
                />
              ))}
            </div>
          </fieldset>
          <fieldset className="grid gap-2">
            <legend className="text-xs font-medium">Namespace-scoped permissions</legend>
            <p className="text-muted-foreground text-[11px]">View metrics, Manage metrics, and Query metrics must come from the same grant as their namespace scope.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {NAMESPACE_PERMISSION_LIST.map((permission) => (
                <PermissionCheckbox
                  key={permission}
                  permission={permission}
                  checked={draft.permissions.includes(permission)}
                  disabled={Boolean(MANAGE_FOR_READ[permission] && draft.permissions.includes(MANAGE_FOR_READ[permission]!))}
                  onChange={(checked) => togglePermission(permission, checked)}
                />
              ))}
            </div>
          </fieldset>
          <fieldset className="grid gap-2" disabled={pending}>
            <legend className="text-xs font-medium">Namespace scope</legend>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="radio"
                name="namespace-scope"
                checked={draft.namespaceScope === "all"}
                onChange={() => setDraft({ ...draft, namespaceScope: "all" })}
              />
              All current and future namespaces
            </label>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="radio"
                name="namespace-scope"
                checked={draft.namespaceScope === "selected"}
                onChange={() => setDraft({ ...draft, namespaceScope: "selected" })}
              />
              Selected namespaces
            </label>
            {draft.namespaceScope === "selected" ? (
              <div className="grid gap-1 rounded-md border p-2 sm:grid-cols-2">
                {namespaces.map((namespace) => (
                  <label key={namespace.id} className="flex items-center gap-2 px-1 py-1 text-xs">
                    <Checkbox
                      checked={draft.namespaceIds.includes(namespace.id)}
                      onCheckedChange={(value) => setDraft({ ...draft, namespaceIds: value === true ? [...new Set([...draft.namespaceIds, namespace.id])] : draft.namespaceIds.filter((id) => id !== namespace.id) })}
                    />
                    {namespace.name}
                  </label>
                ))}
                {!namespaces.length ? <span className="text-muted-foreground text-xs">No live namespaces.</span> : null}
              </div>
            ) : null}
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? "Saving…" : isEdit ? "Save role" : "Create role"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RolesView({ initialRoles, initialNamespaces }: { initialRoles: Role[]; initialNamespaces: Namespace[] }) {
  const queryClient = useQueryClient();
  const rolesQuery = useQuery({
    queryKey: ["control", "roles"],
    queryFn: ({ signal }) => listRolesRequest(signal),
    initialData: { roles: initialRoles },
  });
  const namespacesQuery = useQuery({
    queryKey: ["control", "namespaces"],
    queryFn: ({ signal }) => listNamespacesRequest(signal),
    initialData: { namespaces: initialNamespaces },
  });
  const roles = rolesQuery.data?.roles ?? initialRoles;
  const namespaces = namespacesQuery.data?.namespaces ?? initialNamespaces;
  const [dialogRole, setDialogRole] = useState<Role | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [deleteRole, setDeleteRole] = useState<Role | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function updateRoles(next: Role) {
    queryClient.setQueryData<{ roles: Role[] }>(["control", "roles"], (current) => {
      const currentRoles = current?.roles ?? roles;
      return { roles: currentRoles.some((role) => role.id === next.id) ? currentRoles.map((role) => role.id === next.id ? next : role) : [...currentRoles, next] };
    });
  }

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: ["control", "roles"], exact: true });
  }

  async function remove() {
    if (!deleteRole || pending) return;
    setPending(true);
    setError(null);
    try {
      await deleteRoleRequest(deleteRole);
      queryClient.setQueryData<{ roles: Role[] }>(["control", "roles"], { roles: roles.filter((role) => role.id !== deleteRole.id) });
      setNotice(`Deleted role ${deleteRole.name}.`);
      setDeleteRole(null);
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, "Could not delete role."));
    } finally {
      setPending(false);
    }
  }

  const columns = useMemo<ColumnDef<Role, unknown>[]>(() => [
    { accessorKey: "name", header: "Role", cell: ({ row }) => <><span>{row.original.name}</span>{row.original.system ? <Badge variant="info" className="ml-2">immutable</Badge> : null}</> },
    { accessorKey: "permissions", header: "Permissions", cell: ({ row }) => <span className="text-muted-foreground">{row.original.system ? "All current and future permissions" : `${row.original.permissions.length} granted`}</span> },
    { accessorKey: "namespaceAccess", header: "Namespace scope", cell: ({ row }) => row.original.namespaceAccess.kind === "all" ? "All current and future namespaces" : `${row.original.namespaceAccess.namespaceIds.length} selected` },
    { accessorKey: "userCount", header: "Users", meta: { numeric: true } },
    { accessorKey: "revision", header: "Revision", meta: { numeric: true } },
    {
      id: "actions",
      header: "Actions",
      meta: { actions: true, width: "160px" },
      cell: ({ row }) => {
        const role = row.original;
        return <div className="flex justify-end gap-1"><Button type="button" variant="outline" size="xs" disabled={role.system || pending} onClick={() => { setDialogRole(role); setDialogOpen(true); }}>Edit</Button><MoreActionsMenu disabled={role.system || pending} actions={[{ label: "Delete role…", destructive: true, onSelect: () => { setError(null); setDeleteRole(role); } }]} /></div>;
      },
    },
  ], [pending]);

  return (
    <View>
      <ViewHeader title="Roles" caption="Roles combine permissions with deployment-wide or namespace-scoped grants." actions={<Button size="sm" onClick={() => { setDialogRole(null); setDialogOpen(true); }}>New role</Button>} />
      <Toolbar><span className="text-muted-foreground">Showing</span><span className="font-mono tabular-nums">{roles.length}</span><span className="text-muted-foreground">{roles.length === 1 ? "role" : "roles"}</span></Toolbar>
      <Surface label="Roles">
        {notice ? <Alert variant="ok" role="status" className="m-2"><AlertDescription>{notice}</AlertDescription></Alert> : null}
        {rolesQuery.error ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{messageOf(rolesQuery.error, "Could not load roles.")}</AlertDescription></Alert> : null}
        {error ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <DataTable columns={columns} rows={roles} getRowId={(role) => role.id} label="Roles" empty={<Empty><EmptyHeader><EmptyTitle>No roles</EmptyTitle><EmptyDescription>Create a role to grant access to operators.</EmptyDescription></EmptyHeader></Empty>} />
      </Surface>
      <RoleDialog key={dialogRole?.id ?? "new"} role={dialogRole} namespaces={namespaces} open={dialogOpen} onOpenChange={(open) => { setDialogOpen(open); if (!open) setDialogRole(null); }} onSaved={async (saved) => { updateRoles(saved); setNotice(`${dialogRole ? "Updated" : "Created"} role ${saved.name}.`); await refresh(); }} />
      <Dialog open={deleteRole !== null} onOpenChange={(open) => { if (!pending && !open) setDeleteRole(null); }}>
        <DialogContent aria-label={deleteRole ? `Delete ${deleteRole.name}` : "Delete role"}>
          <DialogHeader><DialogTitle>Delete {deleteRole?.name}?</DialogTitle><DialogDescription>Only unassigned custom roles can be deleted.</DialogDescription></DialogHeader>
          {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
          <DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setDeleteRole(null)}>Cancel</Button><Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => void remove()}>{pending ? "Deleting…" : "Delete role"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
