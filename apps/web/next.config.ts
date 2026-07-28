import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  // Pin the workspace root to this app; without it Next.js may infer an
  // unrelated ancestor directory as the root when a stray lockfile exists
  // elsewhere on disk.
  turbopack: {
    root: path.resolve(__dirname),
  },
  // The Zen 0.55 Node binding loads its platform-specific native binary at
  // runtime; bundling it into a Turbopack ESM chunk is unsupported.
  serverExternalPackages: ["@gorules/zen-engine"],
};

export default nextConfig;
