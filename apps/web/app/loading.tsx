import { Spinner } from "@/components/ui/spinner";

export default function Loading() {
  return (
    <main
      className="grid h-dvh place-content-center justify-items-center gap-2 p-4 text-center"
      aria-busy="true"
      aria-live="polite"
    >
      {/* The heading is what gets announced; the spinner is decoration, so it
          drops the component's default `role="status"`/`aria-label` rather than
          announcing "Loading" twice. */}
      <Spinner aria-hidden="true" role={undefined} aria-label={undefined} />
      <h1 className="text-sm font-semibold">Loading control plane…</h1>
      <p className="text-muted-foreground text-xs">
        Reading descriptors, definitions, and ingestion-key audit records.
      </p>
    </main>
  );
}
