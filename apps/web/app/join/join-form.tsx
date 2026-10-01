"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api } from "@/components/console/api";

type Invitation = {
  email: string;
  organizationName: string;
  existingAccount: boolean;
};
export function JoinForm() {
  const [invitation, setInvitation] = useState<Invitation>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void api<Invitation>("/api/auth/invitations/preview", {
      method: "POST",
      signal: abort.signal,
      body: JSON.stringify({ token: window.location.hash.slice(1) }),
    })
      .then(setInvitation)
      .catch(() => {
        if (!abort.signal.aborted)
          setError(
            "This invitation is invalid, expired, or already used. Ask your administrator for a new link.",
          );
      });
    return () => abort.abort();
  }, []);
  return (
    <div className="grid gap-3">
      {!invitation && !error && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading invitation…
        </p>
      )}
      {invitation && (
        <form
          className="grid gap-3"
          onSubmit={async (event) => {
            event.preventDefault();
            if (pending) return;
            const data = new FormData(event.currentTarget);
            if (
              !invitation.existingAccount &&
              data.get("password") !== data.get("confirmPassword")
            ) {
              setError("Passwords do not match.");
              event.currentTarget
                .querySelector<HTMLInputElement>('[name="confirmPassword"]')
                ?.focus();
              return;
            }
            data.delete("confirmPassword");
            setPending(true);
            setError(undefined);
            try {
              const result = await api<{ url: string }>(
                "/api/auth/invitations/accept",
                {
                  method: "POST",
                  body: JSON.stringify({
                    ...Object.fromEntries(data),
                    token: window.location.hash.slice(1),
                  }),
                },
              );
              window.location.assign(result.url);
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Could not accept invitation",
              );
              setPending(false);
            }
          }}
        >
          <p className="text-sm">
            You’re invited to <strong>{invitation.organizationName}</strong>.
          </p>
          <Field>
            <FieldLabel htmlFor="join-email">Email</FieldLabel>
            <Input
              id="join-email"
              autoComplete="username"
              value={invitation.email}
              readOnly
            />
          </Field>
          {!invitation.existingAccount && (
            <Field>
              <FieldLabel htmlFor="join-name">Your name</FieldLabel>
              <Input
                id="join-name"
                name="name"
                autoComplete="name"
                required
                maxLength={100}
                disabled={pending}
              />
            </Field>
          )}
          <Field>
            <FieldLabel htmlFor="join-password">
              {invitation.existingAccount
                ? "Your existing password"
                : "Choose a password"}
            </FieldLabel>
            <Input
              id="join-password"
              name="password"
              type="password"
              autoComplete={
                invitation.existingAccount ? "current-password" : "new-password"
              }
              required
              minLength={8}
              maxLength={128}
              disabled={pending}
            />
          </Field>
          {!invitation.existingAccount && (
            <Field>
              <FieldLabel htmlFor="join-confirm-password">
                Confirm password
              </FieldLabel>
              <Input
                id="join-confirm-password"
                name="confirmPassword"
                type="password"
                onChange={() => {
                  if (error === "Passwords do not match.") setError(undefined);
                }}
                autoComplete="new-password"
                required
                minLength={8}
                maxLength={128}
                disabled={pending}
              />
            </Field>
          )}
          <Button type="submit" disabled={pending}>
            {pending
              ? "Joining…"
              : invitation.existingAccount
                ? "Sign in and join"
                : "Create account and join"}
          </Button>
        </form>
      )}
      {error && (
        <Alert variant="danger" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Link
        href="/login"
        className="text-center text-xs text-primary-text hover:underline"
      >
        Back to sign in
      </Link>
    </div>
  );
}
