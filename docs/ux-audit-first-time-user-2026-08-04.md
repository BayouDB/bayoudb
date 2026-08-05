# BayouDB first-time user UX audit

Date: 2026-08-04  
Environment: local `just demo`, BayouDB control plane at `127.0.0.1:3000`, Grafana 12.4.6 at `localhost:3001`  
Perspective: data-oriented first-time user who expects to learn by doing, not by reading product documentation

## Executive summary

BayouDB has a good core authoring model, but the product journey is not yet continuous. The descriptor and metric wizards are mostly thoughtful and explain consequences in plain language. The surrounding onboarding leaves the user to infer several critical steps: how to get a real event into the system, why data has not appeared yet, why a metric needs events sent *after* it is created, and how to move from BayouDB to Grafana.

The highest-impact problems are:

1. The built-in Query page reported **No queryable metrics** even though two active metrics and one equation were visible in the catalog, had stored data, and were immediately queryable through the Grafana datasource.
2. Creating a metric or equation returns to the previously selected catalog item, not the item just created. This makes a successful save look ambiguous and forces the user to find their new item manually.
3. The first-event flow requires leaving the UI and running cURL. The provided example is generic and can fail to match the descriptor the user just created.
4. There is no clear propagation/backfill explanation in the moment it matters. Events sent before a metric exists do not populate it; the UI does not guide the user to send another event after publishing.
5. Grafana works well once reached, but BayouDB provides no obvious in-product bridge to it. A new user must know that Grafana exists, open another URL, log in again, and discover Explore or the provisioned dashboard.

Overall: the core product feels capable, but the first-use experience feels like several good tools placed next to one another rather than one guided workflow.

## Journey tested

I completed this path without consulting product documentation during the interaction:

1. Signed into BayouDB with the demo administrator credentials.
2. Reviewed the Overview and its onboarding checklist.
3. Created a descriptor from fallback JSON because no unclassified retained event was available.
4. Defined exact identity rules for `eventName` and `appName`.
5. Configured an event timestamp and enabled retained samples.
6. Generated an ingestion key.
7. Sent matching checkout events to the ingest endpoint.
8. Created a numeric `Checkout amount` metric with `currency` and `region` labels.
9. Sent another event batch after the metric became active.
10. Attempted to use BayouDB's Query page.
11. Created and previewed a `Checkout amount in hundreds` equation.
12. Logged into Grafana, found the demo dashboard, used Explore, queried the new metric, grouped it by region, and queried the equation.

Test artifacts left in the local demo database:

- Descriptor: `Checkout completed events`
- Metric: `Checkout amount`
- Equation: `Checkout amount in hundreds`
- Ingestion key: `UX audit checkout`

## What works well

These patterns should be preserved and reused elsewhere:

- The left navigation is understandable. **Observe / Shape / Operate** is a useful mental model.
- The Overview presents product state and next steps together. That is the right landing-page structure.
- The descriptor wizard uses consequence-oriented language. `Require "checkout.completed"` plus `The field must have this exact type and value` is much clearer than exposing selector syntax.
- The descriptor's live summary—`Matches when eventName is exactly ...`—provides excellent reassurance before saving.
- The descriptor review step shows name, retention, timestamp behavior, and the example payload in one place.
- Metric extraction is grounded in a real retained payload, and valid paths show the observed type and value immediately.
- Label display names are derived automatically from their paths.
- The metric preview clearly shows the extracted value and labels before save.
- Equation input aliases are generated automatically and remain editable.
- Equation alignment preview shows actual rows rather than only describing abstract join behavior.
- Equation review is unusually strong: it restates the calculation in plain language, lists pinned versions, and retains preview evidence.
- The Grafana metric picker is excellent. Options include type, version, value type, bucket, dimensions, and description.
- The Grafana editor chooses a sensible default aggregate and runs automatically after metric selection.
- Grafana's group-by buttons are discoverable and produce understandable series names.
- Equations are presented as first-class choices in the same Grafana metric selector, with formula, unit, granularity, and dimensions visible.

## Critical and high-priority findings

### P0 — BayouDB Query page can contradict the rest of the product

Observed:

