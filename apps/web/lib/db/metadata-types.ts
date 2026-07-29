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
