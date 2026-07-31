import { GlobalRegistrator } from "@happy-dom/global-registrator";

// Base UI and Testing Library need a real DOM. This preload is deliberately
// *not* in `bunfig.toml`: happy-dom replaces the global `Request`/`Headers`
// with browser-semantics versions that strip `cookie` and `origin`, which the
// server-side auth tests under `lib/auth` depend on reading. Only the
// component suite (`bun run test:ui`) loads it.
GlobalRegistrator.register({ url: "http://localhost:3000" });
