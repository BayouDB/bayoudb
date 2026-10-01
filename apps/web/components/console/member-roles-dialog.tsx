"use client";
import { useState } from "react";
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
import { updateUserRolesRequest, type Role, type ManagedUser } from "./api";
function messageOf(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
export function RoleChecks({
  roles,
  selected,
  disabled,
  onChange,
}: {
  roles: Role[];
  selected: string[];
  disabled?: boolean;
  onChange: (roleIds: string[]) => void;
}) {
  return (
    <div className="grid gap-1 rounded-md border p-2">
      {roles.map((role) => (
        <label
          key={role.id}
          className="flex items-start gap-2 px-1 py-1 text-xs"
        >
          <Checkbox
            checked={selected.includes(role.id)}
            disabled={disabled}
            onCheckedChange={(value) =>
              onChange(
                value === true
                  ? [...new Set([...selected, role.id])]
                  : selected.filter((id) => id !== role.id),
              )
            }
          />
          <span className="grid gap-0.5">
            <span>
              {role.name}
              {role.system ? (
                <Badge variant="info" className="ml-1">
                  Administrator
                </Badge>
              ) : null}
            </span>
            <span className="text-muted-foreground">
              {role.description ||
                (role.system
                  ? "All current and future permissions"
                  : `${role.permissions.length} permissions`)}
            </span>
          </span>
        </label>
      ))}
      {!roles.length ? (
        <span className="text-muted-foreground text-xs">
          No roles are available.
        </span>
      ) : null}
    </div>
  );
}

export function RolesDialog({
  user,
  roles,
  open,
  onOpenChange,
  onSaved,
}: {
  user: ManagedUser | null;
  roles: Role[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void> | void;
}) {
  const [selected, setSelected] = useState<string[]>(
    user?.roles.map((role) => role.id) ?? [],
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!user) return null;
  const selectedUser = user;
  async function save() {
    if (pending) return;
    if (!selected.length) {
      setError("Select at least one role.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      await updateUserRolesRequest(selectedUser, selected);
      await onSaved();
      onOpenChange(false);
    } catch (cause) {
      setError(messageOf(cause, "Could not update roles."));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-label={`Replace roles for ${user.name}`}>
        <DialogHeader>
          <DialogTitle>Replace roles for {user.name}</DialogTitle>
          <DialogDescription>
            Role changes take effect on the next authorization check.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <Alert variant="danger" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <RoleChecks
          roles={roles}
          selected={selected}
          disabled={pending}
          onChange={setSelected}
        />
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
            {pending ? "Saving…" : "Save roles"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
