import { expect, test } from "bun:test";
import { descriptorExampleMatch, parseDescriptorExamples, scalarAtPath } from "./descriptor-examples";

test("batch imports preserve numeric precision and reject invalid or oversized batches atomically", () => {
  const examples = parseDescriptorExamples('[{"n":9007199254740993},{"n":0.1234567890123456789012345678}]');
  expect(examples[0]).toContain("9007199254740993");
  expect(examples[1]).toContain("0.1234567890123456789012345678");
  for (const json of ['[]', '[{},3]', 'true', '[[]]', 'no json', JSON.stringify(Array.from({length:21}, () => ({}))), JSON.stringify({huge:"x".repeat(1024*1024)})]) expect(() => parseDescriptorExamples(json)).toThrow();
});

test("preview honors typed scalar equality, path normalization and decimal equivalence", () => {
  const expected = { path: "$.n", expected: { type: "number" as const, value: "9007199254740993" } };
  expect(descriptorExampleMatch('{"n":9007199254740993}', [expected])).toEqual({kind:"match"});
  expect(descriptorExampleMatch('{"n":9007199254740992}', [expected]).kind).toBe("miss");
  expect(descriptorExampleMatch('{"n":"9007199254740993"}', [expected]).kind).toBe("miss");
  expect(descriptorExampleMatch('{"n":3e-1}', [{path:"n", expected:{type:"number",value:"0.300"}}])).toEqual({kind:"match"});
  expect(descriptorExampleMatch('{"n":null}', [{path:"n", expected:{type:"null"}}])).toEqual({kind:"match"});
  expect(descriptorExampleMatch('{"n":false}', [{path:"n", expected:{type:"null"}}]).kind).toBe("miss");
});

test("key selectors require scalars and static object traversal, including null", () => {
  for (const payload of ['{}','{"n":[]}','{"n":{}}']) expect(descriptorExampleMatch(payload,[{path:"n"}]).kind).toBe("miss");
  expect(descriptorExampleMatch('{"n":null}',[{path:"n"}]).kind).toBe("match");
  expect(scalarAtPath('{"n":["bad"]}', 'n.0')).toBeNull();
  expect(scalarAtPath('{"n":{"0":"good"}}', 'n.0')).toEqual({type:"string",value:"good"});
  expect(descriptorExampleMatch('{}',[]).kind).toBe("invalid");
  expect(scalarAtPath('{"n":1e999999999}', 'n')).toEqual({type:"number",value:"1e999999999"});
});
