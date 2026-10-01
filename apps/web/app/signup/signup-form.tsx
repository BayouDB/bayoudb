"use client";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api } from "@/components/console/api";

export function SignupForm() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="grid gap-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (pending) return;
        const data = new FormData(event.currentTarget);
        if (data.get("password") !== data.get("confirmPassword")) {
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
          const result = await api<{ url: string }>("/api/auth/signup", {
            method: "POST",
            body: JSON.stringify(Object.fromEntries(data)),
          });
          window.location.assign(result.url);
        } catch (cause) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not create your organization",
          );
          setPending(false);
        }
      }}
    >
      <Field>
        <FieldLabel htmlFor="signup-name">Your name</FieldLabel>
        <Input
          id="signup-name"
          name="name"
          autoComplete="name"
          required
          maxLength={100}
          disabled={pending}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="signup-email">Email</FieldLabel>
        <Input
          id="signup-email"
          name="email"
          type="email"
          autoComplete="email"
          required
          maxLength={320}
          disabled={pending}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="signup-password">Password</FieldLabel>
        <Input
          id="signup-password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          maxLength={128}
          disabled={pending}
        />
        <FieldDescription>Use 8–128 characters.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="signup-confirm-password">
          Confirm password
        </FieldLabel>
        <Input
          id="signup-confirm-password"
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
      <Field>
        <FieldLabel htmlFor="signup-organization">Organization name</FieldLabel>
        <Input
          id="signup-organization"
          name="organizationName"
          autoComplete="organization"
          required
          maxLength={80}
          disabled={pending}
        />
      </Field>
      {error && (
        <Alert variant="danger" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button type="submit" disabled={pending}>
        {pending ? "Creating organization…" : "Create organization"}
      </Button>
    </form>
  );
}
