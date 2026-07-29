import { expect, test } from "bun:test";
import { GET as descriptorCatalog } from "../descriptors/[id]/catalog/route";
import { GET as descriptorCatalogPayload } from "../descriptors/[id]/catalog/[keyHash]/route";
import { PATCH as descriptorSampling } from "../descriptors/[id]/sampling/route";
import { GET as unmatchedSampling, PATCH as mutateUnmatchedSampling } from "./unmatched/route";
import { GET as unmatchedCatalog } from "./unmatched/catalog/route";
import { GET as unmatchedCatalogPayload } from "./unmatched/catalog/[keyHash]/route";

test("catalog routes authenticate before storage access and stay private", async () => {
  const descriptorParams = { params: Promise.resolve({ id: "not-a-uuid" }) };
  const payloadParams = { params: Promise.resolve({ id: "not-a-uuid", keyHash: "1" }) };

  for (const response of [
    await descriptorCatalog(new Request("http://localhost/api/control/descriptors/not-a-uuid/catalog"), descriptorParams),
    await descriptorCatalogPayload(new Request("http://localhost/api/control/descriptors/not-a-uuid/catalog/1"), payloadParams),
    await unmatchedCatalog(new Request("http://localhost/api/control/sampling/unmatched/catalog")),
    await unmatchedCatalogPayload(
      new Request("http://localhost/api/control/sampling/unmatched/catalog/1"),
      { params: Promise.resolve({ keyHash: "1" }) },
    ),
    await unmatchedSampling(new Request("http://localhost/api/control/sampling/unmatched")),
    await mutateUnmatchedSampling(new Request("http://localhost/api/control/sampling/unmatched", { method: "PATCH" })),
    await descriptorSampling(
      new Request("http://localhost/api/control/descriptors/not-a-uuid/sampling", { method: "PATCH" }),
      descriptorParams,
    ),
  ]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});
