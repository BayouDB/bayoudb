"use client";
import { useState } from "react";
import { api } from "./api";

export function OrganizationSwitcher({
  organizations,
  activeId,
  canCreate,
}: {
  organizations: { id: string; name: string }[];
  activeId: string;
  canCreate: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  async function switchTo(organizationId: string) {
    setPending(true);
    setError(undefined);
    try {
      await api("/api/control/organizations/switch", {
        method: "POST",
        body: JSON.stringify({ organizationId }),
      });
      // Discard tenant-specific React Query caches and editor state together.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- organization changes require a fresh document and all caches cleared.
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
  return (
    <div className="space-y-2 p-3 text-sm">
      <label
        className="block text-xs text-muted-foreground"
        htmlFor="organization"
      >
        Organization
      </label>
      <select
        id="organization"
        className="w-full rounded border bg-background p-2"
        disabled={pending}
        value={activeId}
        onChange={(e) => void switchTo(e.target.value)}
      >
        {organizations.map((org) => (
          <option key={org.id} value={org.id}>
            {org.name}
          </option>
        ))}
      </select>
      {canCreate && (
        <button
          className="text-xs underline"
          onClick={() => setCreating(!creating)}
        >
          Create organization
        </button>
      )}
      {creating && (
        <form
          className="space-y-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setPending(true);
            setError(undefined);
            try {
              const org = await api<{ id: string }>(
                "/api/control/organizations",
                { method: "POST", body: JSON.stringify({ name, slug }) },
              );
              await switchTo(org.id);
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Could not create organization",
              );
              setPending(false);
            }
          }}
        >
          <input
            aria-label="Organization name"
            placeholder="Organization name"
            required
            maxLength={80}
            className="w-full rounded border p-2"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            aria-label="Organization slug"
            placeholder="organization-slug"
            required
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={63}
            className="w-full rounded border p-2"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
          />
          <button
            disabled={pending}
            type="submit"
            className="rounded border px-3 py-1"
          >
            Create
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
