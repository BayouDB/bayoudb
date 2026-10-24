import { expect, test } from "bun:test";
import { initialize } from "./kubernetes-init.mjs";

test("initialization runs migrations before auth and storage provisioning", async () => {
  const invoked: string[] = [];
  await initialize(async (args: string[]) => { invoked.push(args.at(-1)!); });
  expect(invoked).toEqual(["migrate", "scripts/auth-bootstrap.ts", "scripts/storage-bootstrap.ts", "scripts/storage-migrate.ts"]);
});

test("an initialization failure prevents later steps from running", async () => {
  const invoked: string[] = [];
  await expect(initialize(async (args: string[]) => {
    invoked.push(args.at(-1)!);
    if (invoked.length === 2) throw new Error("bootstrap failure");
  })).rejects.toThrow("bootstrap failure");
  expect(invoked).toEqual(["migrate", "scripts/auth-bootstrap.ts"]);
});
