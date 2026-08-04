import { describe, expect, test } from "bun:test";

import { ApplicationError } from "../errors/application-error";
import { catalogConflictFrom } from "./catalog-constraints";

describe("catalogConflictFrom", () => {
  test("translates a direct PostgreSQL duplicate-name violation", () => {
    const result = catalogConflictFrom({
      code: "23505",
      constraint_name: "metric_definitions_namespace_live_name_key",
    });

    expect(result).toBeInstanceOf(ApplicationError);
    expect(result?.code).toBe("conflict");
    expect(result?.message).toBe("A metric with this name already exists in the selected namespace");
  });

  test("translates the PostgreSQL cause wrapped by Drizzle", () => {
    const result = catalogConflictFrom({
      message: "Failed query",
      cause: {
        code: "23505",
        constraint_name: "derived_metric_definitions_namespace_live_name_key",
      },
    });

    expect(result?.code).toBe("conflict");
    expect(result?.message).toBe("A derived metric with this name already exists in the selected namespace");
  });

  test("does not misclassify unrelated nested failures", () => {
    expect(catalogConflictFrom({ cause: { code: "23503", constraint_name: "foreign_key" } })).toBeNull();
  });
});
