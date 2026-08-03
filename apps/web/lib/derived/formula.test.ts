import { describe, expect, test } from "bun:test";

import { MAX_DERIVED_FORMULA_NODES, type DerivedFormulaNode } from "../db/metadata-types";
import { compileFormulaExpression } from "../ui/derived-authoring-model";
import {
  FormulaShapeError,
  countFormulaNodes,
  formulaSlots,
  minimumBucketSeconds,
  renderConstant,
  renderFormulaSummary,
  renderFormulaText,
} from "./formula";

/**
 * The rendering contract, which is load-bearing in one specific way: an
 * operator reopens a published formula, the wizard renders it back into the
 * editable field, and saving again must produce *the same tree*. Anything the
 * renderer flattens is a silent re-association of a published number.
 */

const ALIASES = new Map([[0, "a"], [1, "b"], [2, "c"]]);
const INPUTS = [
  { slot: 0, alias: "a" },
  { slot: 1, alias: "b" },
  { slot: 2, alias: "c" },
];

const input = (slot: number): DerivedFormulaNode => ({ kind: "input", slot });
const constant = (value: number): DerivedFormulaNode => ({ kind: "constant", value });
const binary = (op: "+" | "-" | "*" | "/", left: DerivedFormulaNode, right: DerivedFormulaNode): DerivedFormulaNode =>
  ({ kind: "binary", op, left, right });

function roundTrip(ast: DerivedFormulaNode): DerivedFormulaNode {
  const text = renderFormulaText(ast, ALIASES);
  const compiled = compileFormulaExpression(text, INPUTS);
  if (!compiled.ok) throw new Error(`${text} did not compile: ${compiled.message}`);
  return compiled.ast;
}

describe("renderFormulaText", () => {
  test("uses ASCII operators while the summary uses display glyphs", () => {
    const errorShare = binary("/", binary("*", constant(100), input(0)), binary("+", input(0), input(1)));
    expect(renderFormulaText(errorShare, ALIASES)).toBe("100 * a / (a + b)");
    expect(renderFormulaSummary(errorShare, ALIASES)).toBe("100 × a ÷ (a + b)");
  });

  test.each([
    ["left-associative addition", binary("+", binary("+", input(0), input(1)), input(2)), "a + b + c"],
    ["a same-precedence right operand under +", binary("+", input(0), binary("-", input(1), input(2))), "a + (b - c)"],
    ["a same-precedence right operand under *", binary("*", input(0), binary("/", input(1), input(2))), "a * (b / c)"],
    ["a non-associative right operand under -", binary("-", input(0), binary("-", input(1), input(2))), "a - (b - c)"],
    ["a looser left operand", binary("*", binary("+", input(0), input(1)), input(2)), "(a + b) * c"],
    ["a negated input", { kind: "negate", operand: input(0) } as DerivedFormulaNode, "-a"],
    ["a negate node over a constant", { kind: "negate", operand: constant(2) } as DerivedFormulaNode, "-(2)"],
    ["a negative constant", constant(-2), "-2"],
  ])("renders %s as %p", (_label, ast, text) => {
    expect(renderFormulaText(ast, ALIASES)).toBe(text);
    expect(roundTrip(ast)).toEqual(ast);
  });

  test("a signed constant and a negated constant stay distinct trees", () => {
    // `-2` is one number; `-(2)` is a negation applied to a number. Collapsing
    // them would be harmless arithmetically and wrong structurally, and the
    // wizard's `mintsNewVersion` compares structure.
    const signed = constant(-2);
    const negated: DerivedFormulaNode = { kind: "negate", operand: constant(2) };
    expect(renderFormulaText(signed, ALIASES)).not.toBe(renderFormulaText(negated, ALIASES));
    expect(roundTrip(signed)).toEqual(signed);
    expect(roundTrip(negated)).toEqual(negated);
  });

  test("every shape at the node ceiling still round-trips", () => {
    // A right-leaning chain is the worst case for the grouping rule.
    let ast: DerivedFormulaNode = input(0);
    for (let step = 0; step < 20; step += 1) {
      ast = binary(step % 2 ? "-" : "/", input(step % 3), ast);
    }
    expect(countFormulaNodes(ast)).toBeLessThanOrEqual(MAX_DERIVED_FORMULA_NODES);
    expect(roundTrip(ast)).toEqual(ast);
  });

  test("an alias the catalog does not carry is refused rather than rendered as a slot", () => {
    expect(() => renderFormulaText(input(9), ALIASES)).toThrow(FormulaShapeError);
  });
});

describe("formula shape guards", () => {
  test("a cyclic tree is rejected instead of hanging the renderer", () => {
    const cyclic = { kind: "negate", operand: null as unknown as DerivedFormulaNode };
    cyclic.operand = cyclic as unknown as DerivedFormulaNode;
    expect(() => renderFormulaSummary(cyclic as DerivedFormulaNode, ALIASES)).toThrow(FormulaShapeError);
  });

  test("slots are reported once, ascending", () => {
    expect(formulaSlots(binary("+", input(2), binary("*", input(0), input(2))))).toEqual([0, 2]);
  });

  test("a negative zero constant renders as plain zero", () => {
    expect(renderConstant(-0)).toBe("0");
    expect(() => renderConstant(Number.POSITIVE_INFINITY)).toThrow(FormulaShapeError);
  });
});

describe("minimumBucketSeconds", () => {
  test("is the least common multiple, never the larger width", () => {
    expect(minimumBucketSeconds([30, 45])).toBe(90);
    expect(minimumBucketSeconds([30, 60])).toBe(60);
    expect(minimumBucketSeconds([30])).toBe(30);
  });
});