- The Metrics catalog showed two enabled metrics and one current equation.
- `Checkout amount` showed `Data received`, a latest bucket, and three stored rows.
- The metric detail preview rendered data.
- Grafana Explore immediately queried both `Checkout amount` and `Checkout amount in hundreds`.
- BayouDB's Query page showed `0 metrics`, `0 series`, `No queryable metrics`, and `Create a metric definition before querying aggregate data.`
- Reloading the page after propagation did not fix it.

Why this is severe:

This is not merely a confusing empty state; it directly asserts that the user's successful work does not exist. A new user will likely recreate metrics, distrust ingestion, or stop.

Recommendation:

- Treat metadata loading failures separately from an actually empty catalog.
- Show a visible error with a retry action when metadata cannot load.
- Never render `Create a metric definition` when the catalog already contains enabled definitions.
- Add an automated browser journey that creates a metric, ingests a point, opens `/query`, and asserts that the metric is selectable.
- Include a compact diagnostics link with namespace, metadata request status, and last refresh time.

### P1 — Post-create navigation selects the wrong item

Observed after both metric creation and equation publication:

- Save succeeded and the new item appeared in the catalog list.
- The detail pane remained on the item that had been selected before authoring.
- The URL's `selected` parameter also referenced the old item.
- The sidebar metric count remained stale until a later refresh.

Why it hurts:

The user expects the save action to land on the saved object. Instead, the UI visually emphasizes an unrelated object and provides no prominent success confirmation tied to the new one.

Recommendation:

- Redirect to `/metrics?namespace=...&selected=<new-id>` after successful create/publish.
- Optimistically update the sidebar count or invalidate the shared navigation data immediately.
- Put a short success banner above the new detail: `Checkout amount created and active` with `Query it` and `Send a test event` actions.

### P1 — The first-event flow breaks the in-product journey

Observed:

- A new descriptor could only be created from fallback JSON because unclaimed traffic was off and no retained unclassified events existed.
- The ingestion-key page provided a cURL command but no editable in-product event sender.
- The canned cURL used `appName: "storefront"`, while the descriptor just created required `appName: "web"`.
- A user copying the provided command would successfully ingest an event that does not match the descriptor they are trying to test.

Recommendation:

- Add a **Send test event** drawer in BayouDB with an editable JSON payload and selected key.
- Seed it from the descriptor's grounding payload when entered from descriptor or metric authoring.
- Show the result in product language: `Accepted`, `Matched descriptor`, `Metric rows created`, and `Engine has not loaded this definition yet` where applicable.
- If terminal cURL remains available, generate it from the currently selected descriptor/sample rather than a global unrelated example.
- Add direct actions from descriptor success: `Send matching event` and `Create metric`.

### P1 — The UI does not teach the no-backfill boundary at the right moment

Observed:

- Events sent after descriptor creation supplied retained samples.
- Those events did not produce rows for the metric created later.
- A second event batch sent after the metric became active produced three rows.
- The authoring and success screens did not explicitly tell the user to send a new event after publishing.

Recommendation:

- On metric success, say: `This metric starts collecting from new matching events. Earlier retained samples are for authoring only and are not backfilled.`
- Provide `Send a test event` beside that explanation.
- In an empty metric preview, distinguish these states:
  - no matching events since activation;
  - definition is still propagating to the engine;
  - events matched the descriptor but extraction failed;
  - points exist outside the selected time range.

### P1 — No clear BayouDB-to-Grafana bridge

Observed:

- BayouDB did not present a visible `Open in Grafana` action from the metric, equation, query, or Overview screens.
- Grafana required a second login and showed its generic welcome page first.
- The user had to know to open Dashboards or Explore.
- Once in Explore, the provisioned BayouDB datasource was already selected and worked well.

Recommendation:

- Add `Open in Grafana Explore` on metric and equation details, preconfigured with namespace and selected item.
- Add `Open demo dashboard` on Overview when the local/demo integration is detected.
- Consider provisioning Grafana to land on the BayouDB dashboard rather than generic Grafana Home in demo mode.
- Explain once that BayouDB defines metrics and Grafana visualizes them; currently that product boundary is implicit.

## Medium-priority findings

### P2 — Descriptor entry state is a dead end without context

The first descriptor screen said `No unclassified events retained` and exposed `Advanced: fallback event JSON`. It did not offer a direct way to enable unclaimed traffic, generate a key, send an event, or explain why traffic was unavailable.

Improvements:

