import { Admission } from "./admission";
import * as grpc from "@grpc/grpc-js";
import { registerHealth } from "./health";
import {
  ExecutionTimer,
  inactiveCall,
  encodeResponse,
  sendResponse,
  versionPages,
  catalogPages,
} from "./response";
import { authorizeQueryKey } from "../auth/query-key";
import {
  queryContext,
  SYSTEM_POOL_SIZE,
  withTenantUsing,
  createQueryPool,
  type Database,
} from "../db/client";
import {
  ResourceLimitError,
  validationError,
} from "../errors/application-error";
import { queryCancellation } from "../clickhouse/client";
import { failure } from "./failure";
import {
  checkResult,
  MAX_REQUEST_BYTES,
  MAX_RESULT_BYTES,
} from "../query/budget";
import { executeQuery } from "../query/service";
import { executeAnalysis } from "../query/analysis-service";
import { executeChartEquation } from "../query/equation-service";
import { executeGrafanaQuery } from "../integrations/grafana-query";
import * as catalog from "../query/metadata";
import * as p from "./generated/query";
import * as adapter from "./adapter";

const status = grpc.status;
function uuid(id: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))
    throw validationError({ id: ["must be a UUID"] });
  return id.toLowerCase();
}
function checked<T>(value: T) {
  checkResult(value);
  return value;
}

const systemAdmission = new Admission(SYSTEM_POOL_SIZE);

