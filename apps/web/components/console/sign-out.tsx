"use client";

import { useState } from "react";
import { LogOut } from "lucide-react";

import { Button } from "@/components/ui/button";

import { api } from "./api";

export function SignOut() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (pending) return;
        setPending(true);
        setFailed(false);
        try {
          const result = await api<{ loggedOut: boolean }>("/api/auth/logout", { method: "POST" });
          if (!result.loggedOut) throw new Error("Sign out failed");
          // Discard the previous user's cached samples and drafts.
          window.location.replace("/login");
        } catch {
          setFailed(true);
          setPending(false);
        }
      }}
    >
      <Button
        variant="ghost"
        size="sm"
        type="submit"
        disabled={pending}
        aria-label={pending ? "Signing out" : "Sign out"}
        title="Sign out" className="size-8 p-0"
      >
        <LogOut className="size-4" aria-hidden="true" />
        <span className="sr-only">{pending ? "Signing out…" : "Sign out"}</span>
      </Button>
      {failed && <p role="alert" className="max-w-24 text-xs text-status-danger">Sign out failed. Try again.</p>}
    </form>
  );
}
