import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";

import { createPayloadLookup } from "@/lib/ui/payload-paths";

import type { Definition } from "@/components/console/api";
import { renderWithClient } from "@/components/console/test-utils";

// MetricWizard imports next/navigation at module load, so mock the router before
// loading it to keep this component contract test independent of a Next runtime.
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));

const { fromDefinition, observedValueType, MetricWizard } =
  await import("@/components/console/metric-wizard");

afterEach(cleanup);

const definition: Definition = {
  id: "00000000-0000-4000-8000-000000000001",
  namespaceId: "00000000-0000-4000-8000-000000000001",
  namespaceName: "default",
  name: "login_latency",
  description: null,
  enabled: true,
  revision: 3,
  metricId: "00000000-0000-4000-8000-0000000000ff",
  version: 2,
  valueExpression: "duration_ms",
  filterExpression: null,
  valueType: "numeric",
  granularitySeconds: 30,
  rowSource: { kind: "event" },
  labels: [{ name: "region", path: "context.region", source: "event" }],
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
  descriptors: [
    {
      id: "00000000-0000-4000-8000-00000000000a",
      name: "By event name",
      enabled: true,
      keyBinding: [
        {
          path: "eventName",
          values: [
            { type: "string", value: "login" },
            { type: "string", value: "logout" },
          ],
        },
      ],
    },
    {
      id: "00000000-0000-4000-8000-00000000000b",
      name: "By app",
      enabled: true,
    },
  ],
  schedulingStatus: "scheduled",
};

test("reopening a bound definition preserves its binding instead of widening it", () => {
  expect(fromDefinition(definition).descriptors).toEqual([
    {
      descriptorId: "00000000-0000-4000-8000-00000000000a",
      keyBinding: [
        {
          path: "eventName",
          values: [
            { type: "string", value: "login" },
            { type: "string", value: "logout" },
          ],
        },
      ],
    },
    { descriptorId: "00000000-0000-4000-8000-00000000000b" },
  ]);
});

test("an unbound association reopens with no keyBinding property at all", () => {
  const draft = fromDefinition({
    ...definition,
    descriptors: [definition.descriptors[1]!],
  });
  expect(draft.descriptors[0]).toEqual({
    descriptorId: "00000000-0000-4000-8000-00000000000b",
  });
  expect("keyBinding" in draft.descriptors[0]!).toBeFalse();
});

test("the draft owns its binding, so editing it cannot mutate the saved definition", () => {
  const draft = fromDefinition(definition);
  draft.descriptors[0]!.keyBinding![0]!.values.push({
    type: "string",
    value: "signup",
  });
  expect(definition.descriptors[0]!.keyBinding![0]!.values).toHaveLength(2);
});

test("reopening preserves inheritance rather than materializing a descriptor value", () => {
  // A null saved override must stay null. Copying the descriptor's current
  // policy into the draft would turn an untouched reopen-and-save into an
  // override that stops tracking the descriptor.
  expect(
    fromDefinition({ ...definition, timestampSource: null }).timestampSource,
  ).toBeNull();
  expect(fromDefinition(definition).timestampSource).toEqual({
    kind: "wallClock",
  });
  expect(
    fromDefinition({
      ...definition,
      timestampSource: "field",
      timestampPath: "payload.at",
      timestampEncoding: "epoch_millis",
      timestampFailurePolicy: "reject_output",
    }).timestampSource,
  ).toEqual({
    kind: "field",
    path: "payload.at",
    encoding: "epochMillis",
    onFailure: "rejectOutput",
  });
});
const payload = createPayloadLookup(JSON.stringify({
  payload: { amount: 42.5, platform: "web", ok: true, tags: ["a"] },
}));

test("a plain path infers its metric value type from the grounding payload", () => {
  expect(observedValueType(payload, "payload.amount", null)).toBe("numeric");
  expect(observedValueType(payload, "payload.platform", null)).toBe("string");
});

