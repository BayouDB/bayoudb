"use client";

import { useEffect } from "react";

import { Wordmark } from "@/components/bayou";
import { Button } from "@/components/ui/button";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error("Control-plane page failed", error); }, [error]);
  return (
    <main className="grid h-dvh place-content-center justify-items-center gap-2 p-4 text-center">
      <Wordmark />
      <h1 className="mt-5 text-xl font-semibold">Couldn’t open this page</h1>
      <p className="mb-3 max-w-sm text-sm text-muted-foreground">
        Try again in a moment. If this keeps happening, ask an administrator to check the service and database connection.
      </p>
      <Button size="sm" onClick={reset}>Try again</Button>
    </main>
  );
}
