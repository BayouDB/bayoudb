export default function Loading() {
  return (
    <main className="route-state" aria-busy="true" aria-live="polite">
      <span className="spinner" />
      <h1>Loading control plane…</h1>
      <p>Reading descriptors, definitions, and ingestion-key audit records.</p>
    </main>
  );
}