- Replace the dead end with a three-action empty state:
  - `Send a sample event` (recommended)
  - `Enable unclaimed traffic discovery`
  - `Paste an example JSON`
- Do not label the only currently viable path `Advanced`. Pasting JSON is a reasonable first-run action.
- Explain the privacy tradeoff next to discovery, not in a distant settings screen.

### P2 — Descriptor selection and retention are not connected enough

The wizard defaults retention off while metric authoring depends on retained samples. The copy mentions this, but the consequence is easy to miss. Enabling retention then silently produced a fixed `168 hours` in review without presenting a duration choice in the retention step.

Improvements:

- Default retention on for first-run/demo descriptors, with a visible duration.
- Show the duration control on the retention step.
- Use consequence copy: `Keep samples for 7 days so you can build and test metrics from real payloads.`
- If retention remains off, warn: `You will need to paste JSON manually to create metrics for this descriptor.`

### P2 — Timestamp setup makes the safer choice look smarter than the user's data

The sample contained a valid `timestamp` field, but the wizard still labeled Arrival time as `Recommended` and did not suggest the observed timestamp automatically.

Improvements:

- Detect likely timestamp fields and offer `Use timestamp (observed ISO 8601)` as the recommended choice.
- Explain the tradeoff in user language: event time preserves when it happened; arrival time preserves when BayouDB received it.
- Keep parse-failure behavior, but rename `Use arrival time` to `Fall back to arrival time` consistently.

### P2 — Technical language leaks into a beginner-oriented flow

Examples observed:

- `Preview and commit use the same server-side Zen evaluator.`
- `Zen expression is being checked.`
- `Definition wire contract.`
- Equation validation: `does not use configured slot 0`.
- Equation concepts: `driver`, `Primary label`, `pinned source versions`, and `shapes rows`.

These terms are meaningful internally but force the user to translate implementation details into intent.

Improvements:

- Replace `Zen expression is valid` with `Path returns a number` or `Filter works for this sample`.
- Move evaluator and wire-contract details into a clearly technical disclosure.
- Replace `does not use configured slot 0` with `Formula must use checkout_amount`.
- Pick one term for the row-shaping input, e.g. `Base metric`, and define it inline: `The base metric decides which buckets and label combinations appear.`
- Replace `Primary label` with `result dimension` or `keep this label in the result`.

### P2 — Equation alignment is powerful but cognitively expensive

The four-step equation wizard is logically sound, but Align asks users to understand row shape, rolled-up labels, result dimensions, and matching before they have seen a concrete equation result.

Improvements:

- Start with a default alignment based on same-named labels.
- Show a one-sentence generated explanation before controls: `Each currency + region row from checkout_amount becomes one output row.`
- For a one-input equation, collapse Align into Review by default; there is no cross-input join to resolve.
- Keep the detailed alignment table for multi-input equations or an advanced mode.

### P2 — Formula autocomplete can visually block the preview action

Typing `checkout_amount / 100` left the autocomplete list open. The visible `Run preview` control behind it could not be clicked until the list was dismissed with Escape.

Improvements:

- Close suggestions when the expression is valid and focus leaves the field.
- Ensure clicking elsewhere dismisses the popup and completes the intended click.
- Put a small inline preview value beside the formula so users receive feedback without moving to another control.

### P2 — Preview timestamps are inconsistent and occasionally too technical

Metric extraction preview displayed epoch seconds (`1785895140 via field`) rather than a readable timestamp, while other areas used ISO timestamps and Grafana used localized dates.

Improvements:

- Show a human-readable timestamp first, with epoch available only in technical details.
- Label local vs UTC consistently.
- Use the same time representation across metric preview, equation preview, Query, and detail pages.

### P2 — Metrics/equations catalog filter state is visually ambiguous

The catalog's `Metrics` and `Equations` controls both appeared pressed. It is not obvious whether these are tabs, inclusive filters, or a segmented control. The heading remains `Metrics` even when equations are included.

Improvements:

- Label the section `Metric catalog` or `Metrics & equations`.
- Use checkboxes or filter chips when both types can be included simultaneously.
- If they are tabs, only one should be selected.
- Show separate counts on the controls: `Metrics 2`, `Equations 1`.

### P2 — Metric preview exposes an internal-looking series identifier

Immediately after creation, the metric detail chart included a legend-like identifier shaped like a version UUID plus encoded query state (`<uuid>:{}:a:sum`). This is visually noisy and feels like a leaking implementation detail.

