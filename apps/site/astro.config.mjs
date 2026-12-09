import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  integrations: [
    starlight({
      title: "BayouDB",
      favicon: "/gator.png",
      customCss: ["./src/styles/docs.css"],
      disable404Route: true,
      social: [{ icon: "github", label: "Source on GitHub", href: "https://github.com/BayouDB/bayoudb" }],
      sidebar: [
        { slug: "docs", label: "Docs home" },
        { label: "Getting started", items: [
          { slug: "docs/quickstart", label: "Local demo" },
          { slug: "docs/first-metric", label: "First metric" },
        ] },
        { label: "Architecture", items: [
          { slug: "docs/how-it-works", label: "System overview" },
          { slug: "docs/data-model", label: "Data model" },
        ] },
        { label: "Collect metrics", items: [
          { slug: "docs/producers", label: "Ingestion" },
          { slug: "docs/authoring", label: "Definitions" },
        ] },
        { label: "Read metrics", items: [
          { slug: "docs/query-api", label: "Query API" },
          { slug: "docs/grafana", label: "Grafana" },
          { slug: "docs/equations", label: "Equations" },
        ] },
        { label: "Deep dives", items: [
          { slug: "docs/rollups", label: "Rollups" },
          { slug: "docs/history", label: "History & backfill" },
          { slug: "docs/analysis", label: "Analysis" },
        ] },
        { label: "Operations", items: [
          { slug: "docs/deployment", label: "Deployment" },
          { slug: "docs/access", label: "Access control" },
          { slug: "docs/troubleshooting", label: "Troubleshooting" },
        ] },
      ],
    }),
  ],
});
