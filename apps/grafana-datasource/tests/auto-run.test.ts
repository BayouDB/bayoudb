import { expect, test } from "bun:test";
import { FormulaAutoRun } from "../src/auto-run";

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

test("formula changes coalesce, while initial state and host echoes do not run", async () => {
  const runs: string[] = [];
  const auto = new FormulaAutoRun("original", 5);
  auto.update("original", true, () => runs.push("mount"));
  await settle();
  expect(runs).toEqual([]);
  auto.update("filter", true, () => runs.push("filter"));
  auto.update("offset", true, () => runs.push("offset"));
  auto.update("expression", true, () => runs.push("expression"));
  await settle();
  expect(runs).toEqual(["expression"]);
  auto.update("expression", true, () => runs.push("echo"));
  await settle();
  expect(runs).toEqual(["expression"]);
});

test("invalid edits cancel queued runs and readiness resumes the latest edit", async () => {
  const runs: string[] = [];
  const auto = new FormulaAutoRun("original", 5);
  auto.update("valid", true, () => runs.push("obsolete"));
  auto.update("invalid", false, () => runs.push("invalid"));
  await settle();
  expect(runs).toEqual([]);
  auto.update("repaired", false, () => runs.push("loading"));
  auto.update("repaired", true, () => runs.push("repaired"));
  await settle();
  expect(runs).toEqual(["repaired"]);
});

test("leaving the editor, reverting, and running now cancel pending duplicates", async () => {
  const runs: string[] = [];
  const auto = new FormulaAutoRun("original", 5);
  auto.update("edit", true, () => runs.push("unmounted"));
  auto.cancel();
  await settle();
  auto.update("edit", true, () => runs.push("reverted"));
  auto.update("original", true, () => runs.push("original"));
  await settle();
  expect(runs).toEqual([]);
  auto.update("edit", true, () => runs.push("duplicate"));
  auto.runNow("edit", () => runs.push("manual"));
  auto.update("edit", true, () => runs.push("echo"));
  await settle();
  expect(runs).toEqual(["manual"]);
});

test("rebasing cancels pending work without running and allows editing back to the old baseline", async () => {
  const runs: string[] = [];
  const auto = new FormulaAutoRun("original", 5);
  auto.update("edit", true, () => runs.push("stale"));
  auto.rebase("replacement");
  await settle();
  expect(runs).toEqual([]);
  auto.update("replacement", true, () => runs.push("replacement"));
  await settle();
  expect(runs).toEqual([]);
  auto.update("original", true, () => runs.push("original"));
  await settle();
  expect(runs).toEqual(["original"]);
});

test("a replaced target does not run or consume a pending edit's run key", async () => {
  const runs: string[] = [];
  const auto = new FormulaAutoRun("original", 5);
  auto.update("edit", true, () => runs.push("stale"), () => false);
  await settle();
  expect(runs).toEqual([]);
  auto.update("edit", true, () => runs.push("restored"));
  await settle();
  expect(runs).toEqual(["restored"]);
});
