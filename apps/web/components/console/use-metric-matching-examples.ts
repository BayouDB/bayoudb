"use client";

import { useEffect, useState } from "react";
import type { DefinitionDescriptor } from "@/lib/db/metadata-types";
import type {
  DiscoveredSample,
  SampleDiscoveryPage,
  SampleDiscoveryRequest,
} from "@/lib/catalog/discovery-contract";
import { keyValueFromTaggedScalar } from "@/lib/ui/authoring-model";
import { createClientId } from "@/lib/ui/client-id";
import {
  MAX_DESCRIPTOR_EXAMPLES,
  MAX_DESCRIPTOR_EXAMPLES_BYTES,
  parseDescriptorExamples,
  type DescriptorExample,
} from "@/lib/ui/descriptor-examples";
import { metricExampleInScope } from "@/lib/ui/metric-examples";
import {
  api,
  catalogBase,
  decodePayload,
  type CatalogPayload,
  type Descriptor,
} from "./api";

export type MetricExample = DescriptorExample & {
  retained?: { scopeKey: string; sampledAt: string };
};
export type MatchingExampleStatus =
  | "incomplete"
  | "unavailable"
  | "loading"
  | "ready"
  | "error";
const MAX_AUTO_EXAMPLES = 3;
const MAX_AUTO_SCOPES = 16;
const MAX_PAYLOAD_READS = 9;

/** Preserve deliberate test cases first; the mounted collection always fits its budget. */
function fitExamples(
  custom: MetricExample[],
  retained: MetricExample[],
): MetricExample[] {
  let bytes = 0;
  const seen = new Set<string>();
  const result: MetricExample[] = [];
  for (const example of [...custom, ...retained]) {
    const size = new TextEncoder().encode(example.json).byteLength;
    if (
      seen.has(example.json) ||
      result.length >= MAX_DESCRIPTOR_EXAMPLES ||
      bytes + size > MAX_DESCRIPTOR_EXAMPLES_BYTES
    )
      continue;
    result.push(example);
    seen.add(example.json);
    bytes += size;
  }
  return result;
}

type Source = {
  association: DefinitionDescriptor;
  descriptor: Pick<
    Descriptor,
    "id" | "name" | "revision" | "enabled" | "selectors"
  >;
};

/** This fingerprint contains scope metadata only, never sample payloads or measurement edits. */
function scopeFingerprint(
  associations: DefinitionDescriptor[],
  descriptors: Descriptor[],
): string | null {
  if (
    !associations.length ||
    associations.some((a) =>
      a.keyBinding?.some((entry) => !entry.values.length),
    )
  )
    return null;
  const sources: Source[] = [];
  for (const association of associations) {
    const descriptor = descriptors.find(
      (item) => item.id === association.descriptorId,
    );
    if (!descriptor) return null;
    if (!descriptor.enabled) continue;
    const { id, name, revision, enabled, selectors } = descriptor;
    sources.push({
      association: {
        descriptorId: association.descriptorId,
        keyBinding: association.keyBinding
          ?.map((entry) => ({
            path: entry.path,
            values: [...entry.values].sort((a, b) =>
              keyValueFromTaggedScalar(a).localeCompare(
                keyValueFromTaggedScalar(b),
              ),
            ),
          }))
          .sort((a, b) => a.path.localeCompare(b.path)),
      },
      descriptor: { id, name, revision, enabled, selectors },
    });
  }
  return sources.length
    ? JSON.stringify(
        sources.sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id)),
      )
    : null;
}

async function loadMatchingExamples(scopeKey: string, signal: AbortSignal) {
  const allSources = JSON.parse(scopeKey) as Source[];
  const sources = allSources.slice(0, MAX_AUTO_SCOPES);
  const warnings: string[] = [];
  if (sources.length < allSources.length)
    warnings.push(
      `Automatic preview searches up to ${MAX_AUTO_SCOPES} descriptors. Narrow the scope to inspect the others.`,
    );
  const pages: { source: Source; samples: DiscoveredSample[] }[] = [];
  let nextSource = 0;
  let successfulSearches = 0;
  async function discover() {
    while (nextSource < sources.length && !signal.aborted) {
      const index = nextSource++;
      const source = sources[index]!;
      const request: SampleDiscoveryRequest = {
        mode: "examples",
        descriptorId: source.descriptor.id,
        paths: [],
        search: "",
        groupBy: "",
        limit: MAX_AUTO_EXAMPLES,
        keyFilters: source.association.keyBinding?.map((entry) => ({
          path: entry.path,
          values: entry.values.map(keyValueFromTaggedScalar),
        })),
      };
      try {
        const page = await api<SampleDiscoveryPage>(
          "/api/control/sampling/discover",
          { method: "POST", body: JSON.stringify(request), signal },
        );
        if (signal.aborted) return;
        successfulSearches++;
        pages[index] = { source, samples: page.examples };
      } catch (cause) {
        if (!signal.aborted)
          warnings.push(
            `${source.descriptor.name}: ${cause instanceof Error ? cause.message : "Could not search retained examples."}`,
          );
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(3, sources.length) }, discover),
  );
  // Interleave descriptor pages so the first descriptor cannot consume every slot.
  const candidates = Array.from({ length: MAX_AUTO_EXAMPLES }, (_, row) =>
    pages.flatMap((page) =>
      page?.samples[row]
        ? [{ source: page.source, sample: page.samples[row]! }]
        : [],
    ),
  ).flat();
  const examples: MetricExample[] = [];
  let reads = 0;
  for (const { source, sample } of candidates) {
    if (
      signal.aborted ||
      examples.length === MAX_AUTO_EXAMPLES ||
      reads === MAX_PAYLOAD_READS
    )
      break;
    reads++;
    try {
      const base = catalogBase({
        kind: "descriptor",
        descriptorId: source.descriptor.id,
      });
      const payload = await api<CatalogPayload | { oversized: unknown }>(
        `${base}/${sample.keyHash}`,
        { signal },
      );
      if (signal.aborted) break;
      if ("oversized" in payload)
        throw new Error("A retained example exceeds the preview size limit.");
      const json = parseDescriptorExamples(decodePayload(payload))[0]!;
      // The latest retained payload can have changed since metadata discovery.
      if (
        !metricExampleInScope(json, [source.association], [source.descriptor])
      ) {
        warnings.push(
          "A retained example changed and no longer matches this scope. Refresh to search again.",
        );
        continue;
      }
      if (examples.some((example) => example.json === json)) continue;
      examples.push({
        id: `retained:${sample.scopeId}:${sample.keyHash}`,
        json,
        source: source.descriptor.name,
        retained: { scopeKey, sampledAt: payload.sampledAt },
      });
    } catch (cause) {
      if (!signal.aborted)
        warnings.push(
          cause instanceof Error
            ? cause.message
            : "Could not read a retained example.",
        );
    }
  }
  return {
    examples,
    warnings: [...new Set(warnings)],
    failed:
      successfulSearches === 0 ||
      (candidates.length > 0 && examples.length === 0 && warnings.length > 0),
  };
}

