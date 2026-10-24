import { expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { GET } from "./route";

test("concurrent probes share one bounded connection to a stalled database", async () => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => { sockets.push(socket); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing probe test port");
  const before = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `postgres://user:password@127.0.0.1:${address.port}/unused`;
  try {
    const responses = await Promise.all(Array.from({ length: 20 }, () => GET()));
    expect(responses.every((response) => response.status === 503)).toBe(true);
    expect(sockets.length).toBe(1);
  } finally {
    if (before === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = before;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 8_000);
