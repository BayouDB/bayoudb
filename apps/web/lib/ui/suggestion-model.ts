import type { DescriptorSelector, TimestampEncoding } from "../db/metadata-types";
import type { DefinitionDraftModel, DescriptorDraft } from "./authoring-model";

export type SuggestionStatus = "suggested" | "accepted" | "dismissed";

export type DescriptorSuggestionProposal = {
  kind: "descriptor";
  name: string;
  selectors: DescriptorSelector[];
};

export type DefinitionSuggestionProposal = {
  kind: "definition";
  name: string;
  valuePath: string;
  valueType: "numeric" | "string";
  labels: { name: string; path: string }[];
  timestamp?: { path: string; encoding: TimestampEncoding };
};

export type SuggestionProposal = DescriptorSuggestionProposal | DefinitionSuggestionProposal;

export type SuggestionView = {
  id: string;
  kind: "descriptor" | "definition";
  scopeKey: string;
  descriptorId: string | null;
  proposal: SuggestionProposal;
  evidenceSampleIds: string[];
  evidenceShapeHash: string;
  evidenceAvailable: boolean;
  evidenceStatus: "available" | "unavailable";
  provider: string;
  model: string;
  promptVersion: string;
  status: SuggestionStatus;
  createdAt: string;
  acceptedAt: string | null;
  dismissedAt: string | null;
};

export type DescriptorSuggestionDraft = { suggestionId: string; draft: DescriptorDraft };
export type DefinitionSuggestionDraft = { suggestionId: string; draft: DefinitionDraftModel };

export function descriptorDraftFromSuggestion(suggestion: SuggestionView): DescriptorSuggestionDraft | null {
  if (suggestion.status !== "suggested" || suggestion.proposal.kind !== "descriptor") return null;
  return {
    suggestionId: suggestion.id,
    draft: {
      name: suggestion.proposal.name,
      selectors: structuredClone(suggestion.proposal.selectors),
      // Matches the descriptor form's own default. Descriptor evidence is about
      // event identity, not timestamps, so a suggestion never proposes one.
      timestampSource: { kind: "wallClock" },
    },
  };
}

export function definitionDraftFromSuggestion(
  suggestion: SuggestionView,
  namespaceId: string,
): DefinitionSuggestionDraft | null {
  if (suggestion.status !== "suggested" || suggestion.proposal.kind !== "definition" || !suggestion.descriptorId) return null;
  const timestamp = suggestion.proposal.timestamp;
  // The association is deliberately unbound. A definition suggestion is scoped
  // to a whole descriptor and its evidence corpus spans that descriptor's key
  // combinations, so no single combination is the one it is "about"; binding
  // one would narrow the metric on evidence the proposal does not carry. The
  // operator picks the values in the wizard's Instance step, where the catalog
  // shows what was actually observed.
  return {
    suggestionId: suggestion.id,
    draft: {
      namespaceId,
      name: suggestion.proposal.name,
      description: "",
      enabled: true,
      descriptors: [{ descriptorId: suggestion.descriptorId }],
      valueExpression: suggestion.proposal.valuePath,
      filterExpression: "",
      valueType: suggestion.proposal.valueType,
      granularitySeconds: "30",
      rowSource: { kind: "event" },
      labels: structuredClone(suggestion.proposal.labels).map((label) => ({ ...label, source: "event" as const })),
      // A proposed timestamp opens as an explicit override, because the
      // suggestion is asserting this field specifically. Without one the draft
      // opens inheriting, so the descriptor's default applies rather than
      // arrival time being silently pinned onto the metric.
      timestampSource: timestamp ? {
        kind: "field",
        path: timestamp.path,
        encoding: timestamp.encoding,
        onFailure: "wallClockFallback",
      } : null,
    },
  };
}

export function suggestionCounts(suggestions: readonly SuggestionView[]) {
  return suggestions.reduce((counts, suggestion) => {
    counts[suggestion.status] += 1;
    return counts;
  }, { suggested: 0, accepted: 0, dismissed: 0 });
}
