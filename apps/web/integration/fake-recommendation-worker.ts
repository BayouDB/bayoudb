import { queryRecommendationCorpus } from "../lib/clickhouse/recommendation-corpus";
import { getDb } from "../lib/db/client";
import { runOneRecommendationJobUsing } from "../lib/recommendations/runner";
import { scheduleRecommendationTriggersUsing } from "../lib/recommendations/scheduler";
import type { RecommendationProvider } from "../lib/recommendations/types";

const proposals = JSON.parse(Buffer.from(process.env.BAYOU_FAKE_PROPOSALS_BASE64 ?? "W10=", "base64").toString("utf8"));
const forbiddenSecret = process.env.BAYOU_FAKE_FORBIDDEN_SECRET ?? "";
let calls = 0;
const corpusReader = async (...args: Parameters<typeof queryRecommendationCorpus>) => {
  try {
    return await queryRecommendationCorpus(...args);
  } catch (error) {
    console.error(`corpus_error:${error instanceof Error ? error.message : "unknown"}`);
    throw error;
  }
};

const provider: RecommendationProvider = {
  async generate(_kind, context) {
    calls += 1;
    if (forbiddenSecret && JSON.stringify(context).includes(forbiddenSecret)) throw new Error("deployment_secret_reached_provider");
    if (process.env.BAYOU_FAKE_PROVIDER_FAIL === "true") throw new Error("fake_provider_failure");
    return { proposals, provider: "ci-fake", model: "deterministic-v1", requestId: `fake-${calls}` };
  },
};

async function main(): Promise<void> {
  const database = getDb();
  if (process.env.BAYOU_FAKE_SCHEDULE === "true") {
    await scheduleRecommendationTriggersUsing(database, corpusReader, new Date(process.env.BAYOU_FAKE_NOW ?? Date.now()));
  }
  let worked = 0;
  for (let index = 0; index < Number(process.env.BAYOU_FAKE_MAX_JOBS ?? "1"); index += 1) {
    if (!await runOneRecommendationJobUsing(database, provider, corpusReader, `ci-fake:${process.pid}`)) break;
    worked += 1;
  }
  console.log(JSON.stringify({ worked, calls }));
  process.exit(0);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "fake_worker_failed");
  process.exitCode = 1;
});
