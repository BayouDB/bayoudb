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
        { slug: "docs", label: "Documentation home" },
        { label: "Start here", items: [
          { slug: "docs/quickstart", label: "Launch the demo" },
          { slug: "docs/first-metric", label: "Create your first metric" },
        ] },
        { label: "Collect events", items: [
          { slug: "docs/producers", label: "Send a batch" },
          { slug: "docs/descriptors", label: "Route events with descriptors" },
          { slug: "docs/authoring", label: "Define a measurement" },
          { slug: "docs/metric-recipes", label: "Metric cookbook" },
          { slug: "docs/history", label: "Versions and backfill" },
        ] },
        { label: "Query and visualize", items: [
          { slug: "docs/grafana", label: "Build a Grafana panel" },
          { slug: "docs/dashboard-variables", label: "Dashboard variables" },
          { slug: "docs/equations", label: "Compose an equation" },
          { slug: "docs/analysis", label: "Analyze populations and trends" },
          { slug: "docs/alerts", label: "Configure alerts" },
          { slug: "docs/query-api", label: "Query API" },
        ] },
        { label: "Understand the engine", items: [
          { slug: "docs/how-it-works", label: "System architecture" },
          { slug: "docs/data-model", label: "Identities and time" },
          { slug: "docs/rollups", label: "Aggregation and rollups" },
        ] },
        { label: "Administer BayouDB", items: [
          { slug: "docs/deployment", label: "Installation and storage" },
          { slug: "docs/access", label: "Access and credentials" },
          { slug: "docs/monitoring", label: "Monitor ingestion" },
          { slug: "docs/troubleshooting", label: "Troubleshooting" },
        ] },
      ],
    }),
  ],
});
