"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { api } from "@/components/console/api";
import { DataTable, type Column } from "@/components/console/data-table";
import { Badge, Disclosure, EmptyState, Notice, Pane, Segmented, Spinner, Split, Surface, Toolbar, ViewHeader } from "@/components/console/primitives";
import { suggestionCounts, type SuggestionView } from "@/lib/ui/suggestion-model";

function ProposalDetails({ suggestion }: { suggestion: SuggestionView }) {
  const proposal = suggestion.proposal;
  if (proposal.kind === "descriptor") {
    return (
      <dl className="kv">
        <dt>Selectors</dt>
        <dd>
          {proposal.selectors.map(({ path, expected }) => expected === undefined
            ? `${path} · key`
            : `${path} = ${expected.type === "null" ? "null" : String(expected.value)}`).join(" · ")}
        </dd>
      </dl>
    );
  }

  return (
    <dl className="kv">
      <dt>Value</dt>
      <dd><code>{proposal.valuePath}</code> · {proposal.valueType}</dd>
      <dt>Labels</dt>
      <dd>{proposal.labels.length ? proposal.labels.map(({ name, path }) => `${name} ← ${path}`).join(" · ") : "None"}</dd>
      {proposal.timestamp ? (
        <>
          <dt>Timestamp</dt>
          <dd><code>{proposal.timestamp.path}</code> · {proposal.timestamp.encoding}</dd>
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
    <article className="form-rows">
      <div>
        <strong>{proposal.name}</strong>{" "}
        <Badge tone={statusTone}>{suggestion.status}</Badge>{" "}
        <Badge tone="info">{suggestion.kind === "descriptor" ? "Descriptor" : "Metric definition"}</Badge>
      </div>

      <ProposalDetails suggestion={suggestion} />

      <Disclosure label="Grounding evidence">
        <p>
          Grounded when created in {suggestion.evidenceSampleIds.length} samples · {suggestion.evidenceAvailable
            ? "preview evidence is available"
            : "preview evidence is unavailable (expired or deleted)"} · {suggestion.model} · prompt {suggestion.promptVersion}
        </p>
        <p>Provider: <code>{suggestion.provider}</code> · shape <code>{suggestion.evidenceShapeHash}</code></p>
      </Disclosure>

      {suggestion.status === "suggested" ? (
        <>
          <div className="form-cols">
            <button
              type="button"
              className="btn primary"
              disabled={pending || !canOpen}
              onClick={() => onOpen(suggestion)}
            >
              Open editable draft
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={pending || !canWrite}
              onClick={() => onDismiss(suggestion)}
            >
              {pending ? "Dismissing…" : "Dismiss…"}
            </button>
          </div>
          {!canWrite || !canOpen ? (
            <small className="faint">
              {!canWrite
                ? "The suggestions:write capability is required to accept or dismiss this proposal."
                : `The ${suggestion.kind === "descriptor" ? "descriptors:write" : "definitions:write"} capability is required to open this draft.`}
            </small>
          ) : null}
        </>
      ) : (
        <Notice tone={suggestion.status === "accepted" ? "ok" : "info"}>
          {suggestion.status === "accepted"
            ? "Accepted after a normal authoring save."
            : "Dismissed permanently for this equivalent proposal."}
        </Notice>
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
  const [suggestions, setSuggestions] = useState<SuggestionView[]>([]);
  const [filter, setFilter] = useState<"all" | SuggestionView["status"]>("suggested");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(canRead);
  const [message, setMessage] = useState<string | null>(null);

  async function load() {
    if (!canRead) return;
    const result = await api<{ suggestions: SuggestionView[] }>("/api/control/suggestions");
    setSuggestions(result.suggestions);
    setMessage(null);
  }

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    void api<{ suggestions: SuggestionView[] }>("/api/control/suggestions", {
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          setSuggestions(result.suggestions);
          setMessage(null);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setMessage(error instanceof Error ? error.message : "Could not load suggestions.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [canRead]);

  const counts = suggestionCounts(suggestions);
  const shown = filter === "all" ? suggestions : suggestions.filter(({ status }) => status === filter);
  const selected = shown.find(({ id }) => id === selectedId) ?? shown[0] ?? null;

  async function dismiss(suggestion: SuggestionView) {
    if (!canWrite || !window.confirm(`Dismiss “${suggestion.proposal.name}”? Equivalent recommendations will remain suppressed on future runs.`)) return;
    setPendingId(suggestion.id);
    setMessage(null);
    try {
      await api(`/api/control/suggestions/${suggestion.id}/dismiss`, { method: "POST" });
      setMessage("Suggestion dismissed permanently.");
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not dismiss suggestion.");
    } finally {
      setPendingId(null);
    }
  }

  function open(suggestion: SuggestionView) {
    const target = suggestion.kind === "descriptor" ? "/descriptors/new" : "/metrics/new";
    router.push(`${target}?suggestion=${encodeURIComponent(suggestion.id)}`);
  }

  const columns: Column<SuggestionView>[] = [
    { header: "Proposal", cell: (suggestion) => suggestion.proposal.name },
    { header: "Kind", cell: (suggestion) => suggestion.kind === "descriptor" ? "Descriptor" : "Metric" },
    {
      header: "Evidence",
      numeric: true,
      cell: (suggestion) => (
        <span className={suggestion.evidenceAvailable ? undefined : "faint"}>
          {suggestion.evidenceSampleIds.length}
        </span>
      ),
    },
    {
      header: "Status",
      cell: (suggestion) => (
        <Badge tone={suggestion.status === "suggested" ? "warn" : suggestion.status === "accepted" ? "ok" : "off"}>
          {suggestion.status}
        </Badge>
      ),
    },
  ];

  return (
    <main className="view">
      <ViewHeader
        title="Suggestions"
        caption="Grounded proposals that open as editable authoring drafts"
      />
      <Toolbar>
        <Segmented
          label="Suggestion status filter"
          value={filter}
          options={[
            { value: "suggested", label: `${counts.suggested} pending` },
            { value: "accepted", label: `${counts.accepted} accepted` },
            { value: "dismissed", label: `${counts.dismissed} dismissed` },
            { value: "all", label: `${suggestions.length} all` },
          ]}
          onChange={setFilter}
          disabled={!canRead || loading}
        />
        <span className="spacer" />
        <Badge tone={canWrite ? "ok" : "off"}>suggestions:write</Badge>
      </Toolbar>
      <Surface label="Suggestion proposals">
        {!canRead ? (
          <EmptyState
            title="Suggestions unavailable"
            detail={<>This session is missing the <code>suggestions:read</code> capability.</>}
          />
        ) : loading ? (
          <EmptyState title="Loading suggestions" action={<Spinner label="Loading suggestions" />} />
        ) : !suggestions.length ? (
          <EmptyState
            title="No suggestions"
            detail="Grounded proposals appear here after recommendation jobs complete."
            action={message ? <Notice tone="danger">{message}</Notice> : undefined}
          />
        ) : (
          <Split weight="wide-left">
            <Pane title="Proposals" aside={<span className="num">{shown.length}</span>}>
              <DataTable
                columns={columns}
                rows={shown}
                rowKey={(suggestion) => suggestion.id}
                selectedKey={selected?.id ?? null}
                onSelect={(suggestion) => setSelectedId(suggestion.id)}
                empty={`No ${filter === "all" ? "" : `${filter} `}suggestions.`}
                label="Suggestions"
              />
            </Pane>
            <Pane title="Proposal" pad>
              {message ? <Notice>{message}</Notice> : null}
              {selected ? (
                <SuggestionCard
                  suggestion={selected}
                  pending={pendingId === selected.id}
                  canWrite={canWrite}
                  canOpen={canWrite && (selected.kind === "descriptor" ? canWriteDescriptors : canWriteDefinitions)}
                  onOpen={open}
                  onDismiss={(suggestion) => void dismiss(suggestion)}
                />
              ) : (
                <EmptyState title="No matching suggestions" />
              )}
            </Pane>
          </Split>
        )}
      </Surface>
    </main>
  );
}
