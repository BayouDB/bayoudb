import { sql } from "drizzle-orm";
import { namespaces } from "../lib/db/schema";
import { Admission } from "../lib/grpc/admission";
import assert from "node:assert/strict";
import {
  createQueryPool,
  withTenantUsing,
  queryContext,
  getDb,
} from "../lib/db/client";
import {
  listVersionMetadata,
  definitionPages,
  namespacePage,
} from "../lib/query/metadata";

async function main() {
  const [namespaceId, base, derived] = process.argv.slice(2);
  const pool = createQueryPool(1);
  const cancelPool = createQueryPool(1);
  try {
    const ids = [
      "00000000-0000-4000-8000-000000000001",
      "ffffffff-ffff-4fff-bfff-ffffffffffff",
    ];
    await withTenantUsing(pool, "default", async () => {
      await getDb()
        .insert(namespaces)
        .values([
          { tenantId: "default", id: ids[1], name: "alpha" },
          { tenantId: "default", id: ids[0], name: "zulu" },
        ]);
      let cursor;
      for (const id of [namespaceId, ...ids]) {
        const page = await namespacePage(cursor, 1);
        assert.equal(page.length, 1);
        cursor = page[0]!;
        assert.equal(cursor.id, id);
        assert.equal(cursor.isDefault, id === namespaceId);
      }
      assert.deepEqual(await namespacePage(cursor, 1), []);
    });
    const entries = await Array.fromAsync(
      definitionPages(
        namespaceId!,
        (run) => withTenantUsing(pool, "default", run),
        1,
      ),
    );
    assert.deepEqual(
      entries.map((row) => [row.name, row.kind, row.definitionId]),
      [
        ["durations", "derived_metric", derived],
        ["durations", "metric", base],
      ],
    );
    const paged = definitionPages(
      namespaceId!,
      (run) => withTenantUsing(pool, "default", run),
      1,
    );
    assert.equal((await paged.next()).value?.definitionId, derived);
    await withTenantUsing(pool, "default", async () => {
      await getDb().execute(
        sql`update derived_metric_definitions set name='zzz' where id=${derived}`,
      );
      await getDb().execute(
        sql`update metric_definitions set name='aaa' where id=${base}`,
      );
    });
    assert.deepEqual(
      (await Array.fromAsync(paged)).map((row) => row.definitionId),
      [base],
    );
    const controller = new AbortController();
    const reason = new Error("cancel between statements");
    await assert.rejects(
      queryContext.run(
        {
          signal: controller.signal,
          deadline: Infinity,
          canceller: cancelPool,
          systemAdmission: new Admission(1),
        },
        () =>
          withTenantUsing(pool, "default", async () => {
            await getDb().execute(sql`select 1`);
            controller.abort(reason);
            await getDb().execute(sql`select 1/0`);
          }),
      ),
      (err) => err === reason,
    );
    for (const kind of ["metric", "derived_metric"] as const) {
      const definitionId = kind === "metric" ? base : derived;
      const load = (after: number, id = definitionId) =>
        withTenantUsing(pool, "default", () =>
          listVersionMetadata(
            namespaceId!,
            { definitionId: id!, kind },
            { after, size: 1 },
          ),
        );
      for (const after of [0, 1, 2]) {
        const page = await load(after);
        assert.deepEqual(
          page.map((v) => v.version),
          after === 2 ? [] : [after + 1],
        );
      }
      await assert.rejects(load(0, crypto.randomUUID()), { code: "not_found" });
      if (kind === "metric") {
        const move = (id: string) =>
          withTenantUsing(pool, "default", async () => {
            await getDb().execute(
              sql`update metric_definitions set namespace_id=${id} where id=${base}`,
            );
          });
        const [first] = await load(0);
        assert.equal(first!.version, 1);
        await move(ids[0]!);
        await assert.rejects(load(first!.version), { code: "not_found" });
        await move(namespaceId!);
        await withTenantUsing(pool, "default", async () => {
          await getDb().execute(
            sql`update metric_definitions set deleted_at=now() where id=${base}`,
          );
        });
        assert.equal((await load(1))[0]?.version, 2);
        assert.deepEqual(await load(2), []);
      }
    }
  } finally {
    await pool.$client.end();
    await cancelPool.$client.end();
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
