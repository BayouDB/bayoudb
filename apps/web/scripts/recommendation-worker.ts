import { runRecommendationWorker } from "../lib/recommendations/runner";

runRecommendationWorker().catch((error: unknown) => {
  // Never print provider bodies or payload-bearing errors. The runner normalizes job errors.
  console.error("recommendation worker stopped", error instanceof Error ? error.name : "unknown_error");
  process.exitCode = 1;
});
