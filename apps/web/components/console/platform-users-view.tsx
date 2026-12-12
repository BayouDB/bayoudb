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
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { MoreActionsMenu } from "./more-actions-menu";
import {
  api,
  resetUserPasswordRequest,
  revokeUserSessionsRequest,
  updateUserStatusRequest,
  type ManagedUser,
} from "./api";
import { DataTable } from "./data-table";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
export type PlatformUser = ManagedUser & {
  organizations: { id: string; name: string }[];
};
function messageOf(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
function statusLabel(status: ManagedUser["status"]) {
  return status === "password_change_required"
    ? "Password change required"
    : status === "disabled"
      ? "Disabled"
      : "Active";
}
function statusTone(status: ManagedUser["status"]): "danger" | "warn" | "ok" {
  return status === "disabled"
    ? "danger"
    : status === "password_change_required"
      ? "warn"
      : "ok";
}
function listPlatformUsers(signal?: AbortSignal) {
  return api<{ users: PlatformUser[] }>("/api/platform/users", { signal });
}
function ResetPasswordDialog({
  user,
  open,
  onOpenChange,
  onSaved,
}: {
  user: ManagedUser | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
}) {
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;
  const selectedUser = user;
  async function save() {
    if (pending) return;
    if (
      password.length < MIN_PASSWORD_LENGTH ||
      password.length > MAX_PASSWORD_LENGTH
    ) {
      setError(
        `Temporary password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`,
      );
      return;
    }
    setPending(true);
    setError(null);
    try {
      await resetUserPasswordRequest(selectedUser, password);
      await onSaved();
      setPassword("");
      onOpenChange(false);
    } catch (cause) {
      setError(messageOf(cause, "Could not reset password."));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending && !next) {
          setPassword("");
          setError(null);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent aria-label={`Reset password for ${user.name}`}>
        <DialogHeader>
          <DialogTitle>Reset password for {user.name}</DialogTitle>
          <DialogDescription>
            Across all organizations, the user will be signed out and required
            to change this temporary password.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <Alert variant="danger" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <Field>
          <FieldLabel htmlFor="reset-temporary-password">
            Temporary password
          </FieldLabel>
          <Input
            id="reset-temporary-password"
            type="password"
            autoComplete="new-password"
            minLength={MIN_PASSWORD_LENGTH}
            maxLength={MAX_PASSWORD_LENGTH}
            value={password}
            disabled={pending}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending}
            onClick={() => void save()}
          >
            {pending ? "Resetting…" : "Reset password"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PlatformUsersView({
  initialUsers,
}: {
  initialUsers: PlatformUser[];
}) {
  const queryClient = useQueryClient();
  const usersQuery = useQuery({
    queryKey: ["platform", "users"],
    queryFn: ({ signal }) => listPlatformUsers(signal),
    initialData: { users: initialUsers },
  });
  const users = usersQuery.data?.users ?? initialUsers;
  const [resetUser, setResetUser] = useState<ManagedUser | null>(null);
  const [confirm, setConfirm] = useState<{
    user: ManagedUser;
    kind: "status" | "revoke";
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  async function refresh() {
    const fresh = await queryClient.fetchQuery({
      queryKey: ["platform", "users"],
      queryFn: ({ signal }) => listPlatformUsers(signal),
    });
    queryClient.setQueryData(["platform", "users"], fresh);
  }

  async function updateAfter(action: () => Promise<unknown>, success: string) {
    setPending(true);
    setError(null);
    try {
      await action();
      await refresh();
      setNotice(success);
      setConfirm(null);
    } catch (cause) {
      setError(messageOf(cause, "Could not update user."));
    } finally {
      setPending(false);
    }
  }

  const columns = useMemo<ColumnDef<PlatformUser, unknown>[]>(
    () => [
      {
        accessorKey: "name",
        header: "User",
        cell: ({ row }) => (
          <span className="grid">
            <strong>{row.original.name}</strong>
            <span className="text-muted-foreground">{row.original.email}</span>
          </span>
        ),
      },
      {
        accessorKey: "identityProviders",
        header: "Identity provider",
        cell: ({ row }) => row.original.identityProviders.join(", ") || "—",
      },
      {
        accessorKey: "organizations",
        header: "Organizations",
        cell: ({ row }) =>
          row.original.organizations.map((org) => org.name).join(", ") ||
          "No memberships",
      },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => (
          <Badge variant={statusTone(row.original.status)}>
            {statusLabel(row.original.status)}
          </Badge>
        ),
      },
      {
        accessorKey: "sessionCount",
        header: "Sessions",
        meta: { numeric: true },
      },
      {
        id: "actions",
        header: "Actions",
        meta: { actions: true, width: "320px" },
        cell: ({ row }) => {
          const user = row.original;
          return (
            <div className="flex flex-wrap justify-end gap-1">
              {user.id !== "deployment-admin" && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setResetUser(user)}
                  >
                    Reset password
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setConfirm({ user, kind: "revoke" })}
                  >
                    Revoke sessions
                  </Button>
                  {user.status === "disabled" ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setConfirm({ user, kind: "status" })}
                    >
                      Reactivate
                    </Button>
                  ) : (
                    <MoreActionsMenu
                      actions={[
                        {
                          label: "Disable user…",
                          destructive: true,
                          onSelect: () => setConfirm({ user, kind: "status" }),
                        },
                      ]}
                    />
                  )}
                </>
              )}
            </div>
          );
        },
      },
    ],
    [],
  );

  return (
    <View>
      <ViewHeader
        title="Platform users"
        caption="All accounts across all organizations. Account actions affect every organization."
      />
      <Toolbar>
        <Input
          aria-label="Search platform users"
          placeholder="Search name, email, or organization"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="max-w-sm"
        />
        <span>{users.length} accounts across the platform</span>
      </Toolbar>
      <Surface pad label="Users">
        {notice ? (
          <Alert variant="ok" role="status" className="m-2">
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
        {usersQuery.error ? (
          <Alert variant="danger" role="alert" className="m-2">
            <AlertDescription>
              {messageOf(usersQuery.error, "Could not load users.")}
            </AlertDescription>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="danger" role="alert" className="m-2">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <DataTable
          columns={columns}
          rows={users.filter((user) =>
            `${user.name} ${user.email} ${user.organizations.map((org) => org.name).join(" ")}`
              .toLowerCase()
              .includes(search.toLowerCase()),
          )}
          getRowId={(user) => user.id}
          label="Users"
          empty={
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No users</EmptyTitle>
                <EmptyDescription>
                  Accounts appear when people sign up or accept an invitation.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          }
        />
      </Surface>
      <ResetPasswordDialog
        key={resetUser?.id ?? "reset-none"}
        user={resetUser}
        open={resetUser !== null}
        onOpenChange={(open) => {
          if (!open) setResetUser(null);
        }}
        onSaved={async () => {
          await refresh();
          setNotice(`Reset password for ${resetUser?.name ?? "user"}.`);
        }}
      />
      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!pending && !open) setConfirm(null);
        }}
      >
        <DialogContent
          aria-label={
            confirm?.kind === "status"
              ? `${confirm?.user.status === "disabled" ? "Reactivate" : "Disable"} ${confirm?.user.name}`
              : `Revoke sessions for ${confirm?.user.name}`
          }
        >
          <DialogHeader>
            <DialogTitle>
              {confirm?.kind === "status"
                ? `${confirm.user.status === "disabled" ? "Reactivate" : "Disable"} ${confirm.user.name}?`
                : `Revoke all sessions for ${confirm?.user.name}?`}
            </DialogTitle>
            <DialogDescription>
              {confirm?.kind === "status"
                ? "Disabling blocks this account in every organization. Reactivation does not restore stale sessions."
                : "All browser and OAuth sessions in every organization will be invalidated."}
            </DialogDescription>
          </DialogHeader>
          {error ? (
            <Alert variant="danger" role="alert">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => setConfirm(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={
                confirm?.kind === "status" && confirm.user.status !== "disabled"
                  ? "destructive"
                  : "default"
              }
              size="sm"
              disabled={pending}
              onClick={() => {
                if (!confirm) return;
                if (confirm.kind === "status") {
                  const disabled = confirm.user.status !== "disabled";
                  void updateAfter(
                    () => updateUserStatusRequest(confirm.user, disabled),
                    disabled
                      ? `Disabled ${confirm.user.name}.`
                      : `Reactivated ${confirm.user.name}.`,
                  );
                } else {
                  void updateAfter(
                    () => revokeUserSessionsRequest(confirm.user),
                    `Revoked sessions for ${confirm.user.name}.`,
                  );
                }
              }}
            >
              {pending
                ? "Working…"
                : confirm?.kind === "status"
                  ? confirm.user.status === "disabled"
                    ? "Reactivate"
                    : "Disable"
                  : "Revoke sessions"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
