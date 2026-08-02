/**
 * Pure derived-metric arithmetic helpers shared by the repository, the query
 * builder, the control-plane validator, and the browser authoring model.
 *
 * DOM-free and dependency-free on purpose: the same alignment arithmetic and
 * the same readable rendering have to agree byte-for-byte on the server and in
 * the wizard, or an operator reviews one formula and publishes another.
 */

import {
  MAX_DERIVED_FORMULA_NODES,
  type DerivedFormulaNode,
} from "../db/metadata-types";

export function greatestCommonDivisor(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const remainder = x % y;
    x = y;
    y = remainder;
  }
  return x;
}

export function leastCommonMultiple(a: number, b: number): number {
  if (a <= 0 || b <= 0) throw new Error("granularity must be positive");
  return Math.abs((a / greatestCommonDivisor(a, b)) * b);
}

/**
 * Minimum derived bucket: the least common multiple of every pinned input's
 * stored granularity. The driver gets no precedence — a derived point is only
 * meaningful on a window every input can fill exactly.
 */
export function minimumBucketSeconds(granularitiesSeconds: readonly number[]): number {
  if (!granularitiesSeconds.length) throw new Error("at least one granularity is required");
  return granularitiesSeconds.reduce((accumulator, seconds) => leastCommonMultiple(accumulator, seconds), 1);
}

export class FormulaShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormulaShapeError";
  }
}

/**
 * Walk the tree once, rejecting the two shapes a recursive renderer cannot
 * survive: more than 64 nodes, and a node reachable from itself. A JSON round
 * trip cannot produce a cycle, but an in-memory draft assembled by the wizard
 * can, and an unguarded walk would hang the request rather than reject it.
 */
export function walkFormula(
  root: DerivedFormulaNode,
  visit: (node: DerivedFormulaNode) => void,
): void {
  const onPath = new Set<DerivedFormulaNode>();
  let nodes = 0;
  const walk = (node: DerivedFormulaNode): void => {
    if (onPath.has(node)) throw new FormulaShapeError("formula contains a cycle");
    nodes += 1;
    if (nodes > MAX_DERIVED_FORMULA_NODES) {
      throw new FormulaShapeError(`formula exceeds ${MAX_DERIVED_FORMULA_NODES} nodes`);
    }
    onPath.add(node);
    visit(node);
    switch (node.kind) {
      case "binary":
        walk(node.left);
        walk(node.right);
        break;
      case "negate":
        walk(node.operand);
        break;
      default:
        break;
    }
    onPath.delete(node);
  };
  walk(root);
}

export function countFormulaNodes(root: DerivedFormulaNode): number {
  let nodes = 0;
  walkFormula(root, () => {
    nodes += 1;
  });
  return nodes;
}

/** Every input slot the formula references, in ascending order. */
export function formulaSlots(root: DerivedFormulaNode): number[] {
  const slots = new Set<number>();
  walkFormula(root, (node) => {
    if (node.kind === "input") slots.add(node.slot);
  });
  return [...slots].sort((a, b) => a - b);
}

/** `+`/`-` bind loosest, `*`/`/` tighter, everything else is atomic. */
function precedenceOf(node: DerivedFormulaNode): number {
  if (node.kind !== "binary") return 3;
  return node.op === "+" || node.op === "-" ? 1 : 2;
}

/**
 * Render a finite constant the way an operator typed it: plain decimal, never
 * exponent notation for the magnitudes a formula realistically carries.
 */
export function renderConstant(value: number): string {
  if (!Number.isFinite(value)) throw new FormulaShapeError("formula constants must be finite");
  return Object.is(value, -0) ? "0" : String(value);
}

/**
 * The human-readable formula retained beside a published version. Aliases —
 * not slots — appear here, which is why an alias edit mints a new version even
 * though the compiled SQL only ever addresses slots.
 */
export function renderFormulaSummary(
  root: DerivedFormulaNode,
  aliasBySlot: ReadonlyMap<number, string>,
): string {
  const render = (node: DerivedFormulaNode): string => {
    switch (node.kind) {
      case "input": {
        const alias = aliasBySlot.get(node.slot);
        if (alias === undefined) throw new FormulaShapeError(`formula references unknown slot ${node.slot}`);
        return alias;
      }
      case "constant":
        return renderConstant(node.value);
      case "negate": {
        const operand = render(node.operand);
        return precedenceOf(node.operand) < 3 ? `-(${operand})` : `-${operand}`;
      }
      case "binary": {
        const parent = precedenceOf(node);
        const left = precedenceOf(node.left) < parent ? `(${render(node.left)})` : render(node.left);
        // A same-precedence right operand still needs parentheses under `-`
        // and `/`, which are not associative: `a - (b - c)` is not `a - b - c`.
        const rightNeedsParentheses =
          precedenceOf(node.right) < parent ||
          (precedenceOf(node.right) === parent && (node.op === "-" || node.op === "/"));
        const right = rightNeedsParentheses ? `(${render(node.right)})` : render(node.right);
        const symbol = node.op === "*" ? "×" : node.op === "/" ? "÷" : node.op;
        return `${left} ${symbol} ${right}`;
      }
    }
  };
  // One guarded walk first, so a cyclic or oversized tree is rejected instead
  // of overflowing the renderer's own recursion.
  walkFormula(root, () => {});
  return render(root);
}
