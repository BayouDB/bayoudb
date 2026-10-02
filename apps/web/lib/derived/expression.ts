import { MAX_DERIVED_FORMULA_NODES, type DerivedFormulaNode } from "../db/metadata-types";

export type FormulaTextCompilation =
  | { ok: true; ast: DerivedFormulaNode; nodeCount: number; usedSlots: readonly number[] }
  /** `start`/`end` are half-open UTF-16 offsets into the source text. */
  | { ok: false; message: string; start: number; end: number };

type Lexeme =
  | { kind: "alias"; text: string; start: number; end: number }
  | { kind: "number"; value: number; start: number; end: number }
  | { kind: "operator"; op: "+" | "-" | "*" | "/"; start: number; end: number }
  | { kind: "open"; start: number; end: number }
  | { kind: "close"; start: number; end: number };

/** Display glyphs an operator can paste back in, mapped onto the ASCII tree. */
const OPERATOR_CHARACTERS: Record<string, "+" | "-" | "*" | "/"> = {
  "+": "+",
  "-": "-",
  "*": "*",
  "/": "/",
  "\u00d7": "*",
  "\u00f7": "/",
  "\u2212": "-",
};

const ALIAS_START = /[a-z_]/;
const ALIAS_BODY = /[a-z0-9_]/;
const DIGIT = /[0-9]/;
const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;

type LexFailure = { message: string; start: number; end: number };

