"use client";

import { useCallback, useEffect, useState } from "react";

import { suggestionCounts, type SuggestionView } from "@/lib/ui/suggestion-model";
import { api } from "./types";

function ProposalDetails({ suggestion }: { suggestion: SuggestionView }) {
  const proposal = suggestion.proposal;
  if (proposal.kind === "descriptor") return <dl className="suggestion-details">
    <div><dt>Selectors</dt><dd>{proposal.selectors.map(({ path, expected }) => `${path} = ${expected.type === "null" ? "null" : String(expected.value)}`).join(" · ")}</dd></div>
  </dl>;
  return <dl className="suggestion-details">
    <div><dt>Value</dt><dd><code>{proposal.valuePath}</code> · {proposal.valueType}</dd></div>
    <div><dt>Labels</dt><dd>{proposal.labels.length ? proposal.labels.map(({ name, path }) => `${name} ← ${path}`).join(" · ") : "None"}</dd></div>
    {proposal.timestamp ? <div><dt>Timestamp</dt><dd><code>{proposal.timestamp.path}</code> · {proposal.timestamp.encoding}</dd></div> : null}
  </dl>;
}

export function SuggestionCard({ suggestion, pending, onOpen, onDismiss }: {
  suggestion: SuggestionView;
  pending: boolean;
  onOpen: (suggestion: SuggestionView) => void;
  onDismiss: (suggestion: SuggestionView) => void;
}) {
  const proposal = suggestion.proposal;
  return <article className="card suggestion-card">
    <div className="card-title"><div><h3>{proposal.name}</h3><span className={`status ${suggestion.status === "suggested" ? "warning" : suggestion.status === "accepted" ? "active" : "inactive"}`}>{suggestion.status}</span></div><small>{suggestion.kind === "descriptor" ? "Descriptor" : "Metric definition"}</small></div>
    <ProposalDetails suggestion={suggestion} />
    <p className="muted">Grounded when created in {suggestion.evidenceSampleIds.length} samples · {suggestion.evidenceAvailable ? "preview evidence is available" : "preview evidence is unavailable (expired or deleted)"} · {suggestion.model} · prompt {suggestion.promptVersion}</p>
    {suggestion.status === "suggested" ? <div className="actions"><button type="button" className="primary" disabled={pending} onClick={() => onOpen(suggestion)}>Open editable draft</button><button type="button" className="secondary" disabled={pending} onClick={() => onDismiss(suggestion)}>Dismiss…</button></div> : <p className="muted">{suggestion.status === "accepted" ? "Accepted after a normal authoring save." : "Dismissed permanently for this equivalent proposal."}</p>}
  </article>;
}

export function SuggestionPanel({ canRead, canWrite, refreshToken, onOpen }: {
  canRead: boolean;
  canWrite: boolean;
  refreshToken: number;
  onOpen: (suggestion: SuggestionView) => void;
}) {
  const [suggestions, setSuggestions] = useState<SuggestionView[]>([]);
  const [filter, setFilter] = useState<"all" | SuggestionView["status"]>("suggested");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!canRead) return;
    try {
      const result = await api<{ suggestions: SuggestionView[] }>("/api/control/suggestions");
      setSuggestions(result.suggestions); setMessage(null);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load suggestions."); }
  }, [canRead]);

  useEffect(() => {
    if (!canRead) return;
    let active = true;
    void api<{ suggestions: SuggestionView[] }>("/api/control/suggestions")
      .then((result) => { if (active) { setSuggestions(result.suggestions); setMessage(null); } })
      .catch((error) => { if (active) setMessage(error instanceof Error ? error.message : "Could not load suggestions."); });
    return () => { active = false; };
  }, [canRead, refreshToken]);

  async function dismiss(suggestion: SuggestionView) {
    if (!canWrite || !window.confirm(`Dismiss “${suggestion.proposal.name}”? Equivalent recommendations will remain suppressed on future runs.`)) return;
    setPendingId(suggestion.id); setMessage(null);
    try {
      await api(`/api/control/suggestions/${suggestion.id}/dismiss`, { method: "POST" });
      setMessage("Suggestion dismissed permanently.");
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not dismiss suggestion."); }
    finally { setPendingId(null); }
  }

  const counts = suggestionCounts(suggestions);
  const shown = filter === "all" ? suggestions : suggestions.filter(({ status }) => status === filter);
  return <section className="workspace" aria-labelledby="suggestions-heading">
    <div className="section-heading"><div><p className="eyebrow">Grounded assistance</p><h2 id="suggestions-heading">Suggestions</h2></div><span className="count">{counts.suggested}</span></div>
    <p className="lede">Model proposals are grounded against retained samples. Opening one only prefills the normal editor; it never changes collection until you review and save.</p>
    {!canRead ? <p className="blocked-notice">This session cannot read recommendations.</p> : <>
      <div className="suggestion-counts" aria-label="Suggestion counts"><button type="button" aria-pressed={filter === "suggested"} onClick={() => setFilter("suggested")}>{counts.suggested} pending</button><button type="button" aria-pressed={filter === "accepted"} onClick={() => setFilter("accepted")}>{counts.accepted} accepted</button><button type="button" aria-pressed={filter === "dismissed"} onClick={() => setFilter("dismissed")}>{counts.dismissed} dismissed</button><button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>{suggestions.length} all</button></div>
      {message ? <p className="notice" role="status">{message}</p> : null}
      <div className="card-list suggestion-list">{shown.length ? shown.map((suggestion) => <SuggestionCard key={suggestion.id} suggestion={suggestion} pending={pendingId === suggestion.id} onOpen={onOpen} onDismiss={(item) => void dismiss(item)} />) : <p className="empty">No {filter === "all" ? "" : `${filter} `}suggestions.</p>}</div>
    </>}
  </section>;
}
