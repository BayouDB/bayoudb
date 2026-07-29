"use client";

import { useEffect } from "react";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error("Control-plane page failed", error); }, [error]);
  return (
    <main className="route-state">
      <h1>Control plane unavailable</h1>
      <p>Metadata could not be loaded. No changes were made. Check the Postgres connection and try again.</p>
      <button className="btn primary" onClick={reset}>Try again</button>
    </main>
  );
}
