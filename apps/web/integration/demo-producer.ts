import { copyFile, mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

let build: Promise<void> | undefined;

async function buildProducer(root: string) {
  const cwd = path.join(root, "sdks/typescript");
  for (const args of [["install", "--frozen-lockfile"], ["run", "build"]]) {
    await promisify(execFile)("bun", args, { cwd });
  }
}

// Run the actual Node seed script with isolated checkpoints and provisioning.
export async function prepareDemoProducer(sandbox: string) {
  const root = path.resolve(process.cwd(), "../..");
  build ??= buildProducer(root);
  await build;
  await symlink(path.join(root, "sdks"), path.join(sandbox, "sdks"), "dir");
  await mkdir(path.join(sandbox, "scripts"));
  for (const file of ["demo.mjs", "demo-history-worker.mjs", "demo-game.mjs", "demo-dashboards.mjs"]) {
    await copyFile(path.join(root, "scripts", file), path.join(sandbox, "scripts", file));
  }
}
