import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareDemoProducer } from "./demo-producer";
import { FullStackFixture, PHASE4_ADMIN } from "./full-stack-fixture";

// Run the actual producer on Node, as `just demo` does. The old serial loop is
// retained only as a benchmark/reference; both use the same synthetic events.
test("bounded concurrent demo backfill matches serial history and resumes without duplicates", async () => {
  const sweep = process.env.BAYOU_DEMO_BACKFILL_SWEEP === "1";
  const fixture = await FullStackFixture.start({ release: sweep });
  const sandbox = await mkdtemp(path.join(tmpdir(), "bayou-backfill-"));
  try {
    await prepareDemoProducer(sandbox);
    const driver = `
      import { readFile, writeFile, rename } from 'node:fs/promises';
      import { login, defaultNamespaceId, ensureDemoCatalog, ensureIngestionKey,
        waitForDemoSnapshot, seedDemoHistory, handleDemoInterruption, ingest } from './scripts/demo.mjs';
      import { gameEvents, TICK_MS } from './scripts/demo-game.mjs';
      const cookie = await login();
      await ensureDemoCatalog(cookie, await defaultNamespaceId(cookie));
      const { apiKey } = await ensureIngestionKey(cookie, {});
      await waitForDemoSnapshot(apiKey);
      const end = Number(process.env.BACKFILL_END);
      const start = end - Number(process.env.BACKFILL_HOURS) * 3_600_000;
      const mode = process.env.BACKFILL_MODE;
      const state = mode === "resume" ? JSON.parse(await readFile('checkpoint.json', 'utf8'))
        : { history: { next: start, end, complete: false } };
      if (mode === "resume" && (state.history.pending || state.history.next <= start || state.history.next >= end)) {
        throw new Error("Expected a clean checkpoint after interruption");
      }
      let interrupted = false;
      const save = async () => {
        await writeFile('checkpoint.tmp', JSON.stringify(state));
        await rename('checkpoint.tmp', 'checkpoint.json');
        if (mode === 'interrupt' && state.history.pending && !interrupted) {
          interrupted = true;
          // The save resolves before the next event-loop turn, so the request is in flight.
          setImmediate(() => process.kill(process.pid, 'SIGINT'));
        }
      };
      let events = 0;
      const started = performance.now();
      if (process.env.BACKFILL_MODE === 'serial') {
        while (state.history.next < end) {
          const next = Math.min(state.history.next + 60_000, end);
          const batch = [];
          for (let at = state.history.next; at < next; at += TICK_MS) batch.push(...gameEvents(at));
          state.history.pending = true; await save();
          await ingest(apiKey, batch);
          delete state.history.pending;
          state.history.next = next; await save();
          events += batch.length;
        }
      } else if (mode === 'interrupt') {
        await seedDemoHistory(apiKey, state, save, 1, end).catch(handleDemoInterruption);
      } else {
        for (let at = start; at < state.history.next; at += TICK_MS) events += gameEvents(at).length;
        events += await seedDemoHistory(apiKey, state, save, 1, end);
        if (await seedDemoHistory(apiKey, state, save, 1, end) !== 0) throw new Error('replayed completed history');
      }
      console.log(JSON.stringify({ mode: process.env.BACKFILL_MODE, events, peakKiB: process.resourceUsage().maxRSS, seconds: (performance.now() - started) / 1000 }));
    `;
    await writeFile(path.join(sandbox, "benchmark.mjs"), driver);
    const end = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    let reference: string | undefined;
    let referenceEvents: number | undefined;
    const measurements = [];
    const modes = sweep ? ["8", "16", "32", "64"]
      : ["serial", "concurrent", "concurrent", "serial", "interrupt", "resume"];
    for (const mode of modes) {
      // Only the isolated fixture's table is cleared. The exact same window is
      // replayed so both paths must produce identical bucket/series counts.
      if (mode !== "resume") await fixture.clickhouse("TRUNCATE TABLE metrics", fixture.clickhouseDatabase);
      const child = Bun.spawn(["node", "benchmark.mjs"], {
        cwd: sandbox,
        env: {
          ...process.env,
          BAYOU_CONTROL_PLANE_URL: fixture.controlOrigin,
          BAYOU_PUBLIC_URL: fixture.controlOrigin,
          BAYOU_ENGINE_ADDR: new URL(fixture.engineOrigin).host,
          BAYOU_INGEST_ENDPOINT: fixture.ingestEndpoint,
          // Demo credentials must stay on loopback even with inherited proxy settings.
          grpc_proxy: "http://127.0.0.1:1",
          no_grpc_proxy: "example.org",
          BAYOU_ADMIN_USERNAME: PHASE4_ADMIN.username,
          BAYOU_ADMIN_PASSWORD: PHASE4_ADMIN.password,
          ...(sweep ? { BAYOU_DEMO_BACKFILL_CONCURRENCY: mode } : {}),
          BACKFILL_HOURS: sweep ? "4" : "1",
          BACKFILL_MODE: mode,
          BACKFILL_END: String(end),
        },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (mode === "interrupt") {
        expect(code).toBe(130);
        continue;
      }
      if (code !== 0) throw new Error(`${output}\n${errors}\n${fixture.logs()}`);
      const measurement = JSON.parse(output.trim().split("\n").at(-1)!);
      if (mode !== "resume") measurements.push(measurement);
      console.log("Demo backfill:", measurement);
      const limit = sweep ? 300_000 : 100_000;
      const rows = await fixture.clickhouse(`SELECT metric_id, bucket_ts, label_hash,
        countMerge(num_count) AS numeric_count, countMerge(str_count) AS string_count,
        round(sumMerge(num_sum), 6) AS total, uniqCombinedMerge(14)(str_uniq) AS distinct_strings
        FROM metrics WHERE tenant_id = 'default'
        GROUP BY metric_id, bucket_ts, label_hash
        ORDER BY metric_id, bucket_ts, label_hash LIMIT ${limit}
        SETTINGS max_rows_to_read = ${limit * 10}, max_execution_time = 30,
          max_memory_usage = 268435456, max_result_rows = ${limit},
          result_overflow_mode = 'throw'
        FORMAT JSONEachRow`, fixture.clickhouseDatabase);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.trim().split("\n").length).toBeLessThan(limit);
      if (reference !== undefined) {
        expect(rows === reference).toBe(true);
        expect(measurement.events).toBe(referenceEvents);
      } else {
        reference = rows;
        referenceEvents = measurement.events;
      }
    }
    // Timings are evidence, not a flaky performance assertion on shared CI.
    const results = new URL("../../../target/benchmark-results/demo-backfill/", import.meta.url);
    await mkdir(results, { recursive: true });
    await writeFile(new URL(sweep ? "sweep.json" : "measurements.json", results), JSON.stringify(measurements, null, 2));
  } finally {
    await fixture.stop();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 300_000);
