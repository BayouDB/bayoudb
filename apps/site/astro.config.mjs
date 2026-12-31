import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  integrations: [
    starlight({
      title: "BayouDB",
      favicon: "/gator.png",
      logo: { src: "./public/gator.png", alt: "" },
      customCss: ["./src/styles/docs.css"],
      disable404Route: true,
      social: [{ icon: "github", label: "Source on GitHub", href: "https://github.com/BayouDB/bayoudb" }],
      sidebar: [
        { slug: "docs", label: "Start here" },
        { slug: "docs/quickstart", label: "Run the demo" },
        { label: "Query existing metrics", items: [
          { slug: "docs/query", label: "Investigate a slow queue" },
          { slug: "docs/grafana", label: "Build a Grafana panel" },
          { slug: "docs/dashboard-variables", label: "Add dashboard variables" },
          { slug: "docs/alerts", label: "Set up alerts" },
          { slug: "docs/query-api", label: "Query over HTTP" },
          { slug: "docs/mcp", label: "Use an MCP client" },
        ] },
        { label: "Collect and measure events", items: [
          { slug: "docs/first-metric", label: "Create your first metric" },
          { slug: "docs/producers", label: "Send your own JSON" },
          { slug: "docs/descriptors", label: "Route events with descriptors" },
          { slug: "docs/authoring", label: "Define values and labels" },
          { slug: "docs/zen", label: "Write Zen expressions" },
          { slug: "docs/metric-recipes", label: "Metric cookbook" },
          { slug: "docs/history", label: "Versions and backfill" },
        ] },
        { label: "SDK examples", items: [
          { slug: "docs/grpc", label: "Publish over gRPC" },
          { slug: "docs/python", label: "Python SDK" },
          { slug: "docs/typescript", label: "TypeScript SDK" },
        ] },
        { label: "Equations and analysis", items: [
          { slug: "docs/equations", label: "Build a crash rate" },
          { slug: "docs/alignment", label: "Align inputs and time windows" },
          { slug: "docs/analysis", label: "Sets, SLOs and trends" },
          { slug: "docs/calculations", label: "Equation and analysis API" },
        ] },
        { label: "Run a deployment", items: [
          { slug: "docs/deployment", label: "Install and verify" },
          { slug: "docs/access", label: "Manage access and keys" },
          { slug: "docs/monitoring", label: "Monitor ingestion" },
          { slug: "docs/benchmarks", label: "Ingest and query benchmarks" },
          { slug: "docs/operations", label: "Scale, upgrade and recover" },
          { slug: "docs/troubleshooting", label: "Troubleshoot missing data" },
        ] },
        { label: "Inside the engine", items: [
          { slug: "docs/how-it-works", label: "Trace an event" },
          { slug: "docs/data-model", label: "Identities and clocks" },
          { slug: "docs/rollups", label: "Aggregation and rollups" },
        ] },
      ],
    }),
  ],
});
