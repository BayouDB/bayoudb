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
        "docs",
        { label: "Get started", items: ["docs/quickstart", "docs/how-it-works"] },
        { label: "Collect metrics", items: ["docs/producers", "docs/authoring", "docs/history"] },
        { label: "Read metrics", items: ["docs/query-api", "docs/equations", "docs/grafana", "docs/analysis"] },
        { label: "Operate BayouDB", items: ["docs/access", "docs/deployment", "docs/troubleshooting"] },
      ],
    }),
  ],
});
