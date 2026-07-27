import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  // Pin the workspace root to this app; without it Next.js may infer an
  // unrelated ancestor directory as the root when a stray lockfile exists
  // elsewhere on disk.
  turbopack: {
    root: path.resolve(__dirname),
  },
};

export default nextConfig;
