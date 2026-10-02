"use client";
import { useState } from "react";
import { Building2 } from "lucide-react";
import { api } from "./api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function OrganizationSwitcher({
  organizations,
  activeId,
}: {
  organizations: { id: string; name: string }[];
  activeId: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  async function switchTo(organizationId: string) {
    setPending(true);
    setError(undefined);
    try {
      await api("/api/control/organizations/switch", {
        method: "POST",
        body: JSON.stringify({ organizationId }),
      });
      // Discard all tenant caches and editor state with a fresh document.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not switch organization",
      );
      setPending(false);
    }
  }
  function picker() {
    return (
      <div className="grid min-w-0 gap-2">
        <Field>
          <FieldLabel
            htmlFor={switcherOpen ? "organization-mobile" : "organization"}
          >
            Organization
          </FieldLabel>
          <Select
            items={organizations.map((org) => ({
              value: org.id,
              label: org.name,
            }))}
            value={activeId}
            disabled={pending}
            onValueChange={(value) => {
              if (value && value !== activeId) void switchTo(value);
            }}
          >
            <SelectTrigger
              id={switcherOpen ? "organization-mobile" : "organization"}
              className="w-full min-w-0"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {organizations.map((org) => (
                <SelectItem key={org.id} value={org.id}>
                  {org.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
    );
  }
  if (organizations.length === 1) {
    const organization = organizations[0]!;
    return (
      <div
        role="group"
        aria-label="Organization"
        title={organization.name}
        className="min-w-0 px-2 py-1"
      >
        <span className="text-xs text-muted-foreground max-[900px]:hidden">
          Organization
        </span>
        <p className="truncate text-sm font-medium max-[900px]:sr-only">
          {organization.name}
        </p>
        <Building2 aria-hidden="true" className="size-4 min-[901px]:hidden" />
      </div>
    );
  }
  return (
    <>
      <div className="px-2 py-1 max-[900px]:hidden">
        {!switcherOpen && picker()}
      </div>
      <Button
        className="min-[901px]:hidden"
        variant="ghost"
        size="icon"
        aria-label="Choose organization"
        onClick={() => setSwitcherOpen(true)}
      >
        <Building2 />
      </Button>
      <Dialog open={switcherOpen} onOpenChange={setSwitcherOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Choose organization</DialogTitle>
            <DialogDescription>
              Switch between your workspaces.
            </DialogDescription>
          </DialogHeader>
          {switcherOpen && picker()}
        </DialogContent>
      </Dialog>
      {error && (
        <p role="alert" className="break-words px-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </>
  );
}
