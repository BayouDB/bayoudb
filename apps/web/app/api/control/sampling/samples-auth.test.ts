import { expect, test } from "bun:test";
import { GET as descriptorSamples } from "../descriptors/[id]/samples/route";
import { PATCH as descriptorSampling } from "../descriptors/[id]/sampling/route";
import { GET as unmatchedSampling, PATCH as mutateUnmatchedSampling } from "./unmatched/route";
import { GET as unmatchedSamples } from "./unmatched/samples/route";

test("sample payload routes authenticate before storage access and stay private", async () => {
  const descriptor = await descriptorSamples(
    new Request("http://localhost/api/control/descriptors/not-a-uuid/samples"),
    { params: Promise.resolve({ id: "not-a-uuid" }) },
  );
  expect(descriptor.status).toBe(401);
  expect(descriptor.headers.get("cache-control")).toBe("private, no-store");

  const unmatched = await unmatchedSamples(
    new Request("http://localhost/api/control/sampling/unmatched/samples"),
  );
  expect(unmatched.status).toBe(401);
  expect(unmatched.headers.get("cache-control")).toBe("private, no-store");

  for (const response of [
    await unmatchedSampling(new Request("http://localhost/api/control/sampling/unmatched")),
    await mutateUnmatchedSampling(new Request("http://localhost/api/control/sampling/unmatched", { method: "PATCH" })),
    await descriptorSampling(
      new Request("http://localhost/api/control/descriptors/not-a-uuid/sampling", { method: "PATCH" }),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    ),
  ]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});
