"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { ApiRequestError, api, type Descriptor } from "./api";

/** One enabled metric that would lose its last active descriptor. */
type Blocker = { id: string; name: string };

type Failure = {
  kind: "lifecycle" | "stale" | "other";
  message: string;
  blockers: Blocker[];
};

/**
 * Read the blocked metrics out of a lifecycle-conflict payload.
 *
 * Only `{ id, name }` string pairs survive: the dialog renders server-supplied
 * names, so anything else in `details` is dropped rather than echoed.
 */
function blockedDefinitions(details: Record<string, unknown> | undefined): Blocker[] {
  const raw = details?.definitions;
  if (!Array.isArray(raw)) return [];
  const blockers: Blocker[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, name } = entry as { id?: unknown; name?: unknown };
    if (typeof id !== "string" || typeof name !== "string") continue;
    blockers.push({ id, name });
  }
  return blockers;
}

/**
 * Confirm a descriptor soft deletion and explain its consequences.
 *
 * The dialog owns the DELETE mutation, its pending/error state, and the shared
 * query invalidation. Parents own only the selection that opens it and whatever
 * navigation or cache removal follows `onDeleted`.
 */
export function DescriptorDeleteDialog({
  descriptor,
  open,
  onOpenChange,
  onDeleted,
}: {
  descriptor: Descriptor | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: (descriptorId: string) => void | Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [failure, setFailure] = useState<Failure | null>(null);

  const deletion = useMutation({
    mutationFn: async (target: Descriptor) => {
      await api<{ snapshotVersion: string }>(
        `/api/control/descriptors/${target.id}?revision=${target.revision}`,
        { method: "DELETE" },
      );
      return target.id;
    },
    onMutate: () => setFailure(null),
    onSuccess: async (descriptorId) => {
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
      void queryClient.invalidateQueries({ queryKey: ["control", "definitions"] });
      void queryClient.invalidateQueries({ queryKey: ["control", "suggestions"] });
      await onDeleted(descriptorId);
    },
    onError: (cause) => {
      if (cause instanceof ApiRequestError && cause.code === "lifecycle_conflict") {
        setFailure({ kind: "lifecycle", message: cause.message, blockers: blockedDefinitions(cause.details) });
        return;
      }
      if (cause instanceof ApiRequestError && cause.code === "conflict") {
        void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
        setFailure({ kind: "stale", message: cause.message, blockers: [] });
        return;
      }
      setFailure({
        kind: "other",
        message: cause instanceof Error ? cause.message : "Could not delete the descriptor.",
        blockers: [],
      });
    },
  });

  const pending = deletion.isPending;
  if (!descriptor) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        // A committed delete must not be abandoned mid-flight.
        if (pending && !nextOpen) return;
        // Closing clears the previous attempt, so reopening never argues with
        // a conflict the operator has already dealt with.
        if (!nextOpen) setFailure(null);
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>Delete descriptor &ldquo;{descriptor.name}&rdquo;?</DialogTitle>
          <DialogDescription>
            This hides it from the console and removes it from the engine snapshot. Metric
            associations, metric history, AI records, and retained samples are preserved; retained
            samples expire under their existing TTL. It cannot be restored in the console.
          </DialogDescription>
          {descriptor.definitions.length > 0 ? (
            <p className="text-muted-foreground">
              Deletion is blocked only if an enabled metric relies on this as its last active
              descriptor.
            </p>
          ) : null}
        </DialogHeader>

        {failure ? (
          <Alert variant="danger" role="alert">
            <AlertDescription>
              <span className="block">{failure.message}</span>
              {failure.kind === "stale" ? (
                <span className="block">Close and review the latest descriptor before trying again.</span>
              ) : null}
              {failure.kind === "lifecycle" ? (
                <>
                  <span className="block">
                    Assign another active descriptor or disable these metrics first:
                  </span>
                  <ul className="list-disc pl-4">
                    {failure.blockers.map((blocker) => (
                      <li key={blocker.id}>{blocker.name}</li>
                    ))}
                  </ul>
                </>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        <DialogFooter>
          <DialogClose
            disabled={pending}
            render={<Button type="button" variant="outline" size="sm" disabled={pending} />}
          >
            Cancel
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={pending || failure?.kind === "stale"}
            onClick={() => deletion.mutate(descriptor)}
          >
            {pending ? "Deleting…" : "Delete descriptor"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
