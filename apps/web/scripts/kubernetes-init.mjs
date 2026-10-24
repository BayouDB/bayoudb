import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

const steps = [
  ["node_modules/drizzle-kit/bin.cjs", "migrate"],
  ["--conditions", "react-server", "--import", "tsx", "scripts/auth-bootstrap.ts"],
  ["--conditions", "react-server", "--import", "tsx", "scripts/storage-bootstrap.ts"],
  ["--conditions", "react-server", "--import", "tsx", "scripts/storage-migrate.ts"],
];

// Fail closed: a failed step must never publish a successful migration receipt.
export async function initialize(run) {
  for (const args of steps) await run(args);
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 10 });
  let lock;
  try {
    lock = await sql.reserve();
    // Session lock spans all child processes and prevents concurrent Jobs from
    // migrating the same catalog. The controller also stops application pods.
    await lock`SELECT pg_advisory_lock(718215902)`;
    await initialize((args) => new Promise((resolve, reject) => {
      // Driver errors can contain connection strings. Keep failure output bounded;
      // operators use the step name and database-side diagnostics to investigate.
      console.log(`Running ${args.at(-1)}`);
      const child = spawn(process.execPath, args, { stdio: "ignore", env: process.env });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Initialization step failed")));
    }));
    console.log("BayouDB initialization complete");
  } finally {
    try {
      if (lock) {
        try { await lock`SELECT pg_advisory_unlock(718215902)`; }
        finally { lock.release(); }
      }
    } finally {
      await sql.end({ timeout: 3 });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("BayouDB initialization failed; application pods must remain stopped");
    process.exitCode = 1;
  });
}