export function useMetricMatchingExamples(
  associations: DefinitionDescriptor[],
  descriptors: Descriptor[],
  canReadSamples: boolean,
  initialExamples: MetricExample[] = [],
) {
  const [selectedId, select] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [load, setLoad] = useState<{
    key: string;
    pending: boolean;
    failed: boolean;
    warnings: string[];
    found: number;
  }>({ key: "", pending: false, failed: false, warnings: [], found: 0 });
  const scopeKey = scopeFingerprint(associations, descriptors);
  const requestKey = JSON.stringify([scopeKey, refresh, canReadSamples]);
  const [stored, setStored] = useState<{
    key: string;
    examples: MetricExample[];
  }>({ key: requestKey, examples: initialExamples });
  // Reset scope-owned state before children render, so stale payloads cannot
  // become field suggestions or type inference during the effect cleanup gap.
  if (stored.key !== requestKey) {
    setStored({
      key: requestKey,
      examples: stored.examples.filter((example) => !example.retained),
    });
  }
  useEffect(() => {
    if (!scopeKey || !canReadSamples) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoad({
        key: requestKey,
        pending: true,
        failed: false,
        warnings: [],
        found: 0,
      });
      void loadMatchingExamples(scopeKey, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setStored((current) => ({
            key: requestKey,
            examples: fitExamples(
              current.examples.filter((example) => !example.retained),
              result.examples,
            ),
          }));
          setLoad({
            key: requestKey,
            pending: false,
            failed: result.failed,
            warnings: result.warnings,
            found: result.examples.length,
          });
        })
        .catch((cause) => {
          if (!controller.signal.aborted)
            setLoad({
              key: requestKey,
              pending: false,
              failed: true,
              warnings: [
                cause instanceof Error
                  ? cause.message
                  : "Could not load matching examples. Try refreshing.",
              ],
              found: 0,
            });
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [scopeKey, requestKey, canReadSamples]);

  // Keep this array stable during measurement edits: the wizard memoizes
  // potentially large payload/field discovery from its identity.
  const examples =
    stored.key === requestKey
      ? stored.examples
      : stored.examples.filter((example) => !example.retained);
  const activeId =
    examples.find((example) => example.id === selectedId)?.id ??
    examples[0]?.id ??
    null;
  const status: MatchingExampleStatus = !canReadSamples
    ? "unavailable"
    : !scopeKey
      ? "incomplete"
      : load.key !== requestKey || load.pending
        ? "loading"
        : load.failed
          ? "error"
          : "ready";
  const retainedCount = examples.filter((example) => example.retained).length;
  const currentLoad = load.key === requestKey && !load.pending;
  function add(json: string[], source: string) {
    const custom = stored.examples.filter((example) => !example.retained);
    const fresh = [...new Set(json)].filter(
      (text) => !custom.some((example) => example.json === text),
    );
    const added = fresh.map((json) => ({ id: createClientId(), json, source }));
    const nextCustom = [...custom, ...added];
    if (
      nextCustom.length > MAX_DESCRIPTOR_EXAMPLES ||
      nextCustom.reduce(
        (bytes, example) =>
          bytes + new TextEncoder().encode(example.json).byteLength,
        0,
      ) > MAX_DESCRIPTOR_EXAMPLES_BYTES
    )
      throw new Error("Keep at most 20 custom examples and 4 MiB in total.");
    setStored({
      key: requestKey,
      examples: fitExamples(
        nextCustom,
        examples.filter((example) => example.retained),
      ),
    });
    if (added[0]) select(added[0].id);
  }
  return {
    examples,
    activeId,
    select,
    add,
    remove: (id: string) =>
      setStored((current) => ({
        ...current,
        examples: current.examples.filter((example) => example.id !== id),
      })),
    matching: {
      status,
      retainedCount,
      warnings: currentLoad ? load.warnings : [],
      limited: currentLoad && load.found > retainedCount,
      refresh: () => setRefresh((value) => value + 1),
    },
  };
}