test("nothing is inferred from a type that is not a metric value", () => {
  expect(observedValueType(payload, "payload.ok", null)).toBeNull();
  expect(observedValueType(payload, "payload.tags", null)).toBeNull();
  expect(observedValueType(payload, "payload.missing", null)).toBeNull();
  expect(observedValueType(createPayloadLookup(""), "payload.amount", null)).toBeNull();
  expect(observedValueType(payload, "   ", null)).toBeNull();
});

test("a Zen expression infers from its evaluated readout, not the payload", () => {
  expect(
    observedValueType(payload, "payload.amount / 100", {
      state: "value",
      kind: "number",
      text: "0.425",
    }),
  ).toBe("numeric");
  expect(
    observedValueType(payload, "upper(payload.platform)", {
      state: "value",
      kind: "string",
      text: '"WEB"',
    }),
  ).toBe("string");
  expect(
    observedValueType(payload, "payload.amount > 1", {
      state: "value",
      kind: "boolean",
      text: "true",
    }),
  ).toBeNull();
  expect(
    observedValueType(payload, "payload.amount / 100", { state: "missing" }),
  ).toBeNull();
});

test("a previous expression result never drives measurement type inference", () => {
  expect(observedValueType(payload, "payload.amount / 100", {
    state: "value", kind: "string", text: '"old"', stale: true,
  })).toBeNull();
});

test("a locally resolved path outranks a stale evaluated readout", () => {
  expect(
    observedValueType(payload, "payload.platform", {
      state: "value",
      kind: "number",
      text: "42.5",
    }),
  ).toBe("string");
});

test("array value inference requires one common successful scalar kind", () => {
  expect(
    observedValueType(
      createPayloadLookup('{"data":[{"value":5},{"value":12}]}'),
      "item.value",
      {
        state: "values",
        kind: "number",
        text: "2 numeric values · 5, 12",
        candidates: 2,
        evaluated: 2,
        missing: 0,
        failed: 0,
      },
      {
        eventPaths: [],
        itemPaths: [
          {
            path: "item.value",
            relativePath: "value",
            scope: "item",
            kind: "number",
            preview: "2 numeric values · 5, 12",
            leaf: true,
            depth: 1,
            sampleCount: 2,
            missingCount: 0,
            failedCount: 0,
            successfulKind: "number",
            examples: ["5", "12"],
          },
        ],
        arrayPaths: [],
        sourceState: "array",
        candidates: 2,
        itemObjects: 2,
        error: null,
      },
    ),
  ).toBe("numeric");
  expect(
    observedValueType(
      createPayloadLookup(""),
      "item.value",
      {
        state: "values",
        kind: "mixed",
        text: "2 values",
        candidates: 2,
        evaluated: 2,
        missing: 0,
        failed: 0,
      },
      null,
    ),
  ).toBeNull();
});

const descriptor = {
  id: definition.descriptors[0]!.id,
  name: "Shared events",
  description: null,
  enabled: true,
  revision: 1,
  selectors: [{ path: "eventName" }],
  definitions: [],
  timestampSource: "wall_clock" as const,
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
};
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a valid configuration can reach review and save disabled without reading or requiring samples", async () => {
  const user = userEvent.setup();
  const writes: Record<string, unknown>[] = [];
  globalThis.fetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("validate"))
        return Response.json({ diagnostics: [] });
      if (String(input) === "/api/control/definitions") {
        writes.push(JSON.parse(String(init?.body)));
        return Response.json({
          value: {
            definitionId: definition.id,
            metricId: definition.metricId,
            version: 1,
            breaking: false,
          },
          snapshotVersion: "1",
        });
      }
      throw new Error(`Unexpected request: ${input}`);
    },
  ) as unknown as typeof fetch;
  renderWithClient(
    <MetricWizard
      descriptors={[descriptor]}
      namespaces={[
        {
          id: definition.namespaceId,
          name: "default",
          isDefault: true,
          revision: 1,
          metricCount: 0,
          derivedMetricCount: 0,
        },
      ]}
      initialNamespaceId={definition.namespaceId}
      initialAssociation={{ descriptorId: descriptor.id, keyBinding: [{ path: "eventName", values: [] }] }}
      returnTo={null}
      canReadSamples={false}
    />,
  );
  expect(screen.queryByLabelText("Value field")).toBeNull();
  expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBeTrue();
  await user.click(screen.getByRole("button", { name: "Use any value for eventName" }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  await user.type(screen.getByLabelText("Value field"), "duration_ms");
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Review metric" }).hasAttribute("disabled"),
    ).toBeFalse(),
  );
  await user.click(screen.getByRole("button", { name: "Review metric" }));
  await user.type(screen.getByLabelText("Metric name"), "latency");
  expect(screen.getByText(/Untested: no examples/)).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: "Create and start collecting" })
      .hasAttribute("disabled"),
  ).toBeTrue();
  await user.click(screen.getByRole("button", { name: "Save disabled" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    enabled: false,
    valueExpression: "duration_ms",
    descriptors: [{ descriptorId: descriptor.id }],
  });
});

