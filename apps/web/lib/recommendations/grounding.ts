import { createHash } from "node:crypto";

import { normalizeStaticPath } from "../validation/static-path";
import { isMetricName, normalizeMetricName } from "../validation/metric-name";
import { isCanonicalDecimal } from "../db/descriptors";
import { isKeySelector, type DescriptorSelector, type TaggedScalar } from "../db/metadata-types";
import type { DescriptorProposal, DefinitionProposal, RecommendationProposal, RecommendationSample } from "./types";
import { exactNumberText, isExactJsonNumber } from "./exact-json";

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

const MIN_EVIDENCE = 1;
const MIN_RATIO = 0.6;

function resolve(root: unknown, path: string): unknown {
  let value = root;
  for (const segment of path.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.prototype.hasOwnProperty.call(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function taggedMatches(actual: unknown, expected: TaggedScalar): boolean {
  if (expected.type === "null") return actual === null;
  if (expected.type === "string") return actual === expected.value;
  if (expected.type === "boolean") return actual === expected.value;
  const numeric = exactNumberText(actual);
  return numeric !== null && canonicalNumberText(numeric) === expected.value;
}

function canonicalNumberText(text: string): string {
  if (!/[eE]/.test(text)) {
    const negative = text.startsWith("-");
    const [integer, fraction = ""] = (negative ? text.slice(1) : text).split(".");
    const normalizedInteger = integer.replace(/^0+(?=\d)/, "");
    const normalizedFraction = fraction.replace(/0+$/, "");
    const normalized = normalizedFraction ? `${normalizedInteger}.${normalizedFraction}` : normalizedInteger;
    return normalized === "0" ? "0" : `${negative ? "-" : ""}${normalized}`;
  }
  const [coefficient, exponentText] = text.toLowerCase().split("e");
  const exponent = Number(exponentText);
  const negative = coefficient.startsWith("-");
  const digits = coefficient.replace("-", "").replace(".", "");
  const decimalAt = coefficient.replace("-", "").indexOf(".") < 0 ? digits.length : coefficient.replace("-", "").indexOf(".");
  const target = decimalAt + exponent;
  const expanded = target <= 0 ? `0.${"0".repeat(-target)}${digits}` : target >= digits.length ? `${digits}${"0".repeat(target - digits.length)}` : `${digits.slice(0, target)}.${digits.slice(target)}`;
  return canonicalNumberText(`${negative ? "-" : ""}${expanded}`);
}

function enough(matches: number, total: number): boolean {
  return matches >= MIN_EVIDENCE && matches / total >= MIN_RATIO;
}

function scalar(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "boolean" || isExactJsonNumber(value) || (typeof value === "number" && Number.isFinite(value));
}

function validTimestamp(value: unknown, encoding: NonNullable<DefinitionProposal["timestamp"]>["encoding"]): boolean {
  if (encoding === "iso8601") return typeof value === "string" && !Number.isNaN(Date.parse(value)) && /(?:Z|[+-]\d\d:\d\d)$/.test(value);
  const text = exactNumberText(value);
  if (text === null || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) return false;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return false;
  const seconds = encoding === "epochMillis" ? numeric / 1000 : numeric;
  return seconds >= 0 && seconds <= 4_294_967_295;
}

export function groundProposal(proposal: RecommendationProposal, samples: readonly RecommendationSample[]): RecommendationProposal | null {
  if (samples.length < MIN_EVIDENCE) return null;
  try {
    if (proposal.kind === "descriptor") return groundDescriptor(proposal, samples);
    return groundDefinition(proposal, samples);
  } catch {
    return null;
  }
}

function groundDescriptor(proposal: DescriptorProposal, samples: readonly RecommendationSample[]): DescriptorProposal | null {
  if (!proposal.selectors.length) return null;
  const selectors = proposal.selectors.map((selector): DescriptorSelector => {
    const path = normalizeStaticPath(selector.path, "selector.path");
    return isKeySelector(selector) ? { path } : { path, expected: selector.expected };
  });
  for (const selector of selectors) {
    if (selector.expected?.type === "number" && !isCanonicalDecimal(selector.expected.value)) return null;
    // Grounding a key selector means the path resolves to a scalar in enough
    // evidence, since a key selector constrains presence and type, not value.
    const grounded = isKeySelector(selector)
      ? (sample: RecommendationSample) => scalar(resolve(sample.value, selector.path))
      : (sample: RecommendationSample) => taggedMatches(resolve(sample.value, selector.path), selector.expected!);
    if (!enough(samples.filter(grounded).length, samples.length)) return null;
  }
  return { kind: "descriptor", name: proposal.name.trim() || "Suggested descriptor", selectors };
}

function groundDefinition(proposal: DefinitionProposal, samples: readonly RecommendationSample[]): DefinitionProposal | null {
  const name = normalizeMetricName(proposal.name);
  if (!isMetricName(name)) return null;
  const valuePath = normalizeStaticPath(proposal.valuePath, "valuePath");
  const compatibleValue = (value: unknown) => proposal.valueType === "numeric"
    ? exactNumberText(value) !== null
    : typeof value === "string";
  if (!enough(samples.filter((sample) => compatibleValue(resolve(sample.value, valuePath))).length, samples.length)) return null;
  const labels = proposal.labels.map((label) => ({ name: label.name.trim(), path: normalizeStaticPath(label.path, "labels.path") }));
  if (labels.some((label) => !label.name)) return null;
  for (const label of labels) {
    if (!enough(samples.filter((sample) => scalar(resolve(sample.value, label.path))).length, samples.length)) return null;
  }
  const timestamp = proposal.timestamp && {
    ...proposal.timestamp,
    path: normalizeStaticPath(proposal.timestamp.path, "timestamp.path"),
  };
  if (timestamp && !enough(samples.filter((sample) => validTimestamp(resolve(sample.value, timestamp.path), timestamp.encoding)).length, samples.length)) return null;
  return { kind: "definition", name, valuePath, valueType: proposal.valueType, labels, ...(timestamp ? { timestamp } : {}) };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => compareUtf8(a, b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function proposalFingerprint(scopeKey: string, proposal: RecommendationProposal): string {
  // The selector mode is part of the identity: "index by amount" and "amount ==
  // 42" are different proposals on the same path, and an absent property is too
  // easy to serialize into the same bytes as a present-but-undefined one.
  const semantic = proposal.kind === "descriptor"
    ? {
        kind: proposal.kind,
        scopeKey,
        selectors: [...proposal.selectors]
          .map((selector) => isKeySelector(selector)
            ? { path: selector.path, match: "key" }
            : { path: selector.path, match: "exact", expected: selector.expected })
          .sort((a, b) => compareUtf8(stable(a), stable(b))),
      }
    : { kind: proposal.kind, scopeKey, valuePath: proposal.valuePath, valueType: proposal.valueType, labels: proposal.labels, timestamp: proposal.timestamp ?? null };
  return createHash("sha256").update(stable(semantic)).digest("hex");
}
