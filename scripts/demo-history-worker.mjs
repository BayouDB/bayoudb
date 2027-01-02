import { parentPort, workerData } from "node:worker_threads";
import { historyClient, publishSlice } from "./demo.mjs";

// Independent flush barriers let each free slot accept its next time slice.
const clients = await Promise.all(Array.from({ length: workerData.concurrency },
  () => historyClient(workerData.apiKey, 1)));
parentPort.postMessage({ ready: true });
parentPort.on("message", async slice => {
  if (!slice) {
    await Promise.all(clients.map(client => client.close()));
    parentPort.close();
    return;
  }
  const { start } = slice;
  const client = clients.pop();
  try {
    const count = await publishSlice(client, slice, error => {
      parentPort.postMessage({ error, failedAt: performance.now() });
    });
    parentPort.postMessage({ start, count });
  } catch (error) {
    parentPort.postMessage({ start, error });
  } finally {
    clients.push(client);
  }
});
