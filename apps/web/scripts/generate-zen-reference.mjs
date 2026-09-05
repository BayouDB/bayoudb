import { readFile, writeFile } from "node:fs/promises";
import { initSync, getCompletions } from "@gorules/zen-engine-wasm";

// GoRules' own versioned descriptions and signatures; no browser WASM runtime.
const packageRoot = new URL(
  "../node_modules/@gorules/zen-engine-wasm/",
  import.meta.url,
);
const pkg = JSON.parse(
  await readFile(new URL("package.json", packageRoot), "utf8"),
);
initSync({
  module: await readFile(new URL("dist/zen_engine_wasm_bg.wasm", packageRoot)),
});
const result = {
  source:
    "https://github.com/gorules/jdm-editor/tree/master/packages/zen-engine-wasm/src/completion",
  packageVersion: pkg.version,
  entries: getCompletions().map(({ type, label, detail, info, methodFor }) => {
    // Upstream 0.23.1 documentation typos, verified against our native engine.
    // Keep these corrections explicit so an upstream update can remove them.
    if (
      methodFor === "Date" &&
      [
        "isSame",
        "isBefore",
        "isAfter",
        "isSameOrBefore",
        "isSameOrAfter",
      ].includes(label)
    )
      detail = detail.replace("-> date", "-> boolean");
    if (methodFor === "Date" && label === "set")
      detail = "(unit: `DurationUnit`, value: `number`) -> date";
    return { type, label, detail, info, methodFor };
  }),
};
const target = new URL("../lib/zen/reference.generated.json", import.meta.url);
const generated = JSON.stringify(result, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if ((await readFile(target, "utf8")) !== generated)
    throw new Error("Zen reference is stale. Run bun run zen:reference.");
} else {
  await writeFile(target, generated);
}
console.log(
  `Verified ${result.entries.length} Zen reference entries from ${pkg.name}@${pkg.version}.`,
);
