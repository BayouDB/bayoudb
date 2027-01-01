import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    // Demo, browser fixtures, and build checks use isolated Next.js build trees.
    ".next-*/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "lib/grpc/generated/**",
  ]),
]);

export default eslintConfig;
