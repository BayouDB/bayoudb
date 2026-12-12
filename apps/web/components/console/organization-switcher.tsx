"use client";
import { useState } from "react";
import { Building2 } from "lucide-react";
import { api } from "./api";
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
            htmlFor="organization"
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
              id="organization"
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
        className="flex min-w-0 items-center gap-3 rounded-md border bg-card px-3 py-2.5"
      >
        <Building2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <span className="block text-[11px] text-muted-foreground">Organization</span>
          <p className="truncate text-sm font-medium">{organization.name}</p>
        </div>
      </div>
    );
  }
  return (
    <>
      {picker()}
      {error && (
        <p role="alert" className="break-words px-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </>
  );
}
