import { service } from "grpc-health-check";
import { connect } from "node:http2";
import { once } from "node:events";
import assert from "node:assert/strict";
import * as grpc from "@grpc/grpc-js";
import { sendResponse } from "../lib/grpc/response";
import { registerHealth } from "../lib/grpc/health";
import { Admission } from "../lib/grpc/admission";

async function main() {
  const server = new grpc.Server();
  const drain = registerHealth(server);
  const pool = new Admission(1);
  for (let i = 0; i < 3; i++) pool.reserve();
  let expired = 0;
  let failed = false;
  const path = "/test.Stream/Read";
  const bytes = (b: Buffer) => b;
  const read: grpc.handleServerStreamingCall<Buffer, Buffer> = async (call) => {
    const release = pool.reserve();
    assert.ok(release);
    const controller = new AbortController();
    try {
      await sendResponse(
        call,
        expired === 2
          ? []
          : (async function* () {
              yield Buffer.alloc(512 * 1024);
              if (expired === 1) throw Error("page failed");
            })(),
        controller.signal,
        () => {
          expired++;
          controller.abort();
        },
        expired === 0 ? 30000 : 150,
        undefined,
        () => {
          failed = true;
          call.emit("error", {
            code: grpc.status.INTERNAL,
            details: "page failed",
          });
        },
      );
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      release();
    }
  };
  server.addService(
    {
      read: {
        path,
        requestStream: false,
        responseStream: true,
        requestSerialize: bytes,
        requestDeserialize: bytes,
        responseSerialize: bytes,
        responseDeserialize: bytes,
      },
    },
    { read },
  );
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (e, p) => (e ? reject(e) : resolve(p)),
    ),
  );
  const session = connect("http://127.0.0.1:" + port, {
    settings: { initialWindowSize: 0 },
  });
  const request = (deadline = false, route = path) => {
    const rpc = session.request({
      ":method": "POST",
      ":path": route,
      "content-type": "application/grpc",
      te: "trailers",
      ...(deadline ? { "grpc-timeout": "150m" } : {}),
    });
    rpc.end(Buffer.alloc(5));
    return rpc;
  };
  const Health = grpc.makeGenericClientConstructor(service, "Health");
  const probes = new Health(
    "127.0.0.1:" + port,
    grpc.credentials.createInsecure(),
  );
  const unary = (method: "check" | "list", name = "") =>
    new Promise<unknown>((resolve, reject) => {
      probes[method]!(
        { service: name },
        { deadline: Date.now() + 1000 },
        (error: grpc.ServiceError | null, reply: unknown) =>
          error ? reject(error) : resolve(reply),
      );
    });
  async function verifyProbes(status: string) {
    assert.deepEqual(await unary("check"), { status });
    assert.deepEqual(await unary("list"), { statuses: { "": { status } } });
    await assert.rejects(unary("check", "unknown"), {
      code: grpc.status.NOT_FOUND,
    });
  }
  const normal = connect("http://127.0.0.1:" + port);
  const timer = setTimeout(() => {
    normal.destroy();
    session.destroy();
    throw Error("stalled transport failed to close");
  }, 5000);
  try {
    await verifyProbes("SERVING");
    const stalled = request(true);
    stalled.resume();
    await once(stalled, "close");
    assert.equal(expired, 1);
    assert.ok(stalled.rstCode);
    const broken = request();
    broken.resume();
    await once(broken, "close");
    assert.equal(expired, 2);
    assert.ok(broken.rstCode);
    assert.ok(failed);
    const next = request();
    const ended = once(next, "end");
    next.resume();
    const [headers] = await once(next, "response");
    assert.equal(headers["grpc-status"], "0");
    await ended;
    const health = {
      ":method": "POST",
      ":path": "/grpc.health.v1.Health/Watch",
      "content-type": "application/grpc",
      te: "trailers",
    };
    const late = normal.request({ ...health, "grpc-timeout": "50m" });
    late.write(Buffer.alloc(5));
    late.resume();
    const [status] = await once(late, "response");
    assert.equal(status["grpc-status"], String(grpc.status.DEADLINE_EXCEEDED));
    const lateClosed = once(late, "close");
    late.end();
    await lateClosed;
    const healthy = normal.request(health);
    healthy.end(Buffer.alloc(5));
    await once(healthy, "data");
    const healthyClosed = once(healthy, "close");
    const watch = request(false, health[":path"]);
    watch.resume();
    await once(watch, "response");
    const closed = once(watch, "close");
    assert.equal(drain(), 2);
    await verifyProbes("NOT_SERVING");
    probes.close();
    await Promise.all([
      closed,
      healthyClosed,
      new Promise<void>((resolve, reject) =>
        server.tryShutdown((error) => (error ? reject(error) : resolve())),
      ),
    ]);
    assert.ok(watch.rstCode);
  } finally {
    clearTimeout(timer);
    probes.close();
    normal.destroy();
    session.destroy();
    server.forceShutdown();
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
