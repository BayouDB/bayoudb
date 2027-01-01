import { constants } from "node:http2";
import { inactiveCall, transportOf } from "./response";
import * as grpc from "@grpc/grpc-js";
import { service } from "grpc-health-check";

type Request = { service: string };
type Reply = { status: "SERVING" | "NOT_SERVING" | "SERVICE_UNKNOWN" };
type Watch = grpc.ServerWritableStream<Request, Reply>;

// A watch can stay idle indefinitely once the initial status drains.
// Bound pending writes and shutdown trailers below the 15s shutdown grace.
function boundWrite(call: unknown) {
  const stream = transportOf(call);
  if (!stream) return;
  const timer = setTimeout(() => stream.close(constants.NGHTTP2_CANCEL), 2000);
  const done = () => {
    clearTimeout(timer);
    stream.off("close", done);
  };
  stream.once("close", done);
  return done;
}

// Only the aggregate process status is published. Retain live streams, never
// buckets indexed by arbitrary service names supplied by health probes.
export function registerHealth(server: grpc.Server) {
  const watches = new Set<Watch>();
  let draining = false;
  const current = (): Reply => ({
    status: draining ? "NOT_SERVING" : "SERVING",
  });
  const check: grpc.handleUnaryCall<Request, Reply> = (call, cb) => {
    boundWrite(call);
    if (call.request.service)
      cb({ code: grpc.status.NOT_FOUND, details: "Unknown service" });
    else cb(null, current());
  };
  const list: grpc.handleUnaryCall<
    unknown,
    { statuses: Record<string, Reply> }
  > = (call, cb) => {
    boundWrite(call);
    cb(null, { statuses: { "": current() } });
  };
  const watch: grpc.handleServerStreamingCall<Request, Reply> = (call) => {
    if (inactiveCall(call)) return;
    const done = boundWrite(call);
    call.write(
      call.request.service ? { status: "SERVICE_UNKNOWN" } : current(),
      () => done?.(),
    );
    if (draining) {
      boundWrite(call);
      call.end();
      return;
    }
    watches.add(call);
    const stream = transportOf(call);
    const remove = () => {
      watches.delete(call);
      stream?.off("close", remove);
    };
    stream?.once("close", remove);
    call.once("cancelled", remove);
    call.once("close", remove);
    call.once("error", remove);
  };
  server.addService(service, { check, list, watch });
  return function drain() {
    const count = watches.size;
    draining = true;
    for (const call of watches) {
      if (!call.request.service) call.write(current());
      boundWrite(call);
      call.end();
    }
    watches.clear();
    return count;
  };
}
