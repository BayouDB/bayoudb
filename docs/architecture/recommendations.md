# Recommendation design

## AI-Assisted Recommendations

A frontend feature that turns [samples](events.md#event-sampling) into suggested descriptors and metric definitions. It exists because a fresh BayouDB is otherwise a blank page: the user has events flowing in and no idea what is worth extracting from them.

Two cases, which map onto the two kinds of sample we collect:

- **Descriptors, when none exist.** Drawn from *unmatched* samples — events that resolved to zero descriptors. "These payloads consistently carry `eventName` and `appName`; that pair looks like an identity." This is the cold-start case and the highest-value moment for the feature.
- **Metric definitions, for a descriptor that exists.** Drawn from that descriptor's samples. "`$.duration_ms` is numeric and varies widely — a good VALUE. `$.platform` has four distinct values across 200 samples — a good LABEL, not a value."

### Async and Precomputed, Stored in Postgres

Recommended over generating on demand, for four reasons:

- **Latency.** Model calls take seconds. Precomputed suggestions render instantly; on-demand puts a spinner in the middle of the authoring flow.
- **Cost.** One job per descriptor per interval, not one call per page view. Like sampling, spend scales with **descriptor cardinality**, not traffic or usage.
- **Suggestions need state.** A user dismissing a suggestion must be durable — re-proposing something already rejected is the fastest way to make the feature feel broken. That requires storage regardless.
- **Proactive surfacing.** Precomputed means the UI can show "3 suggestions for this descriptor" without the user asking.

Suggestions live in Postgres with a status: `suggested` → `accepted` | `dismissed`.

**Triggers.** On descriptor creation; periodically thereafter; and on **payload shape drift** — hash the set of JSON paths seen in samples, and re-run when previously unseen paths appear. Drift is the interesting one: it catches a producer adding a field that nobody thought to extract yet.

### Grounding

Two properties keep this trustworthy rather than a novelty:

- **Validate proposed paths against real samples before showing them.** Any suggested path that does not resolve in an actual stored payload is discarded programmatically. Cheap deterministic filter, removes an entire class of plausible-looking but nonexistent field suggestions.
- **Suggestions are always drafts, never auto-applied.** Accepting one opens the normal authoring UI pre-filled, where the existing Zen preview runs it against real samples and shows exactly what would be extracted before anything is saved.

**Recommendation proposals remain scalar.** A definition proposal materializes `rowSource: { kind: "event" }` and event-scoped labels only. Acceptance requires the saved draft to remain event-scoped with every label sourced from the event, then projects labels to the existing unscoped `{name,path}` fingerprint shape. Array row sources and item-scoped labels cannot accidentally accept a scalar recommendation.

That second point is the reason this composes well: the model proposes, and the **deterministic preview the user already trusts** is what verifies. A bad suggestion is visibly bad before it is ever committed, so the failure mode is a wasted click rather than a silently wrong metric.

### Provider

Use a framework that keeps the provider swappable — Vercel AI SDK or equivalent — rather than coding against one vendor's client. **Targeting OpenRouter initially**, which adds a second layer of portability across models behind one API.

The reason to care: this feature's quality depends on model capability that is still moving fast, and the cost profile differs by an order of magnitude across providers. Neither is a decision worth welding shut now.

#### Phase 7 operating contract

**Context is bounded and never silently truncated.** The server inspects at most the newest 32 eligible, non-expired samples from the preceding 24 hours, then a recommendation request uses at most 20 of them and at most 256 KiB of original UTF-8 payload text in total. Selection is deterministic within that bounded candidate corpus: newest sample for each distinct canonical shape first, then remaining samples newest-first, with `sample_id` as the tie-breaker. A payload that cannot fit whole is skipped; the model is told the selected and available counts. No excerpt is represented as a complete sample, and grounding only uses the exact samples disclosed. At least two usable samples are required.

**Canonical shape is deterministic and deliberately narrower than JSON.** Recursively collect object-only dotted paths to scalar leaves, tagging each with `null`, `boolean`, `number`, or `string`; sort the UTF-8 `path:type` entries and SHA-256 hash their length-prefixed UTF-8 encoding. Arrays and object containers are not paths. Keys containing `.` and array contents are omitted because BayouDB's static-path language cannot address them. A scalar type change therefore changes shape. A scope baseline is committed only after a successful grounded run; drift means the aggregate corpus hash differs from that committed baseline. Shape drift describes retained evidence, not all traffic.

**Provider port and limits.** Recommendation generation depends on a Bayou-owned provider interface. The initial adapter uses Vercel AI SDK with OpenRouter's OpenAI-compatible endpoint, model `openai/gpt-4.1-mini`, temperature 0, structured JSON schema output, a 30-second timeout, no hidden SDK retry, 4,096 output tokens, 20 samples/256 KiB input, two concurrent calls per worker, and deployment-level daily call and input-byte ceilings. Retryable timeout/429/5xx failures return to the durable queue for at most one provider retry, so every actual request reserves the daily call and input-byte budget independently. Each reservation commits in its own short transaction before egress; provider latency never holds the singleton usage-row lock, and a worker crash cannot roll back an already-dispatched call (a crash before dispatch may conservatively over-count, never under-count). Model and prompt versions are recorded with each proposal. Provider request IDs and payload-free outcome/cost counters may be logged; payloads, prompts, provider response bodies, credentials, and generated proposal bodies may not appear in logs, errors, or traces. `OPENROUTER_API_KEY` is server/worker-only. Requests require providers that honor OpenRouter zero-data-retention/data-collection-deny routing; a request fails closed when that routing is unavailable.

**Durable, retry-safe work.** Postgres owns a queue claimed with `FOR UPDATE SKIP LOCKED`, expiring heartbeated leases, immediate pre-egress ownership fencing, bounded attempts, exponential backoff, and terminal failure metadata without payloads. Trigger deduplication keys make descriptor-created, periodic scope/window, and shape-hash jobs idempotent. Descriptor creation enqueues in the same transaction. One separately runnable Node worker owns execution and periodic schedule insertion; a singleton schedule-row claim prevents replica-duplicate corpus scans, and request handlers and in-process timers do not execute model calls. A crashed lease is reclaimable. Re-runs can insert only a new canonical suggestion fingerprint.

**Suggestion identity and lifecycle.** A suggestion has kind (`descriptor` or `definition`), target scope, immutable versioned proposal JSON, evidence sample IDs and shape hash, provider/model/prompt versions, canonical SHA-256 fingerprint, and audit timestamps. Allowed transitions are `suggested → accepted` or `suggested → dismissed`; a Postgres trigger makes proposal/audit columns immutable and terminal states never reopen. `accepted` means the proposal was successfully persisted through the normal descriptor/definition save path, not merely viewed. Opening a suggestion as a draft has no side effect. The fingerprint is computed from the kind, target scope, and canonical semantic proposal (ignoring display prose and model ordering). A unique scope/fingerprint record makes a dismissal permanent across runs while allowing materially changed proposals.

**Grounding rules.** The model proposes structured static paths and tagged scalar values, never free-form Zen. Every proposed path must normalize under BayouDB's object-only dotted syntax and resolve with a compatible scalar type in at least two disclosed evidence samples. Descriptor selector values must match exactly, with no coercion, in at least two samples and at least 60% of the disclosed corpus; an already equivalent active descriptor suppresses the proposal. Definition value paths require numeric or string scalars in at least 60% of evidence, labels require supported scalars in at least 60%, and timestamp paths must validate their proposed encoding in at least 60%. Generated filters are not accepted in Phase 7 because arbitrary Zen cannot be deterministically grounded; suggested definitions start with no filter. Evidence may expire after creation; suggestion metadata remains, but opening shows that preview evidence is unavailable rather than pretending it was retained.

### Privacy

Sending raw sampled payloads to a model is a larger step than [retaining them](events.md#retention--opt-in) — payloads leave the system boundary entirely.

**Phase 7 requires separate AI consent, default off.** Deployment-level unmatched AI use and per-descriptor AI use are independent settings and require `ai_settings:write`; recommendation reads and lifecycle changes require `suggestions:read` and `suggestions:write`. Enabling presents and records this disclosure: selected raw sampled payloads (which may contain credentials, personal data, or any producer field), scope identity, and no deployment secrets are sent to OpenRouter and a routed model provider for recommendation generation; disabling stops future sends but cannot retract prior third-party processing. Sampling opt-in does not imply AI consent. Provider/model retention terms and the required zero-data-retention routing are shown with the disclosure. No model call is possible unless both retained sampling and the corresponding AI setting are enabled.

### Later: Surfacing Interesting Data

Beyond authoring, the same machinery could flag things worth a human's attention: a label whose cardinality is exploding, a metric that silently stopped receiving data, a descriptor suddenly matching far more or less traffic than usual. Distinct from the suggestion engine and larger in scope — noted here so the sampling and job infrastructure is not designed in a way that precludes it.

