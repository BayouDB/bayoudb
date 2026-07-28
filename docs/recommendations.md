# Recommendation worker operations

AI recommendations run outside the Next.js request process. Sampling and AI consent are separate and default off; no retained payload is sent unless both are enabled for that scope.

## Deploy and run

Deploy in this order:

1. Apply Postgres migrations.
2. Deploy the Node-hosted Next.js control plane.
3. Start the recommendation worker.

```sh
cd apps/web
bun run db:migrate
bun run worker:recommendations
```

The worker uses the **Node runtime**. Bun 1.3.14 remains the package manager and test runner; never use `bun --bun` for Next.js or the worker.

Required configuration:

- `DATABASE_URL`
- `CLICKHOUSE_URL` or the documented ClickHouse host/database/user/password settings
- `OPENROUTER_API_KEY`
- `BAYOU_AI_DAILY_CALL_LIMIT` (default 100 calls per UTC day)
- `BAYOU_AI_DAILY_INPUT_BYTE_LIMIT` (default 25 MiB per UTC day)

Keep the OpenRouter key in the deployment secret manager and expose it only to the worker. Rotate it by installing the new key, restarting workers, confirming successful calls, and revoking the old key.

## Capacity, retry, and privacy contract

Each worker process permits at most **two concurrent provider calls**. Fleet concurrency is therefore `2 × worker replicas`; daily budgets are deployment-wide in Postgres, not per replica. Each actual call atomically reserves one call and its selected input bytes after the final lease and consent fence. The reservation commits in a separate short transaction before egress, so provider latency does not hold the singleton usage-row lock and a worker crash cannot roll back an already-dispatched call. A crash after reservation but before dispatch may conservatively over-count.

Timeout, HTTP 429, and provider 5xx failures receive at most one durable provider retry. Each retry reserves budget independently. Permanent 4xx/provider failures, missing provider configuration, budget exhaustion, and lease loss do not churn through provider retries. SDK retries are disabled (`maxRetries: 0`).

Running jobs heartbeat a lease. A crashed worker stops heartbeating and another worker reclaims the expired job with `FOR UPDATE SKIP LOCKED`; ownership is fenced immediately before egress. Stopping sampling or AI consent prevents future dispatches but cannot retract prior provider processing. A disable that wins the final row lock causes neither egress nor budget usage.

OpenRouter routing must request zero data retention and deny data collection. Routing failure is fail-closed. Do not log payloads, prompts, provider response bodies, generated proposals, credentials, or payload-bearing errors. Only payload-free request IDs, classifications, counts, byte totals, and timing may be recorded.

## Queue health

Run these read-only checks against Postgres:

```sql
-- Oldest ready queued work. Alert when age exceeds 15 minutes.
SELECT count(*) AS ready_jobs,
       max(now() - available_at) AS oldest_ready_age
FROM recommendation_jobs
WHERE status = 'queued' AND available_at <= now();

-- Expired running leases. Alert on any row older than two lease periods (2 minutes).
SELECT id, scope_key, lease_owner, lease_expires_at, attempts
FROM recommendation_jobs
WHERE status = 'running' AND lease_expires_at < now()
ORDER BY lease_expires_at;

-- Terminal failures. Alert on any new row; group by payload-free classification.
SELECT last_error_kind, count(*) AS jobs, min(completed_at) AS oldest
FROM recommendation_jobs
WHERE status = 'failed'
GROUP BY last_error_kind
ORDER BY jobs DESC;

-- UTC daily budget usage. Warn at 80%, page at 95% when traffic is expected.
SELECT day_utc, calls, input_bytes, updated_at
FROM recommendation_usage_daily
ORDER BY day_utc DESC
LIMIT 7;
```

Also alert when the worker process is absent, queued age grows for two checks, or expired leases remain after a healthy worker has run for two minutes.

## Recovery

1. Confirm Postgres, ClickHouse, and OpenRouter connectivity without printing credentials or bodies.
2. Confirm sampling and AI consent remain enabled for the affected scope.
3. Restart one worker. Expired leases are reclaimed automatically; do not delete running jobs.
4. Inspect `last_error_kind` and daily usage. Raise a budget only after an explicit cost decision.
5. For a terminal job whose cause is corrected, prefer creating a new normal trigger (consent toggle, periodic trigger, or new shape). If emergency replay is required, stop all workers first, record the affected IDs, reset only those failed rows to `queued` with `attempts = 0`, `available_at = now()`, and cleared lease/error/completion columns, then restart one worker and verify before restoring fleet size.

Never reopen a terminal suggestion or mutate proposal/audit columns; migration `0008_guard_suggestion_lifecycle.sql` rejects both.
