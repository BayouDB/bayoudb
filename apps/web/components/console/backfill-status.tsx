"use client";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { Alert, AlertDescription } from "@/components/ui/alert";

type Job = { status: string; scannedEvents: number; committedRows: number; errorCode: string | null };
export function BackfillStatus({ definitionId }: { definitionId: string }) {
  const query = useQuery({
    queryKey: ["control", "backfill", definitionId],
    queryFn: ({ signal }) => api<{ backfill: Job | null }>(`/api/control/definitions/${definitionId}/backfill`, { signal }),
    refetchInterval: query => ["queued", "running"].includes(query.state.data?.backfill?.status ?? "") ? 5000 : false,
  });
  if (query.isError) return <p className="text-muted-foreground text-xs">Backfill status unavailable.</p>;
  const job = query.data?.backfill;
  if (!job) return null;
  const failed = job.status === "failed" || job.status === "interrupted";
  return <Alert variant={failed ? "warn" : "info"}><AlertDescription>
    Backfill {job.status}: {job.scannedEvents.toLocaleString()} archived events scanned, {job.committedRows.toLocaleString()} output rows confirmed.
    {failed ? " History may be partial; unconfirmed writes may have committed. This run will not restart automatically." : job.status === "completed" ? " Only retained events were scanned; archive gaps are not recovered." : " Live collection continues while history is filled."}
  </AlertDescription></Alert>;
}
