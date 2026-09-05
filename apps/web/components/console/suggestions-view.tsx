"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { api } from "@/components/console/api";
import { DataTable } from "@/components/console/data-table";
import { Pane, Split, Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { suggestionCounts, type SuggestionView } from "@/lib/ui/suggestion-model";
import { useConfirmationDialog } from "./confirmation-dialog";

const suggestionsQueryKey = ["control", "suggestions"] as const;

type SuggestionsResponse = { suggestions: SuggestionView[] };
type SuggestionFilter = "all" | SuggestionView["status"];

function ProposalDetails({ suggestion }: { suggestion: SuggestionView }) {
  const proposal = suggestion.proposal;
  if (proposal.kind === "descriptor") {
    return (
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">Selectors</dt>
        <dd className="overflow-hidden font-mono text-[11px] text-ellipsis whitespace-nowrap">
          {proposal.selectors.map(({ path, expected }) => expected === undefined
            ? `${path} · key`
            : `${path} = ${expected.type === "null" ? "null" : String(expected.value)}`).join(" · ")}
        </dd>
      </dl>
    );
  }

  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
      <dt className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">Value</dt>
      <dd className="overflow-hidden font-mono text-[11px] text-ellipsis whitespace-nowrap">
        <code>{proposal.valuePath}</code> · {proposal.valueType}
      </dd>
      <dt className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">Labels</dt>
      <dd className="overflow-hidden font-mono text-[11px] text-ellipsis whitespace-nowrap">
        {proposal.labels.length ? proposal.labels.map(({ name, path }) => `${name} ← ${path}`).join(" · ") : "None"}
      </dd>
      {proposal.timestamp ? (
        <>
          <dt className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">Timestamp</dt>
          <dd className="overflow-hidden font-mono text-[11px] text-ellipsis whitespace-nowrap">
            <code>{proposal.timestamp.path}</code> · {proposal.timestamp.encoding}
          </dd>
        </>
      ) : null}
    </dl>
  );
}

export function SuggestionCard({
  suggestion,
  pending,
  canWrite = true,
  canOpen = true,
  onOpen,
  onDismiss,
}: {
  suggestion: SuggestionView;
  pending: boolean;
  canWrite?: boolean;
  canOpen?: boolean;
  onOpen: (suggestion: SuggestionView) => void;
  onDismiss: (suggestion: SuggestionView) => void;
}) {
  const proposal = suggestion.proposal;
  const statusTone = suggestion.status === "suggested" ? "warn" : suggestion.status === "accepted" ? "ok" : "off";

  return (
    <article className="grid gap-3">
      <div>
        <strong>{proposal.name}</strong>{" "}
        <Badge variant={statusTone}>{suggestion.status}</Badge>{" "}
        <Badge variant="info">{suggestion.kind === "descriptor" ? "Descriptor" : "Metric definition"}</Badge>
      </div>

      <ProposalDetails suggestion={suggestion} />

      <Collapsible className="rounded-lg border bg-card">
        <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium before:font-mono before:text-muted-foreground before:content-['›'] data-[panel-open]:before:rotate-90">
          Grounding evidence
        </CollapsibleTrigger>
        <CollapsibleContent
          keepMounted
          className="space-y-2 px-3 pb-3 pl-7 text-xs leading-relaxed text-muted-foreground data-[closed]:hidden"
        >
          <p>
            Grounded when created in {suggestion.evidenceSampleIds.length} samples · {suggestion.evidenceAvailable
              ? "preview evidence is available"
              : "preview evidence is unavailable (expired or deleted)"} · {suggestion.model} · prompt {suggestion.promptVersion}
          </p>
          <p>Provider: <code className="font-mono">{suggestion.provider}</code> · shape <code className="font-mono">{suggestion.evidenceShapeHash}</code></p>
        </CollapsibleContent>
      </Collapsible>

      {suggestion.status === "suggested" ? (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
            <Button
              type="button"
              size="sm"
              disabled={pending || !canOpen}
              onClick={() => onOpen(suggestion)}
            >
              Open editable draft
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={pending || !canWrite}
              onClick={() => onDismiss(suggestion)}
            >
              {pending ? "Dismissing…" : "Dismiss…"}
            </Button>
          </div>
          {!canWrite || !canOpen ? (
            <small className="text-muted-foreground">
              {!canWrite
                ? "The suggestions:write capability is required to accept or dismiss this proposal."
                : `The ${suggestion.kind === "descriptor" ? "descriptors:write" : "definitions:write"} capability is required to open this draft.`}
            </small>
          ) : null}
        </>
      ) : (
        <Alert variant={suggestion.status === "accepted" ? "ok" : "info"}>
          <AlertDescription>
            {suggestion.status === "accepted"
              ? "Accepted after a normal authoring save."
              : "Dismissed permanently for this equivalent proposal."}
          </AlertDescription>
        </Alert>
      )}
    </article>
  );
}

