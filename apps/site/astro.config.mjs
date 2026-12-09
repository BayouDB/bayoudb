import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  integrations: [
    starlight({ title: "BayouDB", disable404Route: true, pagefind: false }),
  ],
});
