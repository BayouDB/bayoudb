"use client";

import { useEffect } from "react";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error("Control-plane page failed", error); }, [error]);
  return (
    <main className="route-state">
      <p className="eyebrow">Control plane unavailable</p>
      <h1>Metadata could not be loaded.</h1>
      <p>No changes were made. Check the Postgres connection and try again.</p>
      <button className="primary" onClick={reset}>Try again</button>
    </main>
  );
}
