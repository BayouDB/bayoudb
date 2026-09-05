"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { LogOut } from "lucide-react";

import { Button } from "@/components/ui/button";

import { api } from "./api";

export function SignOut() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setPending(true);
        void api("/api/auth/logout", { method: "POST" })
          .catch(() => undefined)
          .then(() => {
            router.replace("/login");
            router.refresh();
          });
      }}
    >
      <Button
        variant="ghost"
        size="sm"
        type="submit"
        disabled={pending}
        aria-label={pending ? "Signing out" : "Sign out"}
        className="max-[900px]:size-8 max-[900px]:p-0"
      >
        <LogOut className="hidden size-4 max-[900px]:block" aria-hidden="true" />
        <span className="max-[900px]:sr-only">{pending ? "Signing out…" : "Sign out"}</span>
      </Button>
    </form>
  );
}
