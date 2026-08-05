import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderOptions, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { FirstRunProvider } from "./first-run-provider";

/**
 * Render a console component with its own `QueryClient`.
 *
 * A fresh client per test keeps cache state from leaking between cases, and
 * `retry: false` makes a rejected `queryFn` surface immediately instead of
 * stalling the test behind TanStack's backoff.
 */
export function renderWithClient(
  ui: ReactElement,
  options?: Omit<RenderOptions, "wrapper">,
): RenderResult & { client: QueryClient } {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const result = render(ui, {
    ...options,
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}><FirstRunProvider>{children}</FirstRunProvider></QueryClientProvider>
    ),
  });
  return { ...result, client };
}
