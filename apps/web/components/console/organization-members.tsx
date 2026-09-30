"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { Button } from "@/components/ui/button";
export function OrganizationMembers({
  users,
  selfId,
}: {
  users: { id: string; name: string }[];
  selfId: string;
}) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const cache = useQueryClient();
  async function update(body: unknown, method: string) {
    setBusy(true);
    setError(undefined);
    try {
      await api("/api/control/organizations/members", {
        method,
        body: JSON.stringify(body),
      });
      setEmail("");
      await cache.invalidateQueries({ queryKey: ["control", "users"] });
      router.refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update membership",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 border-t p-4">
      <h2 className="text-sm font-semibold">Organization membership</h2>
      <p className="text-sm text-muted-foreground">
        Add an existing account by email, then assign its roles above. Removing
        membership revokes access to this organization.
      </p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void update({ email }, "POST");
        }}
      >
        <input
          type="email"
          required
          aria-label="Member email"
          placeholder="person@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="rounded border bg-background px-2"
        />
        <Button type="submit" size="sm" disabled={busy}>
          Add member
        </Button>
      </form>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <ul className="space-y-2">
        {users
          .filter(
            (user) => user.id !== selfId && user.id !== "deployment-admin",
          )
          .map((user) => (
            <li key={user.id} className="flex items-center gap-3 text-sm">
              {user.name}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void update({ userId: user.id }, "DELETE")}
              >
                Remove membership
              </Button>
            </li>
          ))}
      </ul>
    </section>
  );
}
