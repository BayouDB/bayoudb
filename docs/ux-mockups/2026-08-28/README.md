# BayouDB authoring UX mockups

Captured and generated on 2026-08-28 against the local demo control plane.

## Tested stories

- Created descriptor `ux_mockup_checkout` from a representative JSON event.
- Created metric `ux_mockup_checkout_duration` from `duration_ms`, grouped by `region` and `platform` in 30-second buckets.
- Published equation `ux_mockup_duration_per_second` with formula `duration / 30` and unit `ms/s`.
- Sent one `ux.mockup.checkout` test event and verified descriptor matching, extraction, storage, and retained-sample visibility.

## Design direction

The redesigns use one shared interaction model:

1. Show the real source data on the left.
2. Define the rule or transformation in the center.
3. Preview the result and provenance on the right.

Strong defaults handle version pinning, aggregation, timestamps, buckets, alignment, and retention. Advanced controls remain available through progressive disclosure. Authoring starts from observed event fields instead of blank path inputs.

## Prompt set

- **Descriptor builder:** Replace the five-step wizard with a source-to-rule workspace: selectable event fields, a human-readable match rule, live match confidence, and inline timestamp/retention defaults.
- **Metric builder:** Replace typed paths with direct field selection from a real event; show value, dimensions, bucket, extracted row, chart preview, and provenance together.
- **Equation composer:** Present metric inputs, aliases, pinned versions, formula composition, automatic alignment, and a live grouped preview in one visible pipeline.
- **Event catalog and sender:** Keep catalog context while sending an event; present the receipt as a connected Accepted → Matched → Extracted → Stored trace with links to resulting objects.

The generated screens use the approved dark direction: near-black charcoal surfaces, deep teal and moss accents, warm amber primary actions, restrained borders, and high-contrast typography.

## Artifacts

Current UI captures are in `current/`:

- `descriptor-identify.jpg`
- `descriptor-review.jpg`
- `metric-extraction.jpg`
- `equation-calculate.jpg`
- `event-sender-receipt.jpg`
- `event-catalog.jpg`

Proposed screens are in `redesigns/`:

- `descriptor-builder.png`
- `metric-builder.png`
- `equation-composer.png`
- `event-catalog-and-sender.png`
- `style-reference-metrics-catalog.png`
