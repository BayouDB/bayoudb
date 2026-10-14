import { expect, test } from "bun:test";
import { arraySourceExpression } from "./array-source";
test("field selection produces unambiguous Zen rather than key/operator collisions", () => {
  expect(arraySourceExpression("results")).toBe("results");
  expect(arraySourceExpression("$.payload.results")).toBe("payload.results");
  expect(arraySourceExpression("payload.score-items")).toBe('payload["score-items"]');
  expect(arraySourceExpression("payload.0.true")).toBe('payload["0"]["true"]');
  expect(arraySourceExpression("match-results")).toBe('$event["match-results"]');
  expect(arraySourceExpression("true")).toBe('$event["true"]');
  expect(arraySourceExpression('payload.a"b')).toBe('payload["a\\"b"]');
});
