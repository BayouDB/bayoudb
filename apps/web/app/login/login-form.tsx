"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

export function LoginForm({ oauthQuery, initialIdentifier }: { oauthQuery?: string; initialIdentifier?: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const data = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identifier: data.get("identifier"),
          password: data.get("password"),
          ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
        }),
      });
      if (!response.ok) {
        setError(response.status === 401 ? "Invalid username or password" : "Sign-in service is unavailable. Try again.");
        return;
      }
      const result: unknown = await response.json();
      const continuation =
        result && typeof result === "object" && "url" in result && typeof result.url === "string"
          ? result.url
          : null;
      if (continuation) {
        window.location.assign(continuation);
        return;
      }
      router.replace("/");
      router.refresh();
    } catch {
      setError("Could not reach the sign-in service. Check your connection and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3">
      <Field>
        <FieldLabel className="text-xs" htmlFor="identifier">Email or administrator username</FieldLabel>
        <Input id="identifier" name="identifier" autoComplete="username" defaultValue={initialIdentifier} required />
      </Field>
      <Field>
        <FieldLabel className="text-xs" htmlFor="password">Password</FieldLabel>
        <Input id="password" name="password" type="password" autoComplete="current-password" required />
      </Field>
      {error ? (
        <Alert variant="danger" role="alert">
          <AlertDescription className="text-xs text-inherit">{error}</AlertDescription>
        </Alert>
      ) : null}
      <Button className="w-full" type="submit" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</Button>
    </form>
  );
}