function lexFormula(source: string): Lexeme[] | LexFailure {
  const lexemes: Lexeme[] = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (ALIAS_START.test(character)) {
      let end = index + 1;
      while (end < source.length && ALIAS_BODY.test(source[end]!)) end += 1;
      lexemes.push({ kind: "alias", text: source.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (DIGIT.test(character) || (character === "." && DIGIT.test(source[index + 1] ?? ""))) {
      const match = NUMBER.exec(source.slice(index))!;
      const end = index + match[0].length;
      const value = Number(match[0]);
      if (!Number.isFinite(value)) {
        return { message: `${match[0]} is not a finite number`, start: index, end };
      }
      lexemes.push({ kind: "number", value, start: index, end });
      index = end;
      continue;
    }
    const operator = OPERATOR_CHARACTERS[character];
    if (operator) {
      lexemes.push({ kind: "operator", op: operator, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (character === "(") {
      lexemes.push({ kind: "open", start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (character === ")") {
      lexemes.push({ kind: "close", start: index, end: index + 1 });
      index += 1;
      continue;
    }
    // Report the whole offending token, not its first character. A capitalised
    // alias is the common mistake, and complaining about `E` while silently
    // lexing `rrors` as an identifier would be actively misleading.
    const wordLike = /[A-Za-z0-9_]/.test(character);
    let end = index + 1;
    while (
      end < source.length
      && (wordLike
        ? /[A-Za-z0-9_]/.test(source[end]!)
        : !/\s/.test(source[end]!)
          && !/[A-Za-z0-9_]/.test(source[end]!)
          && !OPERATOR_CHARACTERS[source[end]!]
          && source[end] !== "("
          && source[end] !== ")")
    ) end += 1;
    return {
      message: `${source.slice(index, end)} is not a value, an operator, or a bracket`,
      start: index,
      end,
    };
  }
  return lexemes;
}

/**
 * Compile visible formula text into the typed AST.
 *
 * Recursive descent with the precedence the renderer assumes: `+`/`-` loosest,
 * `*`/`/` tighter, negation and grouping atomic. The 64-node budget is spent
 * while the tree is built rather than checked afterwards, so a pathological
 * expression is refused instead of constructed and then rejected.
 *
 * Implicit multiplication is deliberately unsupported: `2 errors` is far more
 * likely to be a typo than an intention, and guessing would silently change a
 * published number.
 */
export function compileFormulaExpression(
  expression: string,
  inputs: readonly { slot: number; alias: string }[],
): FormulaTextCompilation {
  if (!expression.trim()) return { ok: false, message: "Enter a formula", start: 0, end: 0 };
  if (expression.length > 2048) return { ok: false, message: "A formula holds at most 2048 characters", start: 0, end: expression.length };
  const lexed = lexFormula(expression);
  if (!Array.isArray(lexed)) return { ok: false, ...lexed };
  if (lexed.length > 256) return { ok: false, message: "This formula is too complex", start: 0, end: expression.length };
  if (!lexed.length) return { ok: false, message: "Enter a formula", start: 0, end: 0 };

  const slotByAlias = new Map(inputs.map((input) => [input.alias, input.slot]));
  const usedSlots = new Set<number>();
  let position = 0;
  let budget = MAX_DERIVED_FORMULA_NODES;
  let failure: LexFailure | null = null;

  const fail = (message: string, start: number, end: number): null => {
    failure ??= { message, start, end };
    return null;
  };
  const endOfInput = (): LexFailure => ({
    message: "A value is expected here",
    start: expression.length,
    end: expression.length,
  });
  const spend = <T extends DerivedFormulaNode>(node: T): T | null => {
    budget -= 1;
    if (budget < 0) {
      failure ??= {
        message: `A formula holds at most ${MAX_DERIVED_FORMULA_NODES} steps`,
        start: 0,
        end: expression.length,
      };
      return null;
    }
    return node;
  };

  const parseFactor = (): DerivedFormulaNode | null => {
    const token = lexed[position];
    if (!token) {
      failure ??= endOfInput();
      return null;
    }
    switch (token.kind) {
      case "alias": {
        const slot = slotByAlias.get(token.text);
        if (slot === undefined) return fail(`${token.text} is not one of the inputs`, token.start, token.end);
        position += 1;
        usedSlots.add(slot);
        return spend({ kind: "input", slot });
      }
      case "number":
        position += 1;
        return spend({ kind: "constant", value: token.value });
      case "open": {
        position += 1;
        const inner = parseExpression();
        if (!inner) return null;
        const closing = lexed[position];
        if (closing?.kind !== "close") {
          return fail("This group is never closed", token.start, token.end);
        }
        position += 1;
        return inner;
      }
      case "operator": {
        if (token.op !== "-") {
          return fail("A value is expected here, not an operator", token.start, token.end);
        }
        position += 1;
        const next = lexed[position];
        // `-2` with no gap is one negative constant; `- 2` and `-x` are a
        // negation applied to what follows. Keeping them distinct is what lets
        // the renderer round-trip a signed constant without changing its tree.
        if (next?.kind === "number" && next.start === token.end) {
          position += 1;
          return spend({ kind: "constant", value: -next.value });
        }
        const operand = parseFactor();
        return operand && spend({ kind: "negate", operand });
      }
      case "close":
        return fail("This bracket closes a group that was never opened", token.start, token.end);
    }
  };

  const parseBinary = (
    next: () => DerivedFormulaNode | null,
    operators: readonly ("+" | "-" | "*" | "/")[],
  ): DerivedFormulaNode | null => {
    let left = next();
    for (;;) {
      const token = lexed[position];
      if (!left || token?.kind !== "operator" || !operators.includes(token.op)) return left;
      position += 1;
      const right = next();
      if (!right) return null;
      left = spend({ kind: "binary", op: token.op, left, right });
      if (!left) return null;
    }
  };

  const parseTerm = (): DerivedFormulaNode | null => parseBinary(parseFactor, ["*", "/"]);
  const parseExpression = (): DerivedFormulaNode | null => parseBinary(parseTerm, ["+", "-"]);

  const ast = parseExpression();
  if (!ast) {
    const reported = failure ?? endOfInput();
    return { ok: false, ...reported };
  }
  const trailing = lexed[position];
  if (trailing) {
    return {
      ok: false,
      message: trailing.kind === "close"
        ? "This bracket closes a group that was never opened"
        : "An operator is needed before this",
      start: trailing.start,
      end: trailing.end,
    };
  }
  return {
    ok: true,
    ast,
    nodeCount: MAX_DERIVED_FORMULA_NODES - budget,
    usedSlots: [...usedSlots].sort((a, b) => a - b),
  };
}
