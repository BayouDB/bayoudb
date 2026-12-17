//! Keep Zen's Rc-backed values local to the worker that constructs them.
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};

use rayon::prelude::*;
use serde_json::value::RawValue;

use crate::{
    Batch, BatchError, BatchEvaluationError, Extracted, RejectedEvent, RuntimeSchedule,
    evaluate_batch, rule::evaluate_partition,
};

// Tokio already parallelizes independent requests. Avoid queueing every busy
// handler behind a second pool when request-level concurrency fills the CPU.
static ACTIVE_BATCHES: AtomicUsize = AtomicUsize::new(0);

struct ActiveBatch;

impl Drop for ActiveBatch {
    fn drop(&mut self) {
        ACTIVE_BATCHES.fetch_sub(1, Ordering::Relaxed);
    }
}

pub struct Processed<'a> {
    pub accepted: usize,
    pub rejected: Vec<RejectedEvent>,
    // Traffic accounting still needs the counts on extraction failure.
    pub extracted: Result<Extracted, BatchEvaluationError>,
    pub(crate) elements: Vec<&'a RawValue>,
    pub(crate) sampling_events: Option<Vec<crate::Event<'a>>>,
}

/// In-process ingest without sample key generation, also used by the benchmark.
pub fn process_body<'a>(
    schedule: &RuntimeSchedule,
    body: &'a [u8],
    now: i64,
) -> Result<Processed<'a>, BatchError> {
    process(schedule, body, now, None)
}

pub(crate) fn process<'a>(
    schedule: &RuntimeSchedule,
    body: &'a [u8],
    now: i64,
    sampling: Option<&crate::snapshot::SamplingConfiguration>,
) -> Result<Processed<'a>, BatchError> {
    let concurrent = ACTIVE_BATCHES.fetch_add(1, Ordering::Relaxed);
    let _active = ActiveBatch;
    process_with_load(schedule, body, now, sampling, concurrent)
}

pub(crate) fn process_with_load<'a>(
    schedule: &RuntimeSchedule,
    body: &'a [u8],
    now: i64,
    sampling: Option<&crate::snapshot::SamplingConfiguration>,
    concurrent: usize,
) -> Result<Processed<'a>, BatchError> {
    let elements = Batch::elements(body)?;
    // Key selectors need live Variables. Exact-match descriptors have a
    // constant empty tuple and only need the original payload for sampling.
    let keyed = || {
        sampling.is_some_and(|s| {
            s.descriptors
                .values()
                .any(|scope| !scope.key_paths.is_empty())
        })
    };
    if concurrent < 2 && elements.len() >= 256 && !keyed() && rayon::current_num_threads() > 1 {
        let parts = (elements.len() / 128)
            .min(8)
            .min(rayon::current_num_threads());
        let width = elements.len().div_ceil(parts);
        let chunks: Result<Vec<_>, _> = elements
            .par_chunks(width)
            .enumerate()
            .map(|(i, chunk)| {
                let batch = Batch::convert(chunk, i * width);
                let output = evaluate_partition(schedule, batch.events(), |_| now, parts)?;
                Ok::<_, BatchEvaluationError>((batch.into_rejected(), output))
            })
            .collect();
        // A skewed chunk can exceed its share without violating the request
        // limit. Drop all partial output before retrying with the full budget.
        // Shape sampling also reads Variables. Retry before reserving any
        // quota if even one event needs a shape key.
        if let Ok(chunks) = chunks
            && !(sampling.is_some_and(|s| s.unmatched.is_some())
                && chunks
                    .iter()
                    .any(|(_, out)| out.resolutions.iter().any(|r| r.descriptor_ids.is_empty())))
        {
            let (rejected, extracted) = merge(chunks);
            return Ok(Processed {
                accepted: elements.len() - rejected.len(),
                rejected,
                extracted: Ok(extracted),
                elements,
                sampling_events: None,
            });
        }
    }
    let batch = Batch::convert(&elements, 0);
    let extracted = evaluate_batch(schedule, batch.events(), now);
    let accepted = batch.accepted();
    let (events, rejected) = batch.into_parts();
    Ok(Processed {
        accepted,
        rejected,
        extracted,
        elements,
        sampling_events: sampling.map(|_| events),
    })
}

fn merge(chunks: Vec<(Vec<RejectedEvent>, Extracted)>) -> (Vec<RejectedEvent>, Extracted) {
    let mut chunks = chunks.into_iter();
    let (mut rejected, mut output) = chunks.next().expect("nonempty parallel batch");
    let mut slots: HashMap<_, _> = output
        .definitions
        .iter()
        .enumerate()
        .map(|(i, stat)| (stat.definition_id, i))
        .collect();
    for (rejects, chunk) in chunks {
        rejected.extend(rejects);
        output.rows.extend(chunk.rows);
        output.row_events.extend(chunk.row_events);
        output.resolutions.extend(chunk.resolutions);
        for stat in chunk.definitions {
            let slot = *slots
                .entry(stat.definition_id)
                .or_insert(output.definitions.len());
            if slot == output.definitions.len() {
                output.definitions.push(stat);
                continue;
            }
            let total = &mut output.definitions[slot];
            total.evaluated += stat.evaluated;
            total.filter_passed += stat.filter_passed;
            total.filter_skipped += stat.filter_skipped;
            total.filter_failed += stat.filter_failed;
            total.source_missed += stat.source_missed;
            total.value_misses += stat.value_misses;
            total.array_items += stat.array_items;
            total.array_items_missed += stat.array_items_missed;
            total.array_items_failed += stat.array_items_failed;
            total.rows_emitted += stat.rows_emitted;
            total.empty_arrays += stat.empty_arrays;
            for (reason, count) in stat.extraction_failures {
                *total.extraction_failures.entry(reason).or_default() += count;
            }
        }
    }
    (rejected, output)
}