type Evaluate = <T>(run: () => Promise<T>) => Promise<T>;
type Methods<S> = {
  [K in keyof S]: S[K] extends grpc.MethodDefinition<infer I, infer O>
    ? (
        request: I,
        evaluate: Evaluate,
      ) => Promise<Iterable<O> | AsyncIterable<O>>
    : never;
};
function register<S extends grpc.ServiceDefinition>(
  server: grpc.Server,
  pool: Database,
  canceller: Database,
  admission: Admission,
  service: S,
  methods: Methods<S>,
) {
  const raw: Record<string, grpc.ServiceDefinition[string]> = {};
  const handlers: grpc.UntypedServiceImplementation = {};
  for (const [name, method] of Object.entries(service)) {
    // Retain the bounded wire bytes until the machine credential has been checked.
    raw[name] = {
      ...method,
      requestDeserialize: (bytes: Buffer) => bytes,
      responseSerialize: (bytes: Buffer) => bytes,
    };
    const handle: grpc.handleServerStreamingCall<Buffer, Buffer> = async (
      call,
    ) => {
      if (inactiveCall(call)) return;
      const start = performance.now(),
        controller = new AbortController(),
        { signal } = controller;
      const progress = {
        start,
        bytes: 0,
        firstMs: undefined as number | undefined,
      };
      const timer = new ExecutionTimer();
      let summary: p.Summary | undefined,
        code = status.OK;
      // A transport cancellation can precede settlement of a DB lookup.
      // Retain capacity until both the handler and transport have finished.
      let expired = false;
      let settled = false;
      let recorded = false;
      const release = admission.reserve();
      function complete() {
        if (recorded) return;
        recorded = true;
        if (settled) release?.();
        console.info(
          JSON.stringify({
            rpc: method.path,
            code: signal.aborted
              ? expired || Date.now() >= Number(call.getDeadline())
                ? status.DEADLINE_EXCEEDED
                : status.CANCELLED
              : code,
            bytes: progress.bytes,
            firstMs: progress.firstMs,
            executionMs: timer.milliseconds,
            durationMs: performance.now() - start,
            evaluated: summary,
          }),
        );
      }
      call.once("finish", complete);
      call.once("close", () => {
        if (!call.writableFinished) controller.abort();
        complete();
      });
      call.once("cancelled", () => {
        controller.abort();
        complete();
      });
      try {
        if (!release)
          throw new ResourceLimitError({
            query: ["Too many concurrent queries"],
          });
        const credentials = call.metadata.get("authorization");
        const rpc = {
          signal,
          deadline: Number(call.getDeadline()),
          canceller,
          systemAdmission,
        };
        const principal = await timer.measure(() =>
          queryContext.run(rpc, () =>
            authorizeQueryKey(
              credentials.length === 1 ? String(credentials[0]) : undefined,
            ),
          ),
        );
        signal.throwIfAborted();
        let request;
        try {
          request = method.requestDeserialize(call.request);
        } catch {
          throw validationError({ body: ["Invalid protobuf"] });
        }
        const evaluate: Evaluate = (run) =>
          timer.measure(() =>
            admission.run(signal, () =>
              queryContext.run(rpc, () =>
                queryCancellation.run(signal, () =>
                  withTenantUsing(pool, principal.tenantId, () => {
                    signal.throwIfAborted();
                    return run();
                  }),
                ),
              ),
            ),
          );
        const output = await methods[name](request, evaluate);
        const encode = (item: unknown) => {
          const event = (item as p.Result).event;
          if (event?.$case === "summary") summary = event.value;
          return method.responseSerialize(item);
        };
        // Catalog discovery streams independent entries, not a query result.
        const messages = Object.is(service, p.CatalogServiceService)
          ? (async function* () {
              for await (const item of output) {
                const message = encode(item);
                if (message.length > MAX_RESULT_BYTES)
                  throw new ResourceLimitError({
                    catalog: ["Catalog entry exceeds 8 MiB"],
                  });
                yield message;
              }
            })()
          : encodeResponse(output as Iterable<unknown>, encode);
        await sendResponse(
          call,
          messages,
          signal,
          () => {
            expired = true;
            controller.abort();
            complete();
          },
          undefined,
          progress,
          (error) => {
            const err = failure(error, Number(call.getDeadline()));
            code = err.code;
            call.emit("error", err);
          },
        );
      } catch (error) {
        if (!signal.aborted) {
          const err = failure(error, Number(call.getDeadline()));
          code = err.code;
          call.emit("error", err);
          complete();
        }
      } finally {
        settled = true;
        if (recorded) release?.();
      }
    };
    handlers[name] = handle;
  }
  server.addService(raw, handlers);
}
export function createQueryServer() {
  const size = Number(process.env.BAYOU_QUERY_POOL_SIZE ?? 10);
  const pool = createQueryPool(size);
  const admission = new Admission(size);
  const canceller = createQueryPool(2);
  const server = new grpc.Server({
    "grpc.max_receive_message_length": MAX_REQUEST_BYTES,
  });
  const drainHealth = registerHealth(server);
  register(server, pool, canceller, admission, p.CatalogServiceService, {
    listNamespaces: async (_, evaluate) =>
      catalogPages<catalog.NamespaceSummary>((after, size) =>
        evaluate(() => catalog.namespacePage(after, size)),
      ),
    listDefinitions: async (q, evaluate) => {
      const ns = await evaluate(() =>
        catalog.getNamespaceSummary(uuid(q.namespaceId), {
          requireLive: true,
        }),
      );
      return (async function* () {
        for await (const d of catalog.definitionPages(ns.id, evaluate))
          yield adapter.definition(ns, d);
      })();
    },
    listVersions: async (q, evaluate) => {
      if (q.kind !== p.Kind.METRIC && q.kind !== p.Kind.DERIVED_METRIC)
        throw validationError({ kind: ["Expected metric or derived metric"] });
      const ns = await evaluate(() =>
        catalog.getNamespaceSummary(uuid(q.namespaceId), {
          requireLive: false,
        }),
      );
      const source = {
        kind:
          q.kind === p.Kind.METRIC
            ? ("metric" as const)
            : ("derived_metric" as const),
        definitionId: uuid(q.definitionId),
      };
      return versionPages(async (after, size) => {
        const versions = await evaluate(() =>
          catalog.listVersionMetadata(ns.id, source, { after, size }),
        );
        return versions.map((v) =>
          adapter.versionInfo(ns, source.definitionId, v),
        );
      });
    },
  });
  register(server, pool, canceller, admission, p.QueryServiceService, {
    query: (q, evaluate) =>
      evaluate(async () =>
        adapter.results(
          checked(await executeQuery(adapter.query(q))),
          q.window!,
        ),
      ),
    queryEquation: (q, evaluate) =>
      evaluate(async () =>
        adapter.results(
          checked(await executeChartEquation(adapter.equation(q))),
          q.window!,
        ),
      ),
    analyze: (q, evaluate) =>
      evaluate(async () =>
        adapter.results(
          checked(await executeAnalysis(adapter.analysis(q))),
          q.window!,
        ),
      ),
  });
  register(server, pool, canceller, admission, p.GrafanaServiceService, {
    evaluate: (q, evaluate) =>
      evaluate(async () =>
        (
          await executeGrafanaQuery(adapter.grafana(q), {
            execute: executeQuery,
            executeEquation: executeChartEquation,
            executeAnalysis,
          })
        ).frames.map(adapter.frame),
      ),
  });
  return { server, drainHealth, pool, canceller };
}
