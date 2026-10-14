import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { useEditorFeedback } from "./use-editor-feedback";
import type { ExpressionReadout } from "./path-field";

afterEach(cleanup);

const initial = {
  source: "1", checking: false, contextKey: "example-a",
  evaluation: { state: "value", kind: "number", text: "1" } as ExpressionReadout | null,
};

test("presentation waits for a typing pause even when evaluation finishes sooner", async () => {
  const hook = renderHook((props) => useEditorFeedback(props), { initialProps: initial });
  expect(hook.result.current.evaluation).toMatchObject({ text: "1" });
  hook.rerender({ ...initial, source: "2", evaluation: { state: "value", kind: "number", text: "2" } });
  expect(hook.result.current.pending).toBeTrue();
  expect(hook.result.current.evaluation).toMatchObject({ text: "1", stale: true });
  hook.rerender({ ...initial, source: "22", evaluation: { state: "value", kind: "number", text: "22" } });
  expect(hook.result.current.evaluation).toMatchObject({ text: "1", stale: true });
  await waitFor(() => expect(hook.result.current.pending).toBeFalse());
  expect(hook.result.current.evaluation).toMatchObject({ text: "22" });
  expect(hook.result.current.evaluation?.stale).not.toBeTrue();
});

test("settling presentation does not turn an in-flight or stale result into current evidence", async () => {
  const hook = renderHook((props) => useEditorFeedback(props), { initialProps: initial });
  hook.rerender({ ...initial, source: "2", checking: true });
  await waitFor(() => expect(hook.result.current.editing).toBeFalse());
  expect(hook.result.current.pending).toBeTrue();
  expect(hook.result.current.evaluation).toMatchObject({ text: "1", stale: true });
  hook.rerender({ ...initial, source: "2", checking: false, evaluation: { state: "value", kind: "number", text: "1", stale: true } });
  expect(hook.result.current.evaluation).toMatchObject({ text: "1", stale: true });
  hook.rerender({ ...initial, source: "2", evaluation: { state: "value", kind: "number", text: "2" } });
  expect(hook.result.current.evaluation).toMatchObject({ text: "2" });
  expect(hook.result.current.evaluation?.stale).not.toBeTrue();
});

test("retained presentation cannot cross an example boundary or survive clearing the expression", () => {
  const hook = renderHook((props) => useEditorFeedback(props), { initialProps: initial });
  hook.rerender({ ...initial, source: "2", contextKey: "example-b", evaluation: null });
  expect(hook.result.current.evaluation).toBeNull();
  hook.rerender({ ...initial, source: "", evaluation: null });
  expect(hook.result.current.evaluation).toBeNull();
});
