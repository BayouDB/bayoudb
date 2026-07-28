# BayouDB web control plane

Next.js App Router control plane for authoring, sampling, aggregate queries, and AI-assisted recommendations.

```sh
bun install
bun run dev
```

Bun 1.3.14 is the package manager and test runner. Next.js and the recommendation worker run on Node; never use `bun --bun`.

The recommendation worker is a separate process:

```sh
bun run worker:recommendations
```

See [`../../docs/recommendations.md`](../../docs/recommendations.md) for deployment order, required secrets, privacy constraints, budgets, queue monitoring, and recovery. See [`../../docs/testing.md`](../../docs/testing.md) for unit, live integration, and browser acceptance commands.
