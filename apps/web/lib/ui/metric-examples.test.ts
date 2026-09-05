import { expect, test } from "bun:test";
import {
  metricExampleInScope,
  metricExpressionFields,
} from "./metric-examples";
import type { DescriptorSelector } from "../db/metadata-types";
const descriptors = [
  {
    id: "one",
    enabled: true,
    selectors: [
      { path: "appName" },
      { path: "eventName" },
    ] as DescriptorSelector[],
  },
];
test("scope matches shared structure; exact typed values narrow it without relying on the selected example", () => {
  const json = '{"appName":"web","eventName":9007199254740993}';
  expect(
    metricExampleInScope(json, [{ descriptorId: "one" }], descriptors),
  ).toBeTrue();
  expect(
    metricExampleInScope(
      json,
      [
        {
          descriptorId: "one",
          keyBinding: [
            {
              path: "eventName",
              values: [{ type: "number", value: "9007199254740993" }],
            },
          ],
        },
      ],
      descriptors,
    ),
  ).toBeTrue();
  expect(
    metricExampleInScope(
      json,
      [
        {
          descriptorId: "one",
          keyBinding: [
            {
              path: "eventName",
              values: [{ type: "string", value: "9007199254740993" }],
            },
          ],
        },
      ],
      descriptors,
    ),
  ).toBeFalse();
  expect(
    metricExampleInScope(
      json,
      [
        {
          descriptorId: "one",
          keyBinding: [{ path: "eventName", values: [] }],
        },
      ],
      descriptors,
    ),
  ).toBeFalse();
  expect(
    metricExampleInScope(
      '{"appName":"web"}',
      [{ descriptorId: "one" }],
      descriptors,
    ),
  ).toBeFalse();
});
test("alternate descriptors are OR, binding paths are AND, disabled descriptors do not collect", () => {
  const associations = [
    {
      descriptorId: "one",
      keyBinding: [
        {
          path: "appName",
          values: [{ type: "string" as const, value: "mobile" }],
        },
      ],
    },
    { descriptorId: "two" },
  ];
  const all = [
    ...descriptors,
    { id: "two", enabled: true, selectors: [{ path: "category" }] },
  ];
  expect(
    metricExampleInScope('{"category":"order"}', associations, all),
  ).toBeTrue();
  expect(
    metricExampleInScope(
      '{"appName":"web","eventName":"order"}',
      associations,
      all,
    ),
  ).toBeFalse();
  expect(
    metricExampleInScope(
      '{"category":"order"}',
      associations,
      all.map((d) => ({ ...d, enabled: false })),
    ),
  ).toBeFalse();
});
test("field assistance uses all attached examples but marks absence in the selected example", () => {
  const examples = [
    { id: "a", json: '{"amount":36.6,"region":"us"}', source: "Pasted" },
    { id: "b", json: '{"region":"eu"}', source: "Pasted" },
  ];
  const fields = metricExpressionFields(examples, "b");
  expect(fields.find((f) => f.path === "amount")).toMatchObject({
    observed: false,
    presence: "1 of 2 examples",
    preview: "Absent from selected example",
  });
  expect(fields.find((f) => f.path === "region")).toMatchObject({
    observed: true,
    presence: "2 of 2 examples",
    preview: '"eu"',
  });
  expect(
    metricExpressionFields(
      [
        {
          id: "a",
          json: '{"region":"us","items":[{"amount":2.5}]}',
          source: "Pasted",
        },
      ],
      "a",
      "items",
    ).map((f) => f.path),
  ).toContain("item.amount");
});
