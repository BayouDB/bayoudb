"use client";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ColumnDef } from "@tanstack/react-table";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  api,
  listRolesRequest,
  listUsersRequest,
  type ManagedUser,
  type Role,
} from "./api";
import { DataTable } from "./data-table";
import { MoreActionsMenu } from "./more-actions-menu";
import { RoleChecks, RolesDialog } from "./member-roles-dialog";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";

export type MemberInvitation = {
  id: string;
  email: string;
  roles: string[];
  expiresAt: string;
  status: "pending" | "expired";
};
const invitationsPath = "/api/control/organizations/invitations";

export function MembersView({
  initialUsers,
  initialRoles,
  initialInvitations,
  selfId,
  organizationName,
}: {
  initialUsers: ManagedUser[];
  initialRoles: Role[];
  initialInvitations: MemberInvitation[];
  selfId: string;
  organizationName: string;
}) {
  const cache = useQueryClient();
  const usersQuery = useQuery({
    queryKey: ["control", "users"],
    queryFn: ({ signal }) => listUsersRequest(signal),
    initialData: { users: initialUsers },
  });
  const rolesQuery = useQuery({
    queryKey: ["control", "roles"],
    queryFn: ({ signal }) => listRolesRequest(signal),
    initialData: { roles: initialRoles },
  });
  const invitationsQuery = useQuery({
    queryKey: ["control", "invitations"],
    queryFn: ({ signal }) =>
      api<{ invitations: MemberInvitation[] }>(invitationsPath, { signal }),
    initialData: { invitations: initialInvitations },
  });
  const [search, setSearch] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [roleIds, setRoleIds] = useState<string[]>([]);
  const [inviteUrl, setInviteUrl] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [rolesUser, setRolesUser] = useState<ManagedUser | null>(null);
  const [removing, setRemoving] = useState<ManagedUser | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const roles = rolesQuery.data.roles;
  const users = usersQuery.data.users;
  async function refresh() {
    await Promise.all([
      cache.invalidateQueries({ queryKey: ["control", "users"] }),
      cache.invalidateQueries({ queryKey: ["control", "invitations"] }),
    ]);
  }
  async function revoke(id: string) {
    setBusy(true);
    setError(undefined);
    try {
      await api(invitationsPath, {
        method: "DELETE",
        body: JSON.stringify({ id }),
      });
      await refresh();
      setNotice("Invitation revoked.");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not revoke invitation",
      );
    } finally {
      setBusy(false);
    }
  }
  const columns = useMemo<ColumnDef<ManagedUser, unknown>[]>(
    () => [
      {
        accessorKey: "name",
        header: "Member",
        cell: ({ row }) => (
          <span className="grid">
            <strong>
              {row.original.name}
              {row.original.id === selfId ? " (you)" : ""}
            </strong>
            <span className="text-muted-foreground">{row.original.email}</span>
          </span>
        ),
      },
      {
        accessorKey: "roles",
        header: "Organization roles",
        cell: ({ row }) =>
          row.original.roles.map((role) => role.name).join(", ") || "No roles",
      },
      {
        accessorKey: "status",
        header: "Account status",
        cell: ({ row }) => (
          <Badge variant={row.original.status === "active" ? "ok" : "warn"}>
            {row.original.status === "active"
              ? "Active"
              : row.original.status === "disabled"
                ? "Disabled by platform admin"
                : "Password change required"}
          </Badge>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        meta: { actions: true },
        cell: ({ row }) =>
          row.original.id === "deployment-admin" ? (
            <span className="text-muted-foreground">
              Platform administrator
            </span>
          ) : (
            <div className="flex justify-end gap-1">
              <Button
                variant="outline"
                size="xs"
                onClick={() => setRolesUser(row.original)}
              >
                Edit roles
              </Button>
              {row.original.id !== selfId && (
                <MoreActionsMenu
                  actions={[
                    {
                      label: "Remove member…",
                      destructive: true,
                      onSelect: () => {
                        setError(undefined);
                        setRemoving(row.original);
                      },
                    },
                  ]}
                />
              )}
            </div>
          ),
      },
    ],
    [selfId],
  );
  const loadError =
    usersQuery.error ?? rolesQuery.error ?? invitationsQuery.error;
  return (
    <View>
      <ViewHeader
        title="Members"
        caption={`Invite people and manage access to ${organizationName}.`}
        actions={
          <Button
            size="sm"
            onClick={() => {
              setEmail("");
              setRoleIds([]);
              setInviteUrl(undefined);
              setCopied(false);
              setError(undefined);
              setInviteOpen(true);
            }}
          >
            Invite member
          </Button>
        }
      />
      <Toolbar>
        <Input
          aria-label="Search members"
          placeholder="Search name or email"
          className="max-w-sm"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <span>
          {users.length} {users.length === 1 ? "member" : "members"}
        </span>
      </Toolbar>
      <Surface pad label="Organization members">
        {notice && (
          <Alert variant="ok" role="status" className="m-3">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        {loadError && (
          <Alert variant="danger" role="alert" className="m-3">
            <AlertDescription>{loadError.message}</AlertDescription>
          </Alert>
        )}
        {error && !inviteOpen && !removing && (
          <Alert variant="danger" role="alert" className="m-3">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <DataTable
          columns={columns}
          rows={users.filter((user) =>
            `${user.name} ${user.email}`
              .toLowerCase()
              .includes(search.toLowerCase()),
          )}
          getRowId={(user) => user.id}
          label="Members"
          empty={
            <p className="p-4 text-sm text-muted-foreground">
              No matching members.
            </p>
          }
        />
        <section aria-label="Invitations" className="mt-5 rounded-lg border bg-card p-5">
          <h2 className="text-base font-semibold">Invitations</h2>
          <p className="mb-3 mt-1 text-xs text-muted-foreground">
            Share an invitation link to add someone new or with an existing
            BayouDB account.
          </p>
          {invitationsQuery.data.invitations.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No pending invitations.
            </p>
          ) : (
            <ul className="divide-y">
              {invitationsQuery.data.invitations.map((invite) => (
                <li
                  key={invite.id}
                  className="flex flex-wrap items-center gap-3 py-3 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <strong className="break-all">{invite.email}</strong>
                    <p className="text-muted-foreground">
                      {invite.roles.join(", ")} ·{" "}
                      {invite.status === "expired" ? "Expired" : "Expires"}{" "}
                      {new Date(invite.expiresAt).toLocaleDateString()}
                    </p>
                  </div>
                  <Badge
                    variant={invite.status === "expired" ? "warn" : "info"}
                  >
                    {invite.status === "expired" ? "Expired" : "Pending"}
                  </Badge>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void revoke(invite.id)}
                  >
                    Revoke invitation
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </Surface>
      <Dialog
        open={inviteOpen}
        onOpenChange={(open) => {
          if (!busy) {
            setInviteOpen(open);
            if (!open) setInviteUrl(undefined);
          }
        }}
      >
        <DialogContent aria-label="Invite member">
          <DialogHeader>
            <DialogTitle>
              {inviteUrl ? "Share invitation" : "Invite member"}
            </DialogTitle>
            <DialogDescription>
              {inviteUrl
                ? `Share this link with ${email}. It expires in 7 days and can be used once.`
                : `Choose the access this person will have in ${organizationName}.`}
            </DialogDescription>
          </DialogHeader>
          {error && (
            <Alert variant="danger" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {inviteUrl ? (
            <div className="grid gap-3">
              <Field>
                <FieldLabel htmlFor="invitation-link">
                  Invitation link
                </FieldLabel>
                <Input
                  id="invitation-link"
                  value={inviteUrl}
                  readOnly
                  onFocus={(event) => event.target.select()}
                />
              </Field>
              <p className="text-xs text-muted-foreground">
                No email has been sent. Copy this link now; it is shown only
                once.
              </p>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => {
                    setInviteOpen(false);
                    setInviteUrl(undefined);
                  }}
                >
                  Done
                </Button>
                <Button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(inviteUrl);
                      setCopied(true);
                    } catch {
                      setError("Select and copy the invitation link above.");
                    }
                  }}
                >
                  {copied ? "Copied" : "Copy invitation link"}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <form
              className="grid gap-3"
              onSubmit={async (event) => {
                event.preventDefault();
                if (busy) return;
                if (!roleIds.length) {
                  setError("Select at least one role.");
                  return;
                }
                setBusy(true);
                setError(undefined);
                try {
                  const result = await api<{ url: string }>(invitationsPath, {
                    method: "POST",
                    body: JSON.stringify({ email, roleIds }),
                  });
                  setInviteUrl(result.url);
                  await refresh();
                } catch (cause) {
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : "Could not create invitation",
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Field>
                <FieldLabel htmlFor="invite-email">Email</FieldLabel>
                <Input
                  id="invite-email"
                  type="email"
                  required
                  maxLength={320}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={busy}
                />
              </Field>
              <fieldset className="grid gap-2">
                <legend className="mb-2 text-xs font-medium">
                  Organization roles
                </legend>
                <RoleChecks
                  roles={roles}
                  selected={roleIds}
                  disabled={busy}
                  onChange={setRoleIds}
                />
              </fieldset>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setInviteOpen(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy ? "Creating…" : "Create invitation"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <RolesDialog
        key={rolesUser?.id ?? "none"}
        user={rolesUser}
        roles={roles}
        open={!!rolesUser}
        onOpenChange={(open) => {
          if (!open) setRolesUser(null);
        }}
        onSaved={async () => {
          await refresh();
          setNotice("Organization roles updated.");
        }}
      />
      <Dialog
        open={!!removing}
        onOpenChange={(open) => {
          if (!busy && !open) setRemoving(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removing?.name}?</DialogTitle>
            <DialogDescription>
              This removes access to {organizationName}. Their account and
              access to other organizations stay active.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <Alert variant="danger" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setRemoving(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                if (!removing || busy) return;
                setBusy(true);
                setError(undefined);
                try {
                  await api("/api/control/organizations/members", {
                    method: "DELETE",
                    body: JSON.stringify({ userId: removing.id }),
                  });
                  await refresh();
                  setRemoving(null);
                  setNotice("Member removed from this organization.");
                } catch (cause) {
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : "Could not remove member",
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Removing…" : "Remove member"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
