import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useEquationPreview } from "./use-equation-preview";

const original = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = original; });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("manual previews do not rerun on edits, and ignore a superseded response even without transport cancellation", async () => {
  const pending: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  globalThis.fetch = mock((_url, init) => new Promise<Response>((resolve) => { pending.push({ signal: init!.signal!, resolve }); })) as unknown as typeof fetch;
  const { result, rerender } = renderHook(({ body }: { body: object | null }) => useEquationPreview<{ value: number }>("/preview", body, false), { initialProps: { body: { value: 1 } as object | null } });
  act(() => result.current.run());
  await waitFor(() => expect(pending).toHaveLength(1));
  rerender({ body: { value: 2 } });
  expect(pending[0]!.signal.aborted).toBeTrue();
  await act(async () => { pending[0]!.resolve(Response.json({ value: 1 })); await pause(5); });
  expect(result.current.result).toBeNull();
  expect(result.current.loading).toBeFalse();
  expect(pending).toHaveLength(1);
  act(() => result.current.run());
  await waitFor(() => expect(pending).toHaveLength(2));
  await act(async () => { pending[1]!.resolve(Response.json({ value: 2 })); await pause(5); });
  expect(result.current.result).toEqual({ value: 2 });
  rerender({ body: null });
  expect(result.current.stale).toBeTrue();
  expect(result.current.result).toEqual({ value: 2 });
});

test("automatic previews coalesce edits, cancel invalid drafts, and run immediately on request", async () => {
  const calls: string[] = [];
  globalThis.fetch = mock(async (_url, init) => { calls.push(String(init!.body)); return Response.json({ value: calls.length }); }) as unknown as typeof fetch;
  const { result, rerender, unmount } = renderHook(({ body, enabled }: { body: object | null; enabled: boolean }) => useEquationPreview("/preview", body, true, enabled), { initialProps: { body: { value: 1 } as object | null, enabled: true } });
  rerender({ body: { value: 2 }, enabled: true });
  rerender({ body: null, enabled: true });
  await act(async () => { await pause(450); });
  expect(calls).toHaveLength(0);
  rerender({ body: { value: 3 }, enabled: true });
  act(() => result.current.run());
  await waitFor(() => expect(calls).toEqual(['{"value":3}']));
  rerender({ body: { value: 4 }, enabled: true });
  unmount();
  await pause(450);
  expect(calls).toHaveLength(1);
});
