"use client";

import { useEffect } from "react";

import { Button } from "@/components/ui/button";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error("Control-plane page failed", error); }, [error]);
  return (
    <main className="grid h-dvh place-content-center justify-items-center gap-2 p-4 text-center">
      <h1 className="text-sm font-semibold">Control plane unavailable</h1>
      <p className="text-muted-foreground text-xs">
        Metadata could not be loaded. No changes were made. Check the Postgres connection and try again.
      </p>
      <Button size="sm" onClick={reset}>Try again</Button>
    </main>
  );
}
