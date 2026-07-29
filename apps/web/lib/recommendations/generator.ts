import { groundProposal } from "./grounding";
import type { RecommendationContext, RecommendationProvider, RecommendationProposal } from "./types";

/** Provider-fakeable seam. Deterministic grounding is mandatory after every provider call. */
export async function generateGroundedProposals(
  provider: RecommendationProvider,
  kind: "descriptor" | "definition",
  context: RecommendationContext,
  signal = new AbortController().signal,
): Promise<{ proposals: RecommendationProposal[]; provider: string; model: string; requestId?: string }> {
  if (context.samples.length === 0) return { proposals: [], provider: "none", model: "none" };
  const result = await provider.generate(kind, context, signal);
  return {
    ...result,
    proposals: result.proposals
      .filter((proposal) => proposal.kind === kind)
      .map((proposal) => groundProposal(proposal, context.samples))
      .filter((proposal): proposal is RecommendationProposal => proposal !== null),
  };
}
