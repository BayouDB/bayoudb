export type TaggedScalar =
  | { type: "string"; value: string }
  /** Canonical, non-exponent decimal string; never a JavaScript number. */
  | { type: "number"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "null" };

export type DescriptorSelector = {
  path: string;
  expected: TaggedScalar;
};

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
