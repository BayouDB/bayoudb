"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;

export function PasswordChangeForm({ oauthQuery }: { oauthQuery?: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const currentPassword = data.get("currentPassword");
    const newPassword = data.get("newPassword");
    if (typeof currentPassword !== "string" || typeof newPassword !== "string") return;
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      setError(`New password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = body && typeof body === "object" && "error" in body && body.error && typeof body.error === "object" && "message" in body.error && typeof body.error.message === "string"
          ? body.error.message
          : response.status === 401 ? "Your session has expired. Sign in again." : "Could not change password.";
        setError(message);
        if (response.status === 401) router.replace("/login");
        return;
      }
      const continuation = body && typeof body === "object" && "url" in body && typeof body.url === "string" ? body.url : "/login";
      window.location.assign(continuation);
    } catch {
      setError("Could not reach the password service. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3">
      <Field><FieldLabel htmlFor="current-password">Current password</FieldLabel><Input id="current-password" name="currentPassword" type="password" autoComplete="current-password" required disabled={pending} /></Field>
      <Field><FieldLabel htmlFor="new-password">New password</FieldLabel><Input id="new-password" name="newPassword" type="password" autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} maxLength={MAX_PASSWORD_LENGTH} required disabled={pending} /><FieldDescription>{MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters. Use a password different from your current one.</FieldDescription></Field>
      {error ? <Alert variant="danger" role="alert"><AlertDescription className="text-xs text-inherit">{error}</AlertDescription></Alert> : null}
      <Button className="w-full" type="submit" disabled={pending}>{pending ? "Changing password…" : "Change password"}</Button>
    </form>
  );
}
