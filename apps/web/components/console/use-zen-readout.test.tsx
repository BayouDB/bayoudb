import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createPayloadLookup } from "@/lib/ui/payload-paths";
import { useZenReadout } from "./use-zen-readout";

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });
const eventJson = '{"results":[{"won":true}]}';
const input = {
  lookup: createPayloadLookup(eventJson),
  expression: "count(results, #.won)",
  eventJson, payloadError: null, hasDiagnostics: false,
  section: "value" as const, rowSource: { kind: "event" as const },
};

test("item evaluation waits for an array source instead of reporting errors on a fresh selection", async () => {
  const fetcher = mock(async()=>Response.json({outcome:"values",kind:"number",candidates:1,evaluated:1,missing:0,failed:0,examples:["42.5"]}));
  globalThis.fetch = fetcher as unknown as typeof fetch;
  const props = {...input, expression:"item.score + 1",rowSource:{kind:"array" as const,expression:""}};
  const hook = renderHook((props)=>useZenReadout(props),{initialProps:props});
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,250));});
  expect(fetcher).not.toHaveBeenCalled();
  expect(hook.result.current).toBeNull();
  hook.rerender({...props,rowSource:{kind:"array",expression:"results"}});
  await waitFor(()=>expect(hook.result.current).toMatchObject({state:"values",kind:"number"}));
  expect(fetcher).toHaveBeenCalledTimes(1);
  hook.rerender({...props,rowSource:{kind:"array",expression:" "}});
  expect(hook.result.current).toBeNull();
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,250));});
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("retains explicitly stale output through debounce and cancels superseded responses", async () => {
  const pending: { signal?: AbortSignal | null; resolve: (response: Response) => void }[] = [];
  globalThis.fetch = mock((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve) => pending.push({ signal: init?.signal, resolve }))) as unknown as typeof fetch;
  const hook = renderHook((props) => useZenReadout(props), { initialProps: input });
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => pending[0]!.resolve(Response.json({ outcome: "value", kind: "number", text: "1", truncated: false })));
  await waitFor(() => expect(hook.result.current).toMatchObject({ state: "value", text: "1" }));
  hook.rerender({ ...input, expression: "count(results, #.won) + 1" });
  expect(hook.result.current).toMatchObject({ state: "value", text: "1", stale: true });
  expect(pending[0]!.signal?.aborted).toBeTrue();
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(hook.result.current?.stale).toBeTrue();
  hook.rerender({ ...input, expression: "count(results, #.won) + 2" });
  expect(pending[1]!.signal?.aborted).toBeTrue();
  await waitFor(() => expect(pending).toHaveLength(3));
  await act(async () => {
    pending[1]!.resolve(Response.json({ outcome: "value", kind: "number", text: "2", truncated: false }));
    pending[2]!.resolve(Response.json({ outcome: "value", kind: "number", text: "3", truncated: false }));
  });
  await waitFor(() => expect(hook.result.current).toMatchObject({ state: "value", text: "3" }));
  expect(hook.result.current?.stale).not.toBeTrue();
  hook.rerender({ ...input, expression: "results" });
  await waitFor(() => expect(pending).toHaveLength(4));
  hook.unmount();
  expect(pending[3]!.signal?.aborted).toBeTrue();
});

test("never shows previous output from a different example or row context", async () => {
  globalThis.fetch = mock(async () => Response.json({ outcome: "value", kind: "number", text: "1", truncated: false })) as unknown as typeof fetch;
  const hook = renderHook((props) => useZenReadout(props), { initialProps: input });
  await waitFor(() => expect(hook.result.current).toMatchObject({ state: "value", text: "1" }));
  hook.rerender({ ...input, eventJson: '{"results":[]}' });
  expect(hook.result.current).toBeNull();
  hook.rerender({ ...input, expression: "" });
  expect(hook.result.current).toBeNull();
});

test("array and string paths get actual server readouts rather than local summaries", async () => {
  const fetcher = mock(async () => Response.json({ outcome: "value", kind: "array", text: '[{"won":true}]', truncated: false }));
  globalThis.fetch = fetcher as unknown as typeof fetch;
  const hook = renderHook(() => useZenReadout({ ...input, expression: "results" }));
  await waitFor(() => expect(hook.result.current).toMatchObject({ state: "value", kind: "array", text: '[{"won":true}]' }));
  expect(fetcher).toHaveBeenCalledTimes(1);
});