test("an explicit timestamp override resolves conflicting descriptor defaults", async () => {
  const user = userEvent.setup();
  globalThis.fetch = mock(async () =>
    Response.json({ diagnostics: [] }),
  ) as unknown as typeof fetch;
  const second = {
    ...descriptor,
    id: definition.descriptors[1]!.id,
    name: "Timed events",
    timestampSource: "field" as const,
    timestampPath: "timestamp",
    timestampEncoding: "epoch_millis" as const,
    timestampFailurePolicy: "wall_clock_fallback" as const,
  };
  renderWithClient(
    <MetricWizard
      descriptors={[descriptor, second]}
      namespaces={[
        {
          id: definition.namespaceId,
          name: "default",
          isDefault: true,
          revision: 1,
          metricCount: 0,
          derivedMetricCount: 0,
        },
      ]}
      initialNamespaceId={definition.namespaceId}
      definition={{ ...definition, timestampSource: null }}
      returnTo={null}
      canReadSamples={false}
    />,
  );
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Selected descriptors have different event-time defaults",
  );
  expect(
    screen.getByRole("button", { name: "Review metric" }).hasAttribute("disabled"),
  ).toBeTrue();
  await user.click(screen.getByRole("button", { name: "Arrival time" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Review metric" }).hasAttribute("disabled"),
    ).toBeFalse(),
  );
  expect(screen.queryByRole("alert")).toBeNull();
});

test("selecting array mode keeps untouched required diagnostics quiet without allowing continuation", async () => {
  const user = userEvent.setup();
  const requests: Record<string,unknown>[] = [];
  globalThis.fetch = mock(async (input:RequestInfo|URL,init?:RequestInit) => {
    if(!String(input).endsWith("validate")) throw new Error(`Unexpected request: ${input}`);
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return Response.json({diagnostics:[
      ...(!body.valueExpression.trim() ? [{section:"value",code:"zen_expression_required",start:0,end:0,message:"Enter a value expression."}] : []),
      ...(body.rowSourceExpression === "" ? [{section:"rowSource",code:"zen_expression_required",start:0,end:0,message:"Enter an array-source expression."}] : []),
    ]});
  }) as unknown as typeof fetch;
  renderWithClient(<MetricWizard descriptors={[descriptor]}
    namespaces={[{id:definition.namespaceId,name:"default",isDefault:true,revision:1,metricCount:0,derivedMetricCount:0}]}
    initialNamespaceId={definition.namespaceId} initialAssociation={{descriptorId:descriptor.id,keyBinding:[{path:"eventName",values:[]}]}}
    returnTo={null} canReadSamples={false} />);
  await user.click(screen.getByRole("button",{name:"Use any value for eventName"}));
  await user.click(screen.getByRole("button",{name:"Continue"}));
  await user.click(screen.getByRole("button",{name:"Each array item"}));
  await waitFor(()=>expect(requests.some(body=>body.rowSourceExpression === "")).toBeTrue());
  expect(screen.queryByText("Enter an array-source expression.")).toBeNull();
  expect(screen.queryByText("Enter a value expression.")).toBeNull();
  expect(screen.getByRole("button",{name:"Review metric"}).hasAttribute("disabled")).toBeTrue();
  await user.click(screen.getByRole("button",{name:"Use an expression"}));
  expect(screen.queryByText("Enter an array-source expression.")).toBeNull();
  expect(await screen.findByText("Write an expression")).toBeTruthy();
  const content = screen.getByRole("textbox",{name:"Array-source expression"});
  const editor = EditorView.findFromDOM(content)!;
  await act(async()=>editor.dispatch({changes:{from:0,to:editor.state.doc.length,insert:"results"}}));
  await user.click(screen.getByRole("button",{name:"Count items"}));
  await waitFor(()=>expect(screen.getByRole("button",{name:"Review metric"}).hasAttribute("disabled")).toBeFalse());
  await act(async()=>editor.dispatch({changes:{from:0,to:editor.state.doc.length,insert:""}}));
  await waitFor(()=>expect(screen.getByText("Enter an array-source expression.")).toBeTruthy());
  expect(screen.getByRole("button",{name:"Review metric"}).hasAttribute("disabled")).toBeTrue();
  await user.click(screen.getByRole("button",{name:"Each event"}));
  await user.click(screen.getByRole("button",{name:"Each array item"}));
  expect(screen.queryByText("Enter an array-source expression.")).toBeNull();
});

