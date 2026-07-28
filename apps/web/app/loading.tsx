export default function Loading() {
  return (
    <main className="route-state" aria-busy="true" aria-live="polite">
      <p className="eyebrow">Control plane</p>
      <h1>Loading metadata…</h1>
      <p>Reading descriptors, definitions, and ingestion-key audit records.</p>
    </main>
  );
}
