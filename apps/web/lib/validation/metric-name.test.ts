import { describe, expect, test } from "bun:test";

import { isMetricName, normalizeMetricName } from "./metric-name";

describe("metric name policy", () => {
  const accepted = [
    "a",
    "checkout_request_duration",
    `a${"1".repeat(62)}`,
    "  checkout_request_duration  ",
  ];

  for (const value of accepted) {
    test(`accepts ${JSON.stringify(value)}`, () => {
      expect(isMetricName(value)).toBeTrue();
    });
  }

  const rejected = [
    "",
    "   ",
    "1metric",
    "_metric",
    "Metric",
    "checkout latency",
    "checkout.latency",
    "checkout-latency",
    "checkout:latency",
    "métrique",
    "checkout__latency",
    "checkout_latency_",
    `a${"1".repeat(63)}`,
  ];

  for (const value of rejected) {
    test(`rejects ${JSON.stringify(value)}`, () => {
      expect(isMetricName(value)).toBeFalse();
    });
  }

  test("normalization trims outer whitespace only", () => {
    expect(normalizeMetricName("  Checkout__latency  ")).toBe("Checkout__latency");
  });
});
