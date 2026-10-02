import { afterEach, describe, expect, test } from "bun:test";
import { encryptPassword, decryptPassword } from "./secrets";
import { connectionUrl, parseConnection, identifier } from "./validation";
import { inspectStorage, normalizeSql, STORAGE_SCHEMA } from "./provision";
const input = {
  name: "Local",
  host: "127.0.0.1",
  port: 8123,
  secure: false,
  database: "bayou_test",
  username: "bayou",
  password: "never-return-this",
};
const originalKey = process.env.BAYOU_STORAGE_ENCRYPTION_KEY;
afterEach(() => {
  if (originalKey === undefined)
    delete process.env.BAYOU_STORAGE_ENCRYPTION_KEY;
  else process.env.BAYOU_STORAGE_ENCRYPTION_KEY = originalKey;
});

describe("storage secrets", () => {
  test("encrypts with unique nonces and binds authentication to connection identity", () => {
    process.env.BAYOU_STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
      "base64",
    );
    const first = encryptPassword("a", input.password);
    expect(first).not.toContain(input.password);
    expect(first).not.toBe(encryptPassword("a", input.password));
    expect(decryptPassword("a", first)).toBe(input.password);
    expect(() => decryptPassword("b", first)).toThrow("could not be decrypted");
    const shortened = first.split(":");
    shortened[2] = Buffer.from(shortened[2]!, "base64")
      .subarray(0, 4)
      .toString("base64");
    expect(() => decryptPassword("a", shortened.join(":"))).toThrow(
      "could not be decrypted",
    );
    const parts = first.split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decryptPassword("a", parts.join(":"))).toThrow(
      "could not be decrypted",
    );
  });
  test("missing or changed encryption keys fail closed", () => {
    delete process.env.BAYOU_STORAGE_ENCRYPTION_KEY;
    expect(() => encryptPassword("a", "secret")).toThrow("32-byte key");
    process.env.BAYOU_STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString(
      "base64",
    );
    const ciphertext = encryptPassword("a", "secret");
    process.env.BAYOU_STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString(
      "base64",
    );
    expect(() => decryptPassword("a", ciphertext)).toThrow(
      "could not be decrypted",
    );
  });
});

test("connection inputs cannot inject URL credentials, query strings, or SQL identifiers", () => {
  for (const host of [
    "https://example.com",
    "user:pass@example.com",
    "example.com/path",
    "example.com?x=y",
    "example.com#x",
    "example.com:8443",
  ]) {
    expect(() => parseConnection({ ...input, host })).toThrow();
  }
  expect(connectionUrl(parseConnection({ ...input, host: "::1" }))).toBe(
    "http://[::1]:8123",
  );
  expect(identifier("a`b\\c")).toBe("`a\\`b\\\\c`");
  expect(normalizeSql("SELECT 'a b'")).not.toBe(normalizeSql("SELECT 'ab'"));
});