export function SuggestionsView({
  canRead,
  canWrite,
  canWriteDescriptors,
  canWriteDefinitions,
}: {
  canRead: boolean;
  canWrite: boolean;
  canWriteDescriptors: boolean;
  canWriteDefinitions: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [filter, setFilter] = useState<SuggestionFilter>("suggested");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const suggestionsQuery = useQuery({
    queryKey: suggestionsQueryKey,
    queryFn: () => api<SuggestionsResponse>("/api/control/suggestions"),
    enabled: canRead,
    refetchOnMount: "always",
  });
  const suggestions = suggestionsQuery.data?.suggestions ?? [];

  const dismissMutation = useMutation({
    mutationFn: (suggestion: SuggestionView) => api(`/api/control/suggestions/${suggestion.id}/dismiss`, {
      method: "POST",
    }),
    onSuccess: async () => {
      setMessage("Suggestion dismissed permanently.");
      await queryClient.invalidateQueries({ queryKey: suggestionsQueryKey });
    },
    onError: (error) => {
      setMessage(error instanceof Error ? error.message : "Could not dismiss suggestion.");
    },
  });

  const counts = suggestionCounts(suggestions);
  const shown = filter === "all" ? suggestions : suggestions.filter(({ status }) => status === filter);
  const selected = shown.find(({ id }) => id === selectedId) ?? shown[0] ?? null;

  async function dismiss(suggestion: SuggestionView) {
    if (!canWrite || !await confirm({
      title: `Dismiss suggestion “${suggestion.proposal.name}”?`,
      description: "Equivalent recommendations will remain suppressed on future runs.",
      confirmLabel: "Dismiss suggestion",
      variant: "destructive",
    })) return;
    setMessage(null);
    dismissMutation.mutate(suggestion);
  }

  function open(suggestion: SuggestionView) {
    const target = suggestion.kind === "descriptor" ? "/descriptors/new" : "/metrics/new";
    router.push(`${target}?suggestion=${encodeURIComponent(suggestion.id)}`);
  }

  const columns = useMemo<ColumnDef<SuggestionView, unknown>[]>(() => [
    {
      id: "proposal",
      header: "Proposal",
      accessorFn: (suggestion) => suggestion.proposal.name,
      cell: ({ row }) => row.original.proposal.name,
    },
    {
      id: "kind",
      header: "Kind",
      accessorFn: (suggestion) => suggestion.kind,
      cell: ({ row }) => row.original.kind === "descriptor" ? "Descriptor" : "Metric",
    },
    {
      id: "evidence",
      header: "Evidence",
      accessorFn: (suggestion) => suggestion.evidenceSampleIds.length,
      meta: { numeric: true },
      cell: ({ row }) => (
        <span className={row.original.evidenceAvailable ? undefined : "text-muted-foreground"}>
          {row.original.evidenceSampleIds.length}
        </span>
      ),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (suggestion) => suggestion.status,
      cell: ({ row }) => (
        <Badge variant={row.original.status === "suggested" ? "warn" : row.original.status === "accepted" ? "ok" : "off"}>
          {row.original.status}
        </Badge>
      ),
    },
  ], []);

  const queryMessage = suggestionsQuery.error instanceof Error ? suggestionsQuery.error.message : null;
  const options: Array<{ value: SuggestionFilter; label: string }> = [
    { value: "suggested", label: `${counts.suggested} pending` },
    { value: "accepted", label: `${counts.accepted} accepted` },
    { value: "dismissed", label: `${counts.dismissed} dismissed` },
    { value: "all", label: `${suggestions.length} all` },
  ];

  return (
    <View>
      <ViewHeader
        title="Suggestions"
        caption="Grounded proposals that open as editable authoring drafts"
      />
      <Toolbar>
        <ToggleGroup
          aria-label="Suggestion status filter"
          value={[filter]}
          onValueChange={([next]) => next && setFilter(next as SuggestionFilter)}
          size="sm"
          variant="outline"
          spacing={0}
          disabled={!canRead || suggestionsQuery.isPending}
        >
          {options.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value}>
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <span className="ml-auto" />
        <Badge variant={canWrite ? "ok" : "off"}>suggestions:write</Badge>
      </Toolbar>
      <Surface label="Suggestion proposals">
        {!canRead ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Suggestions unavailable</EmptyTitle>
              <EmptyDescription>
                This session is missing the <code className="font-mono">suggestions:read</code> capability.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : suggestionsQuery.isPending ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Loading suggestions</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <Spinner aria-label="Loading suggestions" />
            </EmptyContent>
          </Empty>
        ) : !suggestions.length ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No suggestions</EmptyTitle>
              <EmptyDescription>
                Grounded proposals appear here after recommendation jobs complete.
              </EmptyDescription>
            </EmptyHeader>
            {queryMessage ? (
              <EmptyContent>
                <Alert variant="danger">
                  <AlertDescription>{queryMessage}</AlertDescription>
                </Alert>
              </EmptyContent>
            ) : null}
          </Empty>
        ) : (
          <Split weight="wide-left">
            <Pane title="Proposals" aside={<span className="font-mono tabular-nums">{shown.length}</span>}>
              <DataTable
                columns={columns}
                rows={shown}
                getRowId={(suggestion) => suggestion.id}
                selectedId={selected?.id ?? null}
                onSelect={(suggestion) => setSelectedId(suggestion.id)}
                empty={
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>No {filter === "all" ? "" : `${filter} `}suggestions.</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                }
                label="Suggestions"
              />
            </Pane>
            <Pane title="Proposal" pad>
              {message ? (
                <Alert>
                  <AlertDescription>{message}</AlertDescription>
                </Alert>
              ) : null}
              {selected ? (
                <SuggestionCard
                  suggestion={selected}
                  pending={dismissMutation.isPending && dismissMutation.variables?.id === selected.id}
                  canWrite={canWrite}
                  canOpen={canWrite && (selected.kind === "descriptor" ? canWriteDescriptors : canWriteDefinitions)}
                  onOpen={open}
                  onDismiss={(suggestion) => void dismiss(suggestion)}
                />
              ) : (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>No matching suggestions</EmptyTitle>
                  </EmptyHeader>
                </Empty>
              )}
            </Pane>
          </Split>
        )}
      </Surface>
      {confirmationDialog}
    </View>
  );
}
