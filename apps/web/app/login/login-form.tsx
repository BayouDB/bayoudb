"use client";

import { FormEvent, useState, useSyncExternalStore } from "react";
import { ArrowRight, Eye, EyeOff } from "lucide-react";
import { useRouter } from "next/navigation";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

const subscribe = () => () => {};

export function LoginForm({ oauthQuery, initialIdentifier }: { oauthQuery?: string; initialIdentifier?: string }) {
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  const [visible, setVisible] = useState(false);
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
        if (response.status === 401) setError("Invalid username or password");
        else if (response.status === 403) setError("Sign-in blocked. Open the configured control-plane URL and try again.");
        else if (response.status === 429) setError("Too many sign-in attempts. Wait before trying again.");
        else setError("Sign-in service is unavailable. Try again.");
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
    <form method="post" action="/api/auth/login" onSubmit={submit} className="grid gap-5">
      <noscript>Enable JavaScript to sign in.</noscript>
      <Field>
        <FieldLabel className="text-sm" htmlFor="identifier">Email or administrator username</FieldLabel>
        <Input id="identifier" name="identifier" autoComplete="username" defaultValue={initialIdentifier} required />
      </Field>
      <Field>
        <FieldLabel className="text-sm" htmlFor="password">Password</FieldLabel>
        <div className="relative">
          <Input id="password" name="password" className="pr-12" type={visible ? "text" : "password"} autoComplete="current-password" required />
          <Button type="button" aria-label={visible ? "Hide characters" : "Show characters"} onClick={() => setVisible(!visible)} variant="ghost" size="icon" className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground">
            {visible ? <EyeOff /> : <Eye />}
          </Button>
        </div>
      </Field>
      {error ? (
        <Alert variant="danger" role="alert">
          <AlertDescription className="text-xs text-inherit">{error}</AlertDescription>
        </Alert>
      ) : null}
      <Button className="w-full" type="submit" disabled={!hydrated || pending}>{pending ? "Signing in…" : "Sign in"}{!pending && <ArrowRight />}</Button>
    </form>
  );
}
