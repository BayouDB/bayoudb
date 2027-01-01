import { ServerCredentials, setLogVerbosity, logVerbosity } from "@grpc/grpc-js";
import { createQueryServer } from "../lib/grpc/server";

import { queryAddress } from "../lib/grpc/address";

// grpc-js DEBUG traces include bearer metadata before authorization.
setLogVerbosity(logVerbosity.ERROR);

const address = queryAddress(
  process.env.BAYOU_QUERY_GRPC_ADDR,
  process.env.BAYOU_TRUSTED_TLS_PROXY,
);
const { server, drainHealth, pool, canceller } = createQueryServer();
server.bindAsync(address, ServerCredentials.createInsecure(), (error, port) => {
  if (error) throw error;
  console.info("Query gRPC listening on port", port);
});
function stop() {
  drainHealth();
  setTimeout(() => {
    server.forceShutdown();
    process.exit(1);
  }, 15000).unref();
  server.tryShutdown(async () => {
    await Promise.all([pool.$client.end(), canceller.$client.end()]);
    process.exit(0);
  });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