Improvements:

- Render a friendly series name such as `sum · global` or `Checkout amount`.
- Reserve IDs for a diagnostics disclosure.

## Visual and interaction polish

### Control plane

- The dark visual system is coherent, restrained, and appropriately dense for a data tool.
- The Overview's cards and split onboarding panel scan well.
- The content area is very wide; long wizards can feel sparse while tables feel cramped. Use a narrower authoring column with the grounding payload in a sticky side panel.
- Small muted text is used heavily. Several explanations and statuses are low contrast and easy to skip even though they contain essential behavior.
- The demo exposes the Next.js development-tools button and transient `Compiling...` UI. Acceptable in development, but it distracts during product evaluation and can obscure navigation feedback.
- Navigation transitions sometimes left the prior page visible while the destination compiled. Add a content-level progress indicator or skeleton tied to the destination, not only the development overlay.
- Success messages are too easy to miss. Descriptor creation transitioned into an edit-like page at the same time the URL changed, and the success text was embedded in the form rather than presented as a clear completion state.
- Destructive actions (`Disable`, `Delete...`) sit close to routine `Edit` controls in detail headers. Give destructive actions lower visual prominence or move them into an overflow menu.

### Grafana integration

- The BayouDB datasource editor is more polished than expected and largely self-explanatory.
- The metric selector's rich descriptions are valuable but visually dense. Keep the metadata, but structure it into a stronger two-line layout with type/version badges.
- The function editor initially shows `sum()` and hides group-by controls behind clicking the function chip. Add a visible `Group by` affordance after selection, because dimensions are a primary task.
- The generated summary (`sum(region) "Checkout amount" v1 every 30s`) is useful and should remain.
- Equation queries are especially clean: they remove the aggregate-function decision and show formula, unit, status, and dimensions directly.
- Grafana's generic home/tutorial content overwhelms the local demo context. Provisioning a BayouDB-focused home/dashboard would make the combined product feel intentional.

## Recommended first-run redesign

The smallest coherent improvement is a guided, state-aware path rather than more documentation.

1. **Connect data**
   - Generate or select an ingestion key.
   - Provide an editable sample event sender inside BayouDB.
   - Confirm receipt and show the observed event shape.

2. **Describe the event**
   - Launch descriptor creation with that observed event already selected.
   - Suggest likely identity fields and timestamp.
   - Default sample retention on for seven days in onboarding.

3. **Create a metric**
   - Continue directly from descriptor success.
   - Ground extraction in the retained payload.
   - Preview value and labels.

4. **Verify live collection**
   - Prompt the user to send one new event after publishing.
   - Show engine propagation, descriptor match, extraction result, and stored point as a short status timeline.

5. **Query it**
   - Open the built-in Query page with the new metric preselected.
   - Show one sensible default function and preserve its dimensions.

6. **Visualize it**
   - Offer `Open in Grafana Explore` with namespace, metric/equation, time range, and a sensible default query encoded.

The key design principle is continuity: every successful step should offer exactly one obvious next action, carry forward the object just created, and use the same example event throughout.

## Suggested implementation order

1. Fix the Query page metadata/empty-state defect and add end-to-end coverage.
2. Redirect create/publish flows to the newly created object and refresh global counts.
3. Add an in-product test-event sender seeded from the active descriptor payload.
4. Add post-metric activation guidance and explicit no-backfill copy.
5. Add deep links from BayouDB metric/equation details to Grafana Explore.
6. Simplify technical language and error messages across metric/equation authoring.
7. Reduce one-input equation alignment to an automatic/default path.
8. Polish catalog filter semantics, chart series names, time formatting, contrast, and destructive-action placement.

## Acceptance criteria for a better first-run experience

A new user should be able to complete the following without documentation or a terminal:

- send or paste a sample event;
- create a descriptor from it;
- create a metric from a retained matching event;
- send a second event and see one stored point;
- query the metric in BayouDB;
- create and preview a basic equation;
- open the metric or equation in Grafana with one click;
- understand why no data appears when the definition is new, the time range is wrong, or an event did not match.

If any step fails, the UI should name the failed boundary—receipt, descriptor match, extraction, engine propagation, storage, metadata load, or query range—rather than collapsing all failures into `No data` or an incorrect empty state.
