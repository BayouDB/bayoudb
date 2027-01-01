import * as grpc from "@grpc/grpc-js";
import * as wire from "../lib/grpc/generated/query";
import { timestamp } from "../lib/grpc/time";
import assert from "node:assert/strict";

async function main() {
  const address = process.env.BAYOU_TEST_ADDRESS!;
  const [a, b]: { namespaceId: string; definition: string; key: string }[] =
    JSON.parse(process.env.BAYOU_TEST_TARGETS!);
  async function collect<T>(stream: grpc.ClientReadableStream<T>) {
    const rows: T[] = [];
    for await (const row of stream) rows.push(row);
    return rows;
  }

  const catalog = new wire.CatalogServiceClient(
    address,
    grpc.credentials.createInsecure(),
  );
  const service = new wire.QueryServiceClient(
    address,
    grpc.credentials.createInsecure(),
  );
  const raw = new grpc.Client(address, grpc.credentials.createInsecure());
  try {
    const credential = new grpc.Metadata();
    credential.set("authorization", "Bearer " + a.key);
    if (process.env.BAYOU_TEST_RETIRED === "true") {
      const owner = new grpc.Metadata();
      owner.set("authorization", "Bearer " + b.key);
      const ref = {
        namespaceId: b.namespaceId,
        definitionId: b.definition,
        kind: wire.Kind.METRIC,
      };
      const options = { deadline: Date.now() + 5000 };
      assert.deepEqual(
        await collect(
          catalog.listDefinitions(
            { namespaceId: b.namespaceId },
            owner,
            options,
          ),
        ),
        [],
      );
      const versions = await collect(catalog.listVersions(ref, owner, options));
      assert.deepEqual(
        versions.map((v) => [v.definitionId, v.version]),
        [[b.definition, 1]],
      );
      await assert.rejects(
        collect(catalog.listVersions(ref, credential, options)),
        { code: grpc.status.NOT_FOUND },
      );
      return;
    }
    const malformed = Buffer.concat([
      wire.QueryRequest.encode(
        wire.QueryRequest.create({
          window: {
            namespaceId: a.namespaceId,
            start: timestamp(new Date(0)),
            end: timestamp(new Date(30000)),
          },
          source: {
            $case: "metric",
            value: {
              definitionId: a.definition,
              aggregation: {
                function: { $case: "scalar", value: wire.Scalar.COUNT },
              },
            },
          },
        }),
      ).finish(),
      Buffer.from([0]),
      wire.QueryRequest.encode(
        wire.QueryRequest.create({
          filters: [{ op: wire.Predicate.IN, label: "region", values: ["x"] }],
        }),
      ).finish(),
    ]);
    for (const method of [
      ...Object.values(wire.CatalogServiceService),
      ...Object.values(wire.QueryServiceService),
      ...Object.values(wire.GrafanaServiceService),
    ]) {
      const call = (metadata: grpc.Metadata, bytes: Buffer) =>
        collect(
          raw.makeServerStreamRequest(
            method.path,
            (data: Buffer) => data,
            (b) => b,
            bytes,
            metadata,
            { deadline: Date.now() + 5000 },
          ),
        );
      if (method.path === wire.CatalogServiceService.listNamespaces.path) {
        // Unknown length-delimited field 15 pads the empty request.
        const padded = (extra: number) =>
          Buffer.concat([
            Buffer.from([122, 252 + extra, 255, 3]),
            Buffer.alloc(65532 + extra),
          ]);
        const exact = padded(0);
        assert.equal(exact.length, 65536);
        const rows = await call(credential, exact);
        assert.equal(wire.Namespace.decode(rows[0]!).id, a.namespaceId);
        await assert.rejects(call(credential, padded(1)), {
          code: grpc.status.RESOURCE_EXHAUSTED,
        });
      }
      for (const key of ["", "Bearer byu_wrong", "Bearer byq_invalid"]) {
        const auth = new grpc.Metadata();
        if (key) auth.set("authorization", key);
        await assert.rejects(call(auth, malformed), {
          code: grpc.status.UNAUTHENTICATED,
        });
      }
      if (method.path === wire.QueryServiceService.query.path) {
        await assert.rejects(call(credential, Buffer.from([0x22, 1, 0xff])), {
          code: grpc.status.INVALID_ARGUMENT,
        });
      }
      await assert.rejects(call(credential, malformed), {
        code: grpc.status.INVALID_ARGUMENT,
      });
    }

    for (const [own, other, value] of [
      [a, b, 3],
      [b, a, 7],
    ] as const) {
      const auth = new grpc.Metadata();
      auth.set("authorization", "Bearer " + own.key);
      const scopes = await collect(
        catalog.listNamespaces({}, auth, { deadline: Date.now() + 10000 }),
      );
      assert.deepEqual(
        scopes.map((n) => n.id),
        [own.namespaceId],
      );
      const read = (target: typeof a) =>
        collect(
          service.query(
            wire.QueryRequest.create({
              window: {
                namespaceId: target.namespaceId,
                timeMode: wire.TimeMode.RANGE,
                start: timestamp(new Date(Date.now() - 120_000)),
                end: timestamp(new Date(Date.now() + 60_000)),
              },
              source: {
                $case: "metric",
                value: {
                  definitionId: target.definition,
                  aggregation: {
                    function: { $case: "scalar", value: wire.Scalar.SUM },
                  },
                },
              },
            }),
            auth,
            { deadline: Date.now() + 10000 },
          ),
        );
      const rows: wire.Result[] = await read(own);
      assert.deepEqual(
        rows.flatMap((row) =>
          row.event?.$case === "chunk"
            ? row.event.value.points.map((pt) => pt.value)
            : [],
        ),
        [value],
      );
      await assert.rejects(read(other), { code: grpc.status.NOT_FOUND });
      await assert.rejects(
        collect(
          catalog.listDefinitions({ namespaceId: other.namespaceId }, auth, {
            deadline: Date.now() + 10000,
          }),
        ),
        { code: grpc.status.NOT_FOUND },
      );
    }
  } finally {
    raw.close();
    service.close();
    catalog.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
