export type TaggedScalar =
  | { type: "string"; value: string }
  /** Canonical, non-exponent decimal string; never a JavaScript number. */
  | { type: "number"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "null" };

/**
 * A selector is either a **match** (the path holds one exact tagged scalar) or
 * a **key** (the path holds any scalar and contributes to the sample key
 * tuple). A key selector carries no `expected` property at all; `{"type":
 * "null"}` is a match on exact JSON null and is a different thing.
 */
export type DescriptorSelector = {
  path: string;
  expected?: TaggedScalar;
};

export function isKeySelector(selector: DescriptorSelector): boolean {
  return selector.expected === undefined;
}

/**
 * Values a `(definition, descriptor)` association accepts at one of that
 * descriptor's **key** paths. Binding a match selector is invalid: its value is
 * already pinned, so a binding could only agree redundantly or contradict and
 * silently schedule nothing.
 */
export type KeyBindingEntry = {
  path: string;
  values: TaggedScalar[];
};

/**
 * One scheduling association. `keyBinding` absent means *every* value on that
 * descriptor's index — the right default for an all-match descriptor, which has
 * no key paths to bind. Absence is the encoding, never `null`: the column is
 * SQL NULL and the snapshot omits the property entirely.
 */
export type DefinitionDescriptor = {
  descriptorId: string;
  keyBinding?: KeyBindingEntry[];
};

/**
 * Cap on a single association's binding cross product, so a binding cannot make
 * engine index construction unbounded. Mirrors `MAX_BINDING_COMBINATIONS` in
 * `bayou-core`; the two must agree or the control plane will accept a binding
 * the engine then refuses to install.
 */
export const MAX_BINDING_COMBINATIONS = 1024;

export type LabelDeclaration = {
  name: string;
  path: string;
};

export type TimestampEncoding = "epochSeconds" | "epochMillis" | "iso8601";
export type TimestampFailurePolicy = "wallClockFallback" | "rejectOutput";

export type TimestampSource =
  | { kind: "wallClock" }
  | {
      kind: "field";
      path: string;
      encoding: TimestampEncoding;
      onFailure: TimestampFailurePolicy;
    };
