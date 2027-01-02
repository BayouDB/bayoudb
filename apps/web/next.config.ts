import type { NextConfig } from "next";
import { hostname } from "node:os";
import path from "node:path";

const nextConfig: NextConfig = {
  // Live-process fixtures run beside a developer's `next dev`; a per-run
  // directory prevents Next's build lock and generated files from colliding.
  distDir: process.env.BAYOU_NEXT_DIST_DIR ?? ".next",
  ...(process.env.BAYOU_DEMO_MODE === "1" ? { devIndicators: false } : {}),
  // The backend adapter shares pure query builders with the sibling Grafana
  // plugin. Pin their common apps directory rather than inferring a root from
  // an unrelated ancestor lockfile.
  turbopack: {
    root: path.resolve(__dirname, ".."),
  },
  outputFileTracingRoot: path.resolve(__dirname, ".."),
  // The Zen 0.55 Node binding loads its platform-specific native binary at
  // runtime; bundling it into a Turbopack ESM chunk is unsupported.
  serverExternalPackages: ["@gorules/zen-engine"],
  // Development only, and it has teeth: the dev server serves /_next resources
  // to the origin it printed and blocks the rest, so reaching the same server
  // at 127.0.0.1 instead of localhost silently costs you every client chunk.
  // Nothing errors — the page renders server-side, never hydrates, and forms
  // fall back to native GET submits, which sends the login form's password
  // through the URL. Both loopback spellings are the same host here, and the
  // rest of the repository (.env.example, the engine, the demo) says 127.0.0.1.
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    ...(process.env.BAYOU_DEMO_MODE === "1" && process.env.BAYOU_DEMO_HOST
      ? [process.env.BAYOU_DEMO_HOST, hostname().toLowerCase()]
      : []),
  ],
};

export default nextConfig;
