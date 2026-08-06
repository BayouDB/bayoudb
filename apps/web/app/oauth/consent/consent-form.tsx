"use client";

import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

export type ConsentScope = {
  name: string;
  description: string;
};

type ConsentFormProps = {
  oauthQuery: string;
  scopes: ConsentScope[];
};

export function ConsentForm({ oauthQuery, scopes }: ConsentFormProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(accept: boolean) {
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: oauthQuery }),
      });
      const result: unknown = await response.json().catch(() => null);
      if (
        !response.ok ||
        !result ||
        typeof result !== "object" ||
        !("url" in result) ||
        typeof result.url !== "string"
      ) {
        setError("The authorization request is invalid or expired.");
        return;
      }
      window.location.assign(result.url);
    } catch {
      setError("Could not reach the authorization service. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-4">
      <ul className="grid gap-2" aria-label="Requested access">
        {scopes.map((scope) => (
          <li key={scope.name} className="rounded-md border px-3 py-2">
            <strong className="block text-xs font-medium">{scope.name}</strong>
            <span className="text-muted-foreground text-xs">{scope.description}</span>
          </li>
        ))}
      </ul>
      {error ? (
        <Alert variant="danger" role="alert">
          <AlertDescription className="text-xs text-inherit">{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" disabled={pending} onClick={() => decide(false)}>
          Deny
        </Button>
        <Button type="button" disabled={pending} onClick={() => decide(true)}>
          {pending ? "Authorizing…" : "Allow"}
        </Button>
      </div>
    </div>
  );
}