function fixture(
  options: {
    exists?: boolean;
    incompatible?: boolean;
    failCreate?: string;
  } = {},
) {
  let exists = options.exists ?? true;
  const present = new Map<string, (typeof STORAGE_SCHEMA)[number]>();
  if (exists)
    for (const object of STORAGE_SCHEMA) present.set(object.name, object);
  const calls: string[] = [];
  const fetcher = (async (_url: unknown, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    const query = String(init.body);
    calls.push(query);
    const json = (rows: unknown[]) =>
      new Response(rows.map((row) => JSON.stringify(row)).join("\n"));
    if (query.startsWith("SELECT count() FROM system.databases"))
      return new Response(exists ? "1" : "0");
    if (query.startsWith("CREATE DATABASE")) {
      exists = true;
      return new Response("");
    }
    if (query.startsWith("CREATE ")) {
      const object = STORAGE_SCHEMA.find((object) => object.sql === query)!;
      if (options.failCreate === object.name)
        return new Response("password=oops", { status: 500 });
      present.set(object.name, object);
      return new Response("");
    }
    if (query.includes("FROM system.tables"))
      return json(
        [...present.values()].map((object) => ({
          name: object.name,
          engine:
            options.incompatible && object.name === "metrics"
              ? "MergeTree"
              : (object.engine?.replace(/\(.*/, "") ?? "MaterializedView"),
          sorting_key: object.orderBy ?? "",
          partition_key: object.partitionBy ?? "",
          create_table_query: object.sql,
          as_select: object.select ?? "",
        })),
      );
    const object = [...present.values()].find((object) =>
      query.includes(`table = '${object.name}'`),
    );
    if (query.includes("FROM system.columns"))
      return json(
        object!.columns!.map((column) => ({
          name: column.name,
          type: column.type,
          default_kind: column.default ? "DEFAULT" : "",
          default_expression: column.default,
        })),
      );
    if (query.includes("FROM system.data_skipping_indices"))
      return json(
        object!.indexes!.map((index) => {
          const m = index.match(
            /^INDEX (\w+) (.*?) TYPE (.*?) GRANULARITY (\d+)$/,
          )!;
          return {
            name: m[1],
            expr: m[2],
            type_full: m[3],
            granularity: Number(m[4]),
          };
        }),
      );
    if (query.startsWith("EXPLAIN SYNTAX"))
      return new Response(query.slice("EXPLAIN SYNTAX".length));
    if (query.startsWith("CHECK GRANT")) return new Response("1");
    throw new Error(`Unhandled fixture query ${query}`);
  }) as typeof fetch;
  return { calls, fetcher, present };
}

test("test is read-only; initialization creates only missing objects and retries preserve prior objects", async () => {
  const f = fixture({ exists: false });
  expect(
    (await inspectStorage(input, false, f.fetcher)).missingObjects,
  ).toHaveLength(STORAGE_SCHEMA.length);
  expect(f.calls.some((q) => q.startsWith("CREATE"))).toBe(false);
  expect(
    (await inspectStorage(input, true, f.fetcher)).missingObjects,
  ).toHaveLength(0);
  const creations = f.calls.filter((q) => q.startsWith("CREATE")).length;
  await inspectStorage(input, true, f.fetcher);
  expect(f.calls.filter((q) => q.startsWith("CREATE"))).toHaveLength(creations);
  expect(f.calls.some((q) => /^(DROP|TRUNCATE|ALTER)/.test(q))).toBe(false);
});

test("incompatible existing data is rejected before any DDL", async () => {
  const f = fixture({ incompatible: true });
  await expect(inspectStorage(input, true, f.fetcher)).rejects.toThrow(
    "incompatible",
  );
  expect(f.calls.some((q) => q.startsWith("CREATE"))).toBe(false);
});

test("partial creation reports sanitized errors without rolling back created tables", async () => {
  const options = { exists: false, failCreate: "metrics_ingest_strings" };
  const f = fixture(options);
  await expect(inspectStorage(input, true, f.fetcher)).rejects.toThrow(
    "Check the endpoint",
  );
  expect(f.present.has("metrics")).toBe(true);
  options.failCreate = "";
  await expect(inspectStorage(input, true, f.fetcher)).resolves.toMatchObject({
    missingObjects: [],
  });
  expect(
    f.calls.filter((q) => q.startsWith("CREATE TABLE IF NOT EXISTS metrics\n")),
  ).toHaveLength(1);
});

test("Cloud MergeTree equivalents preserve the same semantic checks", async () => {
  const f = fixture();
  for (const [name, object] of f.present) {
    if (object.columns && object.engine.includes("MergeTree"))
      f.present.set(name, {
        ...object,
        engine: `Shared${object.engine}`,
        sql: object.sql.replace(/ENGINE = (\w*MergeTree)/, "ENGINE = Shared$1"),
      });
  }
  await expect(inspectStorage(input, false, f.fetcher)).resolves.toMatchObject({
    missingObjects: [],
  });
});

test("wrong sketch accuracy, projection, or column type is refused before creating missing objects", async () => {
  for (const change of [
    "accuracy",
    "projection",
    "type",
    "ttl",
    "key",
  ] as const) {
    const f = fixture();
    f.present.delete("event_key_samples");
    if (change === "accuracy" || change === "projection") {
      const object = f.present.get("mv_metrics_ingest")!;
      if (!object.select) throw new Error("view fixture is missing");
      f.present.set(object.name, {
        ...object,
        select: object.select!.replace(
          change === "accuracy" ? "0.01" : "sumState(value)",
          change === "accuracy" ? "0.2" : "sumState(value * 2)",
        ),
      });
    } else {
      const object = f.present.get("metrics")!;
      if (!object.columns) throw new Error("table fixture is missing");
      f.present.set(object.name, {
        ...object,
        ...(change === "type"
          ? {
              columns: object.columns!.map((column) =>
                column.name === "label_hash"
                  ? { ...column, type: "UInt64" }
                  : column,
              ),
            }
          : {}),
        ...(change === "ttl"
          ? {
              sql: object.sql.replace(/;$/, " TTL bucket_ts + INTERVAL 1 DAY;"),
            }
          : {}),
        ...(change === "key" ? { orderBy: "metric_id" } : {}),
      });
    }
    await expect(inspectStorage(input, true, f.fetcher)).rejects.toThrow(
      "incompatible",
    );
    expect(f.calls.some((query) => query.startsWith("CREATE"))).toBe(false);
  }
});
