"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { scalarText } from "@/lib/ui/descriptor-examples";
import { isKeySelector } from "@/lib/db/metadata-types";

import { api, type Descriptor } from "./api";
import { useConfirmationDialog } from "./confirmation-dialog";
import { MoreActionsMenu } from "./more-actions-menu";
import { DataTable } from "./data-table";
import { DescriptorDeleteDialog } from "./descriptor-delete-dialog";
import { StatusDot, Surface, Toolbar, View, ViewHeader } from "./primitives";

type DescriptorStatus = "all" | "active" | "disabled";
type DescriptorMutationResponse = {
  value: { descriptorId: string; revision: number };
  snapshotVersion: string;
};

type DescriptorsResponse = { descriptors: Descriptor[] };

export function DescriptorListView({
  initialDescriptors,
  canRead,
  canWrite,
  initialNotice,
}: {
  initialDescriptors: Descriptor[];
  canRead: boolean;
  canWrite: boolean;
  initialNotice?: string;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<DescriptorStatus>("all");
  const [message, setMessage] = useState<{ tone: "ok" | "danger"; text: string } | null>(
    initialNotice ? { tone: "ok", text: initialNotice } : null,
  );
  const [deleting, setDeleting] = useState<Descriptor | null>(null);

  // The notice is already in local state; drop the query so a reload or a Back
  // navigation does not replay it.
  useEffect(() => {
    if (initialNotice) router.replace("/descriptors", { scroll: false });
  }, [initialNotice, router]);

  const descriptorsQuery = useQuery({
    queryKey: ["control", "descriptors"],
    queryFn: async () => (await api<DescriptorsResponse>("/api/control/descriptors")).descriptors,
    initialData: initialDescriptors,
    enabled: canRead,
  });
  const descriptors = descriptorsQuery.data;

  const toggleMutation = useMutation({
    mutationFn: async (descriptor: Descriptor) => {
      const result = await api<DescriptorMutationResponse>(`/api/control/descriptors/${descriptor.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !descriptor.enabled, revision: descriptor.revision }),
      });
      return { descriptor, result };
    },
    onMutate: () => setMessage(null),
    onSuccess: ({ descriptor, result }) => {
      queryClient.setQueryData<Descriptor[]>(["control", "descriptors"], (current) =>
        current?.map((item) => item.id === descriptor.id
          ? { ...item, enabled: !descriptor.enabled, revision: result.value.revision }
          : item),
      );
      setMessage({ tone: "ok", text: `Descriptor ${descriptor.enabled ? "disabled" : "enabled"}.` });
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
      router.refresh();
    },
    onError: (cause) => {
      setMessage({
        tone: "danger",
        text: cause instanceof Error ? cause.message : "Could not update the descriptor.",
      });
    },
  });
  const {
    isPending: togglePending,
    mutate: mutateToggle,
    variables: toggleVariables,
  } = toggleMutation;

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return descriptors.filter((descriptor) => {
      if (status === "active" && !descriptor.enabled) return false;
      if (status === "disabled" && descriptor.enabled) return false;
      if (!needle) return true;
      return descriptor.name.toLowerCase().includes(needle)
        || descriptor.id.toLowerCase().includes(needle)
        || descriptor.selectors.some(({ path }) => path.toLowerCase().includes(needle));
    });
  }, [descriptors, query, status]);


  const columns = useMemo<ColumnDef<Descriptor, unknown>[]>(() => [
    {
      id: "descriptor",
      accessorFn: (descriptor) => descriptor.name,
      header: "Descriptor",
      cell: ({ row }) => {
        const descriptor = row.original;
        return (
          <span>
            <StatusDot
              tone={descriptor.enabled ? "ok" : "off"}
              label={descriptor.enabled ? "Active descriptor" : "Disabled descriptor"}
            />{" "}
            <strong>{descriptor.name}</strong>
            <br />
            <code className="text-muted-foreground font-mono text-xs whitespace-normal [overflow-wrap:anywhere]" title={descriptor.id}>
              {descriptor.selectors.map(rule => rule.expected ? `${rule.path} = ${scalarText(rule.expected)}` : rule.path).join(" · ")}
            </code>
          </span>
        );
      },
    },
    {
      id: "selectors",
      accessorFn: (descriptor) => descriptor.selectors.length,
      header: "Selectors",
      cell: ({ row }) => {
        const descriptor = row.original;
        const keys = descriptor.selectors.filter(isKeySelector).length;
        const matches = descriptor.selectors.length - keys;
        return (
          <span className="inline-flex items-center gap-1">
            {keys ? <Badge variant="info">{keys} key{keys === 1 ? "" : "s"}</Badge> : null}
            {matches ? <Badge>{matches} match{matches === 1 ? "" : "es"}</Badge> : null}
          </span>
        );
      },
      meta: { numeric: true },
    },
    {
      id: "metrics",
      accessorFn: (descriptor) => descriptor.definitions.length,
      header: "Metrics",
      cell: ({ row }) => row.original.definitions.length,
      meta: { numeric: true },
    },
    {
      id: "actions",
      header: "Actions",
      enableSorting: false,
      cell: ({ row }) => {
        const descriptor = row.original;
        const pending = togglePending && toggleVariables?.id === descriptor.id;
        return (
          <span className="inline-flex items-center gap-1">
            <Link
              className={buttonVariants({ variant: "outline", size: "sm" })}
              href={`/descriptors/${descriptor.id}`}
              aria-label={`${canWrite ? "Edit" : "View"} descriptor ${descriptor.name}`}
              onClick={(event) => event.stopPropagation()}
            >
              {canWrite ? "Edit" : "View"}
            </Link>
            {canWrite && !descriptor.enabled ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Enable descriptor ${descriptor.name}`}
                disabled={pending}
                onClick={(event) => {
                  event.stopPropagation();
                  mutateToggle(descriptor);
                }}
              >
                {pending ? "Saving…" : "Enable"}
              </Button>
            ) : null}
            {canWrite ? (
              <MoreActionsMenu
                size="sm"
                disabled={pending}
                actions={[
                  ...(descriptor.enabled ? [{
                    label: "Disable descriptor…",
                    destructive: true,
                    onSelect: async () => {
                      if (!await confirm({
                        title: `Disable descriptor “${descriptor.name}”?`,
                        description: descriptor.definitions.length > 0
                          ? "Enabled metrics must remain assigned to another active descriptor."
                          : "New matching events will no longer be collected.",
                        confirmLabel: "Disable descriptor",
                        variant: "destructive",
                      })) return;
                      mutateToggle(descriptor);
                    },
                  }] : []),
                  {
                    label: "Delete descriptor…",
                    destructive: true,
                    onSelect: () => setDeleting(descriptor),
                  },
                ]}
              />
            ) : null}
          </span>
        );
      },
      meta: { actions: true },
    },
  ], [canWrite, confirm, mutateToggle, togglePending, toggleVariables]);

  const empty = (
    <Empty className="py-8">
      <EmptyHeader>
        <EmptyTitle>
          {query || status !== "all"
            ? "No descriptors match the current filters."
            : "Which events belong together?"}
        </EmptyTitle>
        {!query && status === "all" && <>
          <EmptyDescription>A descriptor can recognize a completed checkout by its event name. Try an editable rule with a matching JSON example.</EmptyDescription>
          {canWrite && <Link className={buttonVariants({ variant: "outline" })} href="/descriptors/new?example=checkout">Try the checkout example</Link>}
        </>}
      </EmptyHeader>
    </Empty>
  );

  return (
    <View>
      <ViewHeader
        title="Descriptors"
        caption="Recognize incoming events by the fields they contain and the values they share."
        actions={canWrite ? (
          <Link className={buttonVariants({ size: "sm" })} href="/descriptors/new">
            New descriptor
          </Link>
        ) : null}
      />
      <Toolbar>
        <label htmlFor="descriptor-filter">Filter</label>
        <Input
          id="descriptor-filter"
          className="h-7 w-64 text-xs"
          type="search"
          value={query}
          placeholder="name, id, or path"
          aria-label="Filter descriptors"
          onChange={(event) => setQuery(event.target.value)}
        />
        <ToggleGroup
          aria-label="Descriptor status"
          value={[status]}
          onValueChange={([next]) => next && setStatus(next as DescriptorStatus)}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="active">Active</ToggleGroupItem>
          <ToggleGroupItem value="disabled">Disabled</ToggleGroupItem>
        </ToggleGroup>
        <span className="ml-auto" />
        <span className="text-muted-foreground">Showing</span>
        <span className="font-mono tabular-nums">{visible.length} / {descriptors.length}</span>
      </Toolbar>
      {!canRead ? (
        <Surface center label="Descriptor access">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Descriptor access is unavailable</EmptyTitle>
              <EmptyDescription>This session is missing descriptors:read.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      ) : (
        <Surface pad label="Descriptors">
          {message ? (
            <Alert variant={message.tone}>
              <AlertDescription>{message.text}</AlertDescription>
            </Alert>
          ) : descriptorsQuery.error ? (
            <Alert variant="danger">
              <AlertDescription>{descriptorsQuery.error.message}</AlertDescription>
            </Alert>
          ) : null}
          <DataTable
            columns={columns}
            rows={visible}
            getRowId={(descriptor) => descriptor.id}
            onSelect={(descriptor) => router.push(`/descriptors/${descriptor.id}`)}
            rowMuted={(descriptor) => !descriptor.enabled}
            empty={empty}
            label="Descriptors"
            initialSorting={[{ id: "descriptor", desc: false }]}
          />
        </Surface>
      )}
      <DescriptorDeleteDialog
        descriptor={deleting}
        open={deleting !== null}
        onOpenChange={(next) => {
          if (!next) setDeleting(null);
        }}
        onDeleted={(descriptorId) => {
          queryClient.setQueryData<Descriptor[]>(["control", "descriptors"], (current) =>
            current?.filter((item) => item.id !== descriptorId),
          );
          setDeleting(null);
          setMessage({ tone: "ok", text: "Descriptor deleted; associations and history were preserved." });
          router.refresh();
        }}
      />
      {confirmationDialog}
    </View>
  );
}
