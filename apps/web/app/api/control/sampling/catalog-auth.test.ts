import { POST as explore } from "./explore/route";
import { POST as discover } from "./discover/route";
import { expect, test } from "bun:test";
import { GET as descriptorCatalog } from "../descriptors/[id]/catalog/route";
import { GET as descriptorCatalogPayload } from "../descriptors/[id]/catalog/[keyHash]/route";
import { GET as unmatchedCatalog } from "./unmatched/catalog/route";
import { GET as unmatchedCatalogPayload } from "./unmatched/catalog/[keyHash]/route";

test("catalog routes authenticate before storage access and stay private", async () => {
  const descriptorParams = { params: Promise.resolve({ id: "not-a-uuid" }) };
  const payloadParams = { params: Promise.resolve({ id: "not-a-uuid", keyHash: "1" }) };

  for (const response of [
    await explore(new Request("http://localhost/api/control/sampling/explore", { method: "POST", body: "invalid json" })),
    await discover(new Request("http://localhost/api/control/sampling/discover", { method: "POST", body: "invalid json" })),
    await descriptorCatalog(new Request("http://localhost/api/control/descriptors/not-a-uuid/catalog"), descriptorParams),
    await descriptorCatalogPayload(new Request("http://localhost/api/control/descriptors/not-a-uuid/catalog/1"), payloadParams),
    await unmatchedCatalog(new Request("http://localhost/api/control/sampling/unmatched/catalog")),
    await unmatchedCatalogPayload(
      new Request("http://localhost/api/control/sampling/unmatched/catalog/1"),
      { params: Promise.resolve({ keyHash: "1" }) },
    ),
  ]) {
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});
