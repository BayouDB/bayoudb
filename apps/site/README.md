# BayouDB product site

Astro builds the public homepage and Starlight documentation to static HTML. The site runs separately from the console, and serves its own fonts and artwork; visitors do not need a BayouDB instance.

## Local preview

From `apps/site/`, with Node 22.23.4+ and Bun installed:

```sh
bun install --frozen-lockfile
bun run dev --host 127.0.0.1 --port 4173
```

For the production output, run `bun run build`, then `bun run preview --host 127.0.0.1 --port 4173`. Open <http://127.0.0.1:4173/>. Serve **`dist/`**, not this source directory, from a static host.

## GitHub Pages

[Product site workflow](../../.github/workflows/pages.yml) builds and checks site changes on pull requests. A matching push to `main` publishes **only `apps/site/dist/`** via the `github-pages` environment. To redeploy without a code change, run **Actions → Product site → Run workflow** on `main`.

One-time repository setting: **Settings → Pages → Build and deployment → Source → GitHub Actions**. The default project-site URL is <https://bayoudb.github.io/bayoudb/>. Publishing reads the actual origin and base path from Pages; ordinary local builds still use `/`. No deploy key, separate publishing branch, or project secrets are required.

To reproduce the pull-request check from `apps/site/`:

```sh
bun install --frozen-lockfile
bun run build --site https://bayoudb.github.io --base /bayoudb
python3 scripts/check-pages.py dist https://bayoudb.github.io /bayoudb
```

The check also resolves hash links to IDs in the exported HTML. Test search and copy controls against a production preview.

## Layout

- `src/pages/index.astro` — product landing page and motion control. The page remains readable and navigable with JavaScript off.
- `src/components/Product.astro` — stack overview, selectable illustrative metric previews, and product capabilities (no client-side JavaScript).
- `src/components/Architecture.astro` — engine overview and demo launch. `EngineFlow.astro` traces one queue measurement on the homepage and in the engine guide. `ServiceMap.astro` shows the service calls behind ingestion and queries.
- `src/components/DemoCommand.astro` — copyable command shared with the quickstart. `public/demo.sh` fetches the tested [GHCR demo bundle](../../docs/demo.md#publishing-the-docker-trial) and starts its [launcher](../../demo.sh). The Pages deployment checks anonymous access before advertising the command.
- `src/styles/site.css` — typography, landscape framing, and responsive layout.
- `art/paint_bayou.py` — source for the original pixel landscape. To repaint with Python and Pillow, run `python3 art/paint_bayou.py`. Commit the exported PNGs in `src/assets/`; Python is not required for builds. `src/scripts/bayou.ts` draws the 60 water cels (544 × 87 each) on the bottom of a 544 × 230 transparent canvas aligned with the poster at a target of 30 fps. CSS moves the gator and three pelicans independently. The white egret takes off from the gator, exits beyond the right edge and re-enters beyond the left. Its perch follows the gator’s drift. Run `python3 art/paint_skiff.py` to repaint the angler and boombox notes. The sprite sheet has a normal cast and a catch-and-release sequence, each 32 poses; the catch plays once every four cycles. The boat drifts on its own cycle; the music is purely visual. Pause scene freezes every layer, including wingbeats. With reduced motion or JavaScript off, the landscape and animals stay visible without loading the water atlas. Playback also pauses offscreen or in a hidden tab.
- `public/gator.png` — small rendition of the project's `apps/web/public/brand/bayoudb-gator.png`.
- `src/content/docs/docs/` — reader-facing documentation under `/docs/`. To add a page, create Markdown (or MDX for components) with a title and description, register its slug and a short sidebar label in the appropriate `astro.config.mjs` section, and link it from the relevant guide. Use relative links between routes (including the trailing slash) so they work at both the root and the Pages project prefix.
- `src/assets/docs/` — cropped PNG and WebP screenshots and captioned GIF walkthroughs from the running Starfall Arena demo. Capture only synthetic data, omit credentials and browser chrome, and use `DocFigure.astro` with descriptive alt text and a caption. Use `DocWalkthrough.astro` for a multi-step sequence. The poster is static until the reader opens the walkthrough. The full-size screenshot and GIF links also work without JavaScript.
- `src/styles/docs.css` — docs typography and light/dark accents. Pagefind indexes the docs during the production build; use the production preview to test search.
- Keep user workflows and worked examples here. Link to the canonical repository references in `docs/` for full wire contracts, deployment manifests, and design rationale rather than maintaining a second copy.
