"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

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
      <button className="btn ghost sm" type="submit" disabled={pending}>
        {pending ? "Signing out…" : "Sign out"}
      </button>
    </form>
  );
}