test("array-field and expression modes retain their input and save one canonical source", async () => {
  const user = userEvent.setup();
  const writes: Record<string,unknown>[] = [];
  globalThis.fetch = mock(async (input:RequestInfo|URL, init?:RequestInit) => {
    if(String(input).endsWith("validate")) return Response.json({diagnostics:[]});
    if(String(input)==="/api/control/definitions") {
      writes.push(JSON.parse(String(init?.body)));
      return Response.json({value:{definitionId:definition.id,metricId:definition.metricId,version:1,breaking:false},snapshotVersion:"1"});
    }
    throw new Error(`Unexpected request: ${input}`);
  }) as unknown as typeof fetch;
  renderWithClient(<MetricWizard descriptors={[descriptor]}
    namespaces={[{id:definition.namespaceId,name:"default",isDefault:true,revision:1,metricCount:0,derivedMetricCount:0}]}
    initialNamespaceId={definition.namespaceId} initialAssociation={{descriptorId:descriptor.id,keyBinding:[{path:"eventName",values:[]}]}}
    returnTo={null} canReadSamples={false} />);
  await user.click(screen.getByRole("button",{name:"Use any value for eventName"}));
  await user.click(screen.getByRole("button",{name:"Continue"}));
  await user.click(screen.getByRole("button",{name:"Each array item"}));
  await user.type(screen.getByLabelText("Array field"),"results");
  await user.click(screen.getByRole("button",{name:"Use an expression"}));
  const content = screen.getByRole("textbox",{name:"Array-source expression"});
  const editor = EditorView.findFromDOM(content)!;
  expect(editor.state.doc.toString()).toBe("results");
  await act(async()=>editor.dispatch({changes:{from:0,to:editor.state.doc.length,insert:"filter(results, #.won)"}}));
  await user.click(screen.getByRole("button",{name:"Use an array field"}));
  expect((screen.getByLabelText("Array field") as HTMLInputElement).value).toBe("results");
  await user.clear(screen.getByLabelText("Array field"));
  await user.type(screen.getByLabelText("Array field"),"players");
  await user.click(screen.getByRole("button",{name:"Use an expression"}));
  expect(EditorView.findFromDOM(screen.getByRole("textbox",{name:"Array-source expression"}))!.state.doc.toString()).toBe("filter(results, #.won)");
  await user.click(screen.getByRole("button",{name:"Count items"}));
  await waitFor(()=>expect(screen.getByRole("button",{name:"Review metric"}).hasAttribute("disabled")).toBeFalse());
  await user.click(screen.getByRole("button",{name:"Review metric"}));
  await user.type(screen.getByLabelText("Metric name"),"winners");
  await user.click(screen.getByRole("button",{name:"Save disabled"}));
  await waitFor(()=>expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({valueExpression:"1",rowSource:{kind:"array",expression:"filter(results, #.won)"},enabled:false});
});
