import { expect, test } from "bun:test";
import type { CatalogPayload, Descriptor } from "@/components/console/api";
import { canMeasure, eventMetricSource, suggestedMetricName } from "./event-metric";
import { BROWSE_PATH_LIMIT, payloadPaths } from "./payload-paths";

const descriptor: Descriptor = {
  id: "descriptor", name: "Orders", enabled: true, revision: 1, definitions: [],
  selectors: [{ path: "eventName" }, { path: "account" }], timestampSource: "wall_clock",
  timestampEncoding: null, timestampFailurePolicy: null, timestampPath: null,
};
const payload: CatalogPayload = {
  keyHash: "1", keyValues: { eventName: '"order.completed"', account: "9007199254740993" },
  payloadBase64: "", sampledAt: "", expiresAt: "",
};
const json = '{"eventName":"order.completed","account":9007199254740993,"amount":42.5}';

test("event drafts preserve exact typed keys and reject even a one-unit difference", () => {
  const source = eventMetricSource(descriptor, payload, json);
  expect(source?.association.keyBinding?.[1]).toEqual({
    path: "account", values: [{ type: "number", value: "9007199254740993" }],
  });
  expect(eventMetricSource(descriptor, payload, json.replace("0993", "0992"))).toBeNull();
  expect(eventMetricSource(descriptor, { ...payload, keyValues: {} }, json)).toBeNull();
  expect(eventMetricSource({ ...descriptor, enabled: false }, payload, json)).toBeNull();
  expect(suggestedMetricName(source!.event, "amount")).toBe("order_completed_amount");
  expect(suggestedMetricName(source!.event, "1")).toBe("order_completed_count");
});

test("only plain number and text paths offer direct measurement", () => {
  const { paths } = payloadPaths('{"price":42.5,"context":{"region":"west"},"null":4,"tax-rate":10,"rows":[],"refund":false}');
  expect(paths.filter(canMeasure).map(field => field.path)).toEqual(["price", "context.region"]);
});

test("field browsing reaches late keys and flags discovery limits", () => {
  const json = JSON.stringify(Object.fromEntries(Array.from({ length: 10000 }, (_, i) => [`value_${i}`, i])));
  expect(payloadPaths(json).limited).toBe(true);
  const result = payloadPaths(json, BROWSE_PATH_LIMIT);
  expect(result.paths.at(-1)?.path).toBe("value_9999");
  expect(result.limited).toBeFalsy();
});
