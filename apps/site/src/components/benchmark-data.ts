import { readFileSync } from "node:fs";

// Both benchmark exports contain only numeric fields and a single header.
export function measurements(file: "ingest" | "metrics") {
  const [header, ...lines] = readFileSync(`public/benchmarks/${file}.csv`, "utf8").trim().split("\n");
  const keys = header.split(",");
  return lines.map(line => {
    const values = line.split(",").map(Number);
    return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  });
}
