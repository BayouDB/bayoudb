import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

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

const formulaOps = gs.sampledFrom(["+", "-", "*", "/"] as const);
const sparseAliases = [{ slot: 1, alias: "source_a" }, { slot: 4, alias: "b" }, { slot: 7, alias: "total_7" }];
const sparseAliasMap = new Map(sparseAliases.map(({ slot, alias }) => [slot, alias]));
const formulaTrees = gs.recursive<DerivedFormulaNode>(
  gs.oneOf(
    gs.sampledFrom(sparseAliases).map(({ slot }) => input(slot)),
    gs.oneOf(gs.just(-0), gs.floats({ allowNan: false, allowInfinity: false })).map(constant),
  ),
  children => gs.oneOf(
    children.map(operand => ({ kind: "negate", operand })),
    gs.tuples(formulaOps, children, children).map(([op, lhs, rhs]) => binary(op, lhs, rhs)),
  ),
  { maxDepth: 6, maxLeaves: 16 },
);

function formulaOracle(ast: DerivedFormulaNode) {
  const stack = [ast];
  let nodeCount = 0;
  const slots = new Set<number>();
  while (stack.length) {
    const node = stack.pop()!;
    nodeCount++;
    if (node.kind === "input") slots.add(node.slot);
    else if (node.kind === "binary") stack.push(node.left, node.right);
    else if (node.kind === "negate") stack.push(node.operand);
  }
  return { ok: true as const, ast: JSON.parse(JSON.stringify(ast)) as DerivedFormulaNode, nodeCount, usedSlots: sparseAliases.map(({ slot }) => slot).filter(slot => slots.has(slot)) };
}

test("editable and display formula text reopen the same tree and sparse input slots", () => hegel.test(tc => {
  const ast = tc.draw(formulaTrees);
  const expected = formulaOracle(ast);
  expect(compileFormulaExpression(renderFormulaText(ast, sparseAliasMap), sparseAliases)).toEqual(expected);
  expect(compileFormulaExpression(renderFormulaSummary(ast, sparseAliasMap), sparseAliases)).toEqual(expected);
  expect(countFormulaNodes(ast)).toBe(expected.nodeCount);
  expect(formulaSlots(ast)).toEqual(expected.usedSlots);
}), 30_000);

test("unparenthesized arithmetic binds products first and subtracts left-to-right", () => hegel.test(tc => {
  const factors = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 10_000 }), { minSize: 4, maxSize: 4 }));
  const [a, b, c, d] = factors as [number, number, number, number];
  const multiply = tc.draw(gs.sampledFrom(["*", "×"]));
  const minus = tc.draw(gs.sampledFrom(["-", "−"]));
  const divide = tc.draw(gs.sampledFrom(["/", "÷"]));
  const whitespace = tc.draw(gs.sampledFrom(["", " ", "\n", "\t"]));
  const source = ["source_a", minus, String(a), multiply, String(b), divide, String(c), minus, String(d)].join(whitespace);
  const expected = binary("-", binary("-", input(1), binary("/", binary("*", constant(a), constant(b)), constant(c))), constant(d));
  expect(compileFormulaExpression(source, sparseAliases)).toEqual({ ok: true, ast: expected, nodeCount: 9, usedSlots: [1] });
}));

test("formula diagnostics identify a trailing operand or bracket at its original offset", () => hegel.test(tc => {
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 15 }));
  const prefix = `(source_a${" + b".repeat(count)})`;
  const whitespace = tc.draw(gs.sampledFrom(["", " ", "\n\t"]));
  const trailing = tc.draw(gs.sampledFrom([")", "7", "(b)"]));
  const start = prefix.length + whitespace.length;
  expect(compileFormulaExpression(prefix + whitespace + trailing, sparseAliases)).toMatchObject({ ok: false, start, end: start + 1 });
}));

test("formula compiler and renderers agree at the node boundary", () => hegel.test(tc => {
  const count = 64 + tc.draw(gs.integers({ minValue: -2, maxValue: 3 }));
  const leaf = tc.draw(gs.sampledFrom(sparseAliases));
  const ast = Array.from({ length: count - 1 }).reduce<DerivedFormulaNode>(
    operand => ({ kind: "negate", operand }), input(leaf.slot),
  );
  const compiled = compileFormulaExpression("-".repeat(count - 1) + leaf.alias, sparseAliases);
  if (count <= 64) {
    expect(compiled).toEqual({ ok: true, ast, nodeCount: count, usedSlots: [leaf.slot] });
    expect(compileFormulaExpression(renderFormulaText(ast, sparseAliasMap), sparseAliases)).toEqual(compiled);
  } else {
    expect(compiled).toMatchObject({ ok: false, message: "A formula holds at most 64 steps" });
    expect(() => renderFormulaText(ast, sparseAliasMap)).toThrow(FormulaShapeError);
    expect(() => renderFormulaSummary(ast, sparseAliasMap)).toThrow(FormulaShapeError);
  }
}));

test("minimumBucketSeconds matches the first shared boundary, independent of driver order", () => hegel.test(tc => {
  const resolutions = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 12 }), { minSize: 1, maxSize: 5 }));
  let candidate = 1;
  while (resolutions.some(width => candidate % width !== 0)) candidate++;
  expect(minimumBucketSeconds(resolutions)).toBe(candidate);
  expect(minimumBucketSeconds([...resolutions].reverse())).toBe(candidate);
}));

test("formula guards reject an oversized expression or tree before deep traversal", () => {
  const count = 100_000;
  let ast = input(1);
  for (let i = 0; i < count; i++) ast = { kind: "negate", operand: ast };
  expect(() => countFormulaNodes(ast)).toThrow(FormulaShapeError);
  expect(() => formulaSlots(ast)).toThrow(FormulaShapeError);
  expect(() => renderFormulaText(ast, sparseAliasMap)).toThrow(FormulaShapeError);
  expect(() => renderFormulaSummary(ast, sparseAliasMap)).toThrow(FormulaShapeError);
  expect(compileFormulaExpression("-".repeat(count) + "source_a", sparseAliases)).toMatchObject({ ok: false, message: "A formula holds at most 2048 characters" });
});
