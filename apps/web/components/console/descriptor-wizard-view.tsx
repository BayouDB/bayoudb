"use client";

import { checkoutJson, checkoutRule } from "@/lib/ui/checkout-example";
import { createClientId } from "@/lib/ui/client-id";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { isKeySelector, type DescriptorSelector, type TaggedScalar, type TimestampSource } from "@/lib/db/metadata-types";
import { timestampSourceFromColumns } from "@/lib/db/timestamps";
import { descriptorFormSchema, emptyTaggedScalar, type DescriptorDraft } from "@/lib/ui/authoring-model";
import { descriptorExampleMatch, MAX_DESCRIPTOR_EXAMPLES, MAX_DESCRIPTOR_EXAMPLES_BYTES, parseDescriptorExamples, scalarText, type DescriptorExample } from "@/lib/ui/descriptor-examples";
import { payloadPaths } from "@/lib/ui/payload-paths";
import { normalizeStaticPath } from "@/lib/validation/static-path";
import { api, catalogBase, decodePayload, type CatalogPayload, type Descriptor } from "./api";
import { useConfirmationDialog } from "./confirmation-dialog";
import { DescriptorDeleteDialog } from "./descriptor-delete-dialog";
import { DescriptorSampleDialog } from "./descriptor-sample-dialog";
import { useFirstRun } from "./first-run-provider";
import { MoreActionsMenu } from "./more-actions-menu";
import { PathField } from "./path-field";
import { PayloadView } from "./payload-view";
import { View, ViewHeader } from "./primitives";
import { AuthoringPanel, GuidedAuthoringWorkspace } from "./wizard";

export { descriptorExampleMatch } from "@/lib/ui/descriptor-examples";
export type DescriptorCreatedResult = "ok";
type DescriptorForm = DescriptorDraft;
type FieldTimestamp = Extract<TimestampSource, { kind: "field" }>;
type MutationResponse = { value: { descriptorId: string; revision: number }; snapshotVersion: string };
function descriptorTimestampFields(source: DescriptorForm["timestampSource"]): Pick<
  Descriptor,
  "timestampSource" | "timestampPath" | "timestampEncoding" | "timestampFailurePolicy"
> {
  if (source.kind === "wallClock") {
    return {
      timestampSource: "wall_clock",
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
  }
  return {
    timestampSource: "field",
    timestampPath: source.path,
    timestampEncoding: ({ epochSeconds: "epoch_seconds", epochMillis: "epoch_millis", iso8601: "iso8601" } as const)[source.encoding],
    timestampFailurePolicy: source.onFailure === "rejectOutput" ? "reject_output" : "wall_clock_fallback",
  };
}

function ScalarEditor({
  index,
  value,
  onChange,
  error,
}: {
  index: number;
  value: TaggedScalar;
  onChange: (value: TaggedScalar) => void;
  error?: string;
}) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
      <Field>
        <FieldLabel htmlFor={`selector-type-${index}`}>Expected type {index + 1}</FieldLabel>
        <Select items={[{ value: "string", label: "String" }, { value: "number", label: "Number" }, { value: "boolean", label: "Boolean" }, { value: "null", label: "Null" }]} value={value.type} onValueChange={(next) => { if (next) onChange(emptyTaggedScalar(next as TaggedScalar["type"])); }}>
          <SelectTrigger id={`selector-type-${index}`} size="sm"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="string">String</SelectItem>
            <SelectItem value="number">Number</SelectItem>
            <SelectItem value="boolean">Boolean</SelectItem>
            <SelectItem value="null">Null</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {value.type === "null" ? (
        <Field>
          <FieldLabel>Expected value {index + 1}</FieldLabel>
          <code className="font-mono text-xs">null</code>
          <FieldDescription>Exact JSON null</FieldDescription>
        </Field>
      ) : value.type === "boolean" ? (
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor={`selector-value-${index}`}>Expected value {index + 1}</FieldLabel>
          <Select items={[{ value: "true", label: "true" }, { value: "false", label: "false" }]} value={String(value.value)} onValueChange={(next) => { if (next) onChange({ type: "boolean", value: next === "true" }); }}>
            <SelectTrigger id={`selector-value-${index}`} size="sm" aria-invalid={Boolean(error)}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="true">true</SelectItem>
              <SelectItem value="false">false</SelectItem>
            </SelectContent>
          </Select>
          <FieldError>{error}</FieldError>
        </Field>
      ) : (
        <Field data-invalid={Boolean(error)}>
          <FieldLabel htmlFor={`selector-value-${index}`}>Expected value {index + 1}</FieldLabel>
          <Input
            id={`selector-value-${index}`}
            className="font-mono"
            aria-label={`Expected ${value.type} for selector ${index + 1}`}
            aria-invalid={Boolean(error)}
            value={value.value}
            placeholder={value.type === "number" ? "42.5" : "checkout"}
            onChange={(event) => onChange({ type: value.type, value: event.target.value })}
          />
          <FieldError>{error}</FieldError>
        </Field>
      )}
    </div>
  );
}

export function DescriptorWizardView({
  mode, initialDescriptor, initialKeyHash, initialNotice, canRead, canWrite, canReadSamples, checkoutExample = false, canCreateMetric = false,
}: {
  mode: "create" | "edit";
  initialDescriptor?: Descriptor;
  checkoutExample?: boolean;
  canCreateMetric?: boolean;
  initialKeyHash?: string;
  initialNotice?: { tone: "ok" | "warn"; text: string };
  canRead: boolean;
  canWrite: boolean;
  canReadSamples: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const journey = useFirstRun();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [descriptor, setDescriptor] = useState(initialDescriptor ?? null);
  const [draft, setDraft] = useState<DescriptorDraft>(() => ({
    name: initialDescriptor?.name ?? (checkoutExample ? "Completed checkouts" : ""),
    archiveRetentionHours: initialDescriptor?.archiveRetentionHours ?? null,
    selectors: structuredClone(initialDescriptor?.selectors ?? (checkoutExample ? [checkoutRule] : [])),
    timestampSource: initialDescriptor ? timestampSourceFromColumns(initialDescriptor, "descriptor")! : { kind: "wallClock" },
  }));
  const [step, setStep] = useState(0);
  const [path, setPath] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const [nameTouched, setNameTouched] = useState(false);
  const [timeOpen, setTimeOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fieldTime, setFieldTime] = useState<FieldTimestamp>(() => draft.timestampSource.kind === "field" ? draft.timestampSource : { kind: "field", path: "", encoding: "iso8601", onFailure: "wallClockFallback" });
  const [examples, setExamples] = useState<DescriptorExample[]>(checkoutExample ? [{ id: "checkout", json: checkoutJson, source: "Checkout" }] : []);
  const [selectedExample, setSelectedExample] = useState<string | null>(checkoutExample ? "checkout" : null);
  const [sampleDialog, setSampleDialog] = useState<"traffic" | "json" | null>(null);
  const [referenceDismissed, setReferenceDismissed] = useState(false);
  const [referencePending, setReferencePending] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(initialNotice ?? null);
  const referenceRequest = useRef<AbortController | null>(null);
  const noticeConsumed = useRef(false);
  useEffect(() => () => referenceRequest.current?.abort(), []);
  useEffect(() => {
    if (!initialNotice || !initialDescriptor || noticeConsumed.current) return;
    noticeConsumed.current = true;
    router.replace(`/descriptors/${initialDescriptor.id}`, { scroll: false });
  }, [initialNotice, initialDescriptor, router]);

  const selectors = draft.selectors;
  const validation = useMemo(() => descriptorFormSchema.safeParse(draft), [draft]);
  const issues = validation.success ? [] : validation.error.issues;
  const issue = (...path: Array<string | number>) => issues.find(item => item.path.join(".") === path.join("."))?.message;
  const blocked = mode === "edit" && !descriptor
    ? "This descriptor is unavailable."
    : !draft.name.trim() && !nameTouched
      ? "Name the events you want to match."
      : !selectors.length && draft.name.trim()
        ? "Add an exact condition or an index field to continue."
        : issues[0]?.message ?? null;
  const results = useMemo(() => examples.map(example => ({ ...example, result: descriptorExampleMatch(example.json, selectors) })), [examples, selectors]);
  const matching = results.filter(example => example.result.kind === "match").length;
  const activeExample = examples.find(example => example.id === selectedExample);
  const observed = useMemo(() => {
    const fields = new Map<string, ReturnType<typeof payloadPaths>["paths"][number]>();
    for (const example of examples) for (const field of payloadPaths(example.json).paths) if (field.leaf && !fields.has(field.path)) fields.set(field.path, field);
    return [...fields.values()];
  }, [examples]);
  const suggestions = observed.filter(field => !selectors.some(selector => selector.path === field.path) && field.path.toLowerCase().includes(path.toLowerCase())).slice(0, 8);
  const keySelectors = selectors.flatMap((selector, index) => isKeySelector(selector) ? [{ selector, index }] : []);
  const conditions = selectors.flatMap((selector, index) => selector.expected ? [{ selector, index }] : []);
  const proposedTime = descriptorTimestampFields(draft.timestampSource);
  const timeChanged = descriptor && (descriptor.timestampSource !== proposedTime.timestampSource || descriptor.timestampPath !== proposedTime.timestampPath || descriptor.timestampEncoding !== proposedTime.timestampEncoding);
  const inheriting = descriptor?.definitions.filter(item => item.inheritsTimestamp) ?? [];
  const versionWarning = timeChanged && inheriting.length ? `Changing this default starts a new metric version for ${inheriting.length} inheriting metric${inheriting.length === 1 ? "" : "s"}: ${inheriting.map(item => item.name).join(", ")}. Metrics with their own override are unaffected.` : null;
  const timeSummary = draft.timestampSource.kind === "wallClock" ? "Arrival time" : `${draft.timestampSource.path || "Choose a path"} · ${draft.timestampSource.encoding} · ${draft.timestampSource.onFailure === "rejectOutput" ? "reject output" : "fall back to arrival time"}`;

  function updateSelector(index: number, selector: DescriptorSelector) {
    setDraft(current => ({ ...current, selectors: current.selectors.map((value, position) => position === index ? selector : value) }));
  }
  function removeSelector(index: number) {
    setDraft(current => ({ ...current, selectors: current.selectors.filter((_, position) => position !== index) }));
  }
  function addKey(raw: string) {
    try {
      const normalized = normalizeStaticPath(raw, "path");
      if (!selectors.some(selector => isKeySelector(selector) && selector.path === normalized)) setDraft(current => ({ ...current, selectors: [...current.selectors, { path: normalized }] }));
      setPath(""); setPathError(null);
    } catch { setPathError("Use a dotted object path without arrays or wildcards."); }
  }
  function addExamples(json: string[], source: string, reference?: string): boolean {
    if (reference && examples.some(example => example.id === reference)) return true;
    const next = json.map((value, index) => ({ id: reference && json.length === 1 ? reference : `${createClientId()}:${index}`, json: value, source }));
    if (examples.length + next.length > MAX_DESCRIPTOR_EXAMPLES) throw new Error("Keep up to 20 test examples. Remove an example before adding more.");
    if ([...examples, ...next].reduce((bytes, example) => bytes + new TextEncoder().encode(example.json).byteLength, 0) > MAX_DESCRIPTOR_EXAMPLES_BYTES) throw new Error("Examples must fit within 4 MiB in total. Remove an example before adding more.");
    setExamples(current => [...current, ...next]);
    return true;
  }
  async function addReference() {
    if (!initialKeyHash || !canReadSamples) return;
    const controller = new AbortController(); referenceRequest.current = controller;
    setReferencePending(true); setMessage(null);
    try {
      const scope = descriptor ? { kind: "descriptor" as const, descriptorId: descriptor.id } : { kind: "unmatched" as const };
      const response = await api<CatalogPayload | { oversized: unknown }>(`${catalogBase(scope)}/${initialKeyHash}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if ("oversized" in response) throw new Error("This retained example is too large. Choose another example or paste JSON.");
      addExamples(parseDescriptorExamples(decodePayload(response)), "Retained sample", `${catalogBase(scope)}:${initialKeyHash}`);
      setReferenceDismissed(true);
    } catch (error) { if (!controller.signal.aborted) setMessage({ tone: "danger", text: error instanceof Error ? error.message : "Could not load the example." }); }
    finally { if (!controller.signal.aborted) setReferencePending(false); }
  }
  function updateTime(patch: Partial<FieldTimestamp>) {
    const next = { ...fieldTime, ...patch }; setFieldTime(next); setDraft(current => ({ ...current, timestampSource: next }));
  }
  const save = useMutation({
    mutationFn: async (values: DescriptorDraft) => {
      const result = await api<MutationResponse>(descriptor ? `/api/control/descriptors/${descriptor.id}` : "/api/control/descriptors", {
        method: descriptor ? "PATCH" : "POST",
        body: JSON.stringify({ ...values, ...(descriptor ? { revision: descriptor.revision } : {}) }),
      });
      return { result, values, creating: !descriptor };
    },
    onMutate: () => setMessage(null),
    onSuccess: ({ result, values, creating }) => {
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] });
      journey.mergeRequiredSnapshotVersion(result.snapshotVersion);
      if (creating) {
        journey.setSeed({ eventJson: results.find(example => example.result.kind === "match")?.json ?? "", descriptorId: result.value.descriptorId, descriptorName: values.name, keyHash: null, requiredSnapshotVersion: result.snapshotVersion, metric: null, equation: null });
        router.replace(`/descriptors/${result.value.descriptorId}?created=ok`);
      } else {
        setDescriptor(current => current ? { ...current, ...descriptorTimestampFields(values.timestampSource), name: values.name, archiveRetentionHours: values.archiveRetentionHours, selectors: values.selectors, revision: result.value.revision } : current);
        setMessage({ tone: "ok", text: "Descriptor saved." });
      }
      router.refresh();
    },
    onError: error => setMessage({ tone: "danger", text: error.message }),
  });
  const toggle = useMutation({
    mutationFn: async (value: Descriptor) => ({ value, result: await api<MutationResponse>(`/api/control/descriptors/${value.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !value.enabled, revision: value.revision }) }) }),
    onSuccess: ({ value, result }) => {
      setDescriptor({ ...value, enabled: !value.enabled, revision: result.value.revision });
      setMessage({ tone: "ok", text: `Descriptor ${value.enabled ? "disabled" : "enabled"}.` });
      void queryClient.invalidateQueries({ queryKey: ["control", "descriptors"] }); router.refresh();
    },
    onError: error => setMessage({ tone: "danger", text: error.message }),
  });
  async function toggleEnabled() {
    if (!descriptor || !canWrite) return;
    if (descriptor.enabled && descriptor.definitions.length && !await confirm({ title: `Disable descriptor “${descriptor.name}”?`, description: "Enabled metrics must remain assigned to another active descriptor.", confirmLabel: "Disable descriptor", variant: "destructive" })) return;
    toggle.mutate(descriptor);
  }
  const useCheckout = descriptor && descriptor.id === journey.seed?.descriptorId && journey.seed.eventJson === checkoutJson;
  const pending = save.isPending || toggle.isPending;
  const recipe = <div className="grid gap-1 text-xs">
    <p>{keySelectors.length ? <>Indexes by {keySelectors.map(({ selector }, index) => <span key={index}>{index ? " + " : ""}<code>{selector.path}</code></span>)}. Values can vary.</> : "No index fields selected."}</p>
    {conditions.length ? <p>Only when {conditions.map(({ selector }, index) => <span key={index}>{index ? " and " : ""}<code>{selector.path || "(choose a path)"} = {scalarText(selector.expected!)}</code></span>)}.</p> : null}
    <p className="text-muted-foreground">Other payload fields may differ between events.</p>
  </div>;
  const exampleChecks = <div className="grid min-w-0 gap-3">
    <p className="text-xs" role="status">{examples.length ? `${examples.length} ${examples.length === 1 ? "example" : "examples"} · ${matching} matched · ${examples.length - matching} skipped` : "No examples attached. You can still create this descriptor."}</p>
    {results.map((example, index) => <div key={example.id} className="flex min-w-0 items-start gap-1 border-b pb-2">
      <Button type="button" variant="ghost" className="h-auto min-w-0 flex-1 flex-col items-start gap-1 whitespace-normal text-left" onClick={() => setSelectedExample(current => current === example.id ? null : example.id)} aria-expanded={selectedExample === example.id}>
        <span className="text-xs">{example.source} · Example {index + 1}</span>
        <span className={example.result.kind === "match" ? "text-status-ok text-xs" : "text-status-warn text-xs"}>{example.result.kind === "match" ? "Matches" : example.result.message}</span>
      </Button>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove example ${index + 1}`} onClick={() => setExamples(current => current.filter(item => item.id !== example.id))}><XIcon /></Button>
    </div>)}
    {activeExample ? <div className="grid min-w-0 gap-2">
      <PayloadView json={activeExample.json} label="Example payload" />
      <span className="text-muted-foreground text-xs">Add a field to the index</span>
      <div className="flex flex-wrap gap-1">{payloadPaths(activeExample.json).paths.filter(field => field.leaf && !selectors.some(selector => isKeySelector(selector) && selector.path === field.path)).slice(0, 24).map(field => <Button key={field.path} type="button" variant="outline" size="sm" disabled={!canWrite} onClick={() => addKey(field.path)}><PlusIcon /><code className="max-w-64 truncate">{field.path}</code></Button>)}</div>
    </div> : null}
    {examples.length ? <Button type="button" className="justify-self-start" variant="ghost" size="sm" onClick={() => { setExamples([]); setSelectedExample(null); }}>Clear examples</Button> : null}
  </div>;

  return <View hasToolbar={false}>
    <ViewHeader title={descriptor?.name ?? "New descriptor"} caption={descriptor ? `revision ${descriptor.revision} · ${descriptor.enabled ? "active" : "disabled"}` : "Choose the fields that incoming JSON must have."} actions={<>
      <Link className={buttonVariants({ variant: "outline", size: "sm" })} href="/descriptors">Back to descriptors</Link>
      {descriptor?.enabled && canRead && canCreateMetric ? <Link className={buttonVariants({ size: "sm" })} href={`/metrics/new?descriptor=${descriptor.id}${useCheckout ? "&example=checkout" : ""}`}>Create metric</Link> : null}
      {descriptor && canWrite && !descriptor.enabled ? <Button variant="outline" size="sm" disabled={pending} onClick={() => void toggleEnabled()}>Enable</Button> : null}
      {descriptor && canWrite ? <MoreActionsMenu size="sm" disabled={pending} actions={[...(descriptor.enabled ? [{ label: "Disable descriptor…", destructive: true, onSelect: () => void toggleEnabled() }] : []), { label: "Delete descriptor…", destructive: true, onSelect: () => setDeleteOpen(true) }]} /> : null}
    </>} />
    <GuidedAuthoringWorkspace currentStep={step} onStepChange={setStep} recipe={<><strong>{draft.name || "Unnamed descriptor"}</strong><span>· {conditions.length} exact condition{conditions.length === 1 ? "" : "s"} · {keySelectors.length} index field{keySelectors.length === 1 ? "" : "s"}</span></>}
      steps={[
        { id: "descriptor-define", label: "Define", title: "What identifies this family of events?", description: checkoutExample ? "Try changing the expected value to checkout.started. Watch the example, then switch back to checkout.completed for the walkthrough." : "Set an exact condition to require a specific value, or index a field to accept different values. Every rule must match.", blocked, content: <div className="grid min-w-0 items-start gap-6 min-[1100px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
          <AuthoringPanel title="Event identity">
            {message ? <Alert variant={message.tone}><AlertDescription>{message.text}</AlertDescription></Alert> : null}
            <Field data-invalid={nameTouched && Boolean(issue("name"))}>
              <FieldLabel htmlFor="descriptor-name">Descriptor name</FieldLabel>
              <Input placeholder="Completed checkouts" id="descriptor-name" value={draft.name} disabled={!canWrite} onBlur={() => setNameTouched(true)} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))} />
              {nameTouched ? <FieldError>{issue("name")}</FieldError> : null}
            </Field>
            <section className="grid gap-3" aria-label="Exact conditions">
              <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">Exact conditions</h3><Button type="button" size="sm" variant="outline" disabled={!canWrite} onClick={() => setDraft(current => ({ ...current, selectors: [...current.selectors, { path: "", expected: { type: "string", value: "" } }] }))}>Add exact condition</Button></div>
              <p className="text-xs text-muted-foreground">Require a field to equal a value, like <code>eventName</code> equal to <code>checkout.completed</code>.</p>
              {conditions.map(({ selector, index }) => <fieldset key={index} disabled={!canWrite} className="grid min-w-0 gap-3 rounded-lg border p-3">
                <div className="flex items-start gap-2"><div className="min-w-0 flex-1"><PathField id={`condition-path-${index}`} label={`Condition path ${index + 1}`} value={selector.path} onChange={value => updateSelector(index, { ...selector, path: value })} paths={observed} payload={activeExample?.json ?? ""} error={issue("selectors", index, "path")} /></div><Button type="button" variant="ghost" size="icon-sm" disabled={!canWrite} aria-label={`Remove condition ${index + 1}`} onClick={() => removeSelector(index)}><XIcon /></Button></div>
                <ScalarEditor index={index} value={selector.expected!} onChange={expected => updateSelector(index, { ...selector, expected })} error={issue("selectors", index, "value")} />
              </fieldset>)}
            </section>
            <section className="grid gap-2" aria-label="Index events by">
              <h3 className="text-sm font-medium">Index events by</h3><p className="text-muted-foreground text-xs">Index a field like region to let each metric choose which regions to include. Its value must be a string, number or boolean.</p>
              {keySelectors.map(({ selector, index }) => <div className="flex min-w-0 items-center gap-2 border-b py-2" key={index}><code className="min-w-0 break-all text-xs">{selector.path}</code><span className="text-muted-foreground flex-1 text-xs">any scalar value</span><Button type="button" variant="ghost" size="icon-sm" disabled={!canWrite} aria-label={`Remove index field ${selector.path}`} onClick={() => removeSelector(index)}><XIcon /></Button></div>)}
              <div className="flex items-start gap-2"><Input aria-label="Index field path" className="font-mono" placeholder="region" value={path} disabled={!canWrite} onChange={event => setPath(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addKey(path); } }} /><Button type="button" variant="outline" disabled={!canWrite} onClick={() => addKey(path)}>Add field</Button></div>
              {pathError ? <FieldError>{pathError}</FieldError> : null}
              <div className="flex flex-wrap gap-1">{suggestions.map(field => <Button type="button" key={field.path} size="sm" variant="ghost" disabled={!canWrite} onClick={() => addKey(field.path)}><PlusIcon /><code>{field.path}</code></Button>)}</div>
              <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => setSampleDialog(canReadSamples ? "traffic" : "json")}>Find fields in samples</Button>
            </section>
            <Field>
              <FieldLabel htmlFor="archive-retention">Archive events for backfill</FieldLabel>
              <Select items={[{ value: "0", label: "Off" }, { value: "1", label: "1 hour" }, { value: "24", label: "1 day" }, { value: "168", label: "7 days" }]} value={String(draft.archiveRetentionHours ?? 0)} disabled={!canWrite} onValueChange={value => setDraft(current => ({ ...current, archiveRetentionHours: Number(value) || null }))}>
                <SelectTrigger id="archive-retention"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="0">Off</SelectItem><SelectItem value="1">1 hour</SelectItem><SelectItem value="24">1 day</SelectItem><SelectItem value="168">7 days</SelectItem></SelectContent>
              </Select>
              <FieldDescription>Keep matching events so future metrics can use them. Archiving starts when the engine receives this setting and uses extra storage.</FieldDescription>
            </Field>
            <Collapsible open={timeOpen} onOpenChange={setTimeOpen} className="grid gap-3 border-t pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-xs">Time · {timeSummary}</span><CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>Change time</CollapsibleTrigger></div>
              <CollapsibleContent className="grid gap-3"><fieldset disabled={!canWrite} className="grid gap-3">
                <ToggleGroup aria-label="Timestamp source" value={[draft.timestampSource.kind]} onValueChange={([next]) => { if (next) setDraft(current => ({ ...current, timestampSource: next === "wallClock" ? { kind: "wallClock" } : fieldTime })); }} disabled={!canWrite} variant="outline" spacing={0}>
                  <ToggleGroupItem value="wallClock">Arrival time</ToggleGroupItem><ToggleGroupItem value="field">Event field</ToggleGroupItem>
                </ToggleGroup>
                {draft.timestampSource.kind === "field" ? <>
                  <PathField id="descriptor-timestamp-path" label="Timestamp event path" value={fieldTime.path} onChange={value => updateTime({ path: value })} paths={observed} payload={activeExample?.json ?? ""} error={issue("timestampSource", "path")} />
                  <Field><FieldLabel htmlFor="descriptor-timestamp-encoding">Timestamp encoding</FieldLabel><Select items={[{ value: "iso8601", label: "ISO 8601" }, { value: "epochSeconds", label: "Epoch seconds" }, { value: "epochMillis", label: "Epoch milliseconds" }]} value={fieldTime.encoding} disabled={!canWrite} onValueChange={value => { if (value) updateTime({ encoding: value as FieldTimestamp["encoding"] }); }}><SelectTrigger id="descriptor-timestamp-encoding"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="iso8601">ISO 8601</SelectItem><SelectItem value="epochSeconds">Epoch seconds</SelectItem><SelectItem value="epochMillis">Epoch milliseconds</SelectItem></SelectContent></Select></Field>
                  <Field><FieldLabel htmlFor="descriptor-timestamp-failure">On parse failure</FieldLabel><Select items={[{ value: "wallClockFallback", label: "Fall back to arrival time" }, { value: "rejectOutput", label: "Reject output" }]} value={fieldTime.onFailure} disabled={!canWrite} onValueChange={value => { if (value) updateTime({ onFailure: value as FieldTimestamp["onFailure"] }); }}><SelectTrigger id="descriptor-timestamp-failure"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="wallClockFallback">Fall back to arrival time</SelectItem><SelectItem value="rejectOutput">Reject output</SelectItem></SelectContent></Select></Field>
                </> : null}
              </fieldset></CollapsibleContent>
            </Collapsible>
            {versionWarning ? <Alert variant="warn"><AlertDescription>{versionWarning}</AlertDescription></Alert> : null}
            <div className="rounded-lg border bg-surface-inset p-3" aria-label="Descriptor scope">{recipe}</div>
            <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
              <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>Advanced selector settings</CollapsibleTrigger>
              <CollapsibleContent className="grid gap-3 pt-3"><p className="text-muted-foreground text-xs">Selector order determines index identity. Examples never change this order.</p>
                {selectors.map((selector, index) => <div className="grid gap-2 border-b pb-3" key={index}>
                  <Input aria-label={`Selector path ${index + 1}`} value={selector.path} disabled={!canWrite} onChange={event => updateSelector(index, { ...selector, path: event.target.value })} />
                  <div className="flex flex-wrap items-center gap-2"><Badge variant="secondary">{isKeySelector(selector) ? "Key · any scalar" : "Match · exact scalar"}</Badge>
                    <Button variant="ghost" size="icon-sm" disabled={!canWrite || index === 0} aria-label={`Move selector ${index + 1} up`} onClick={() => setDraft(current => { const next = [...current.selectors]; [next[index - 1], next[index]] = [next[index]!, next[index - 1]!]; return { ...current, selectors: next }; })}><ArrowUpIcon /></Button>
                    <Button variant="ghost" size="icon-sm" disabled={!canWrite || index === selectors.length - 1} aria-label={`Move selector ${index + 1} down`} onClick={() => setDraft(current => { const next = [...current.selectors]; [next[index + 1], next[index]] = [next[index]!, next[index + 1]!]; return { ...current, selectors: next }; })}><ArrowDownIcon /></Button>
                  </div><FieldError>{issue("selectors", index, "path")}</FieldError>
                </div>)}
              </CollapsibleContent>
            </Collapsible>
          </AuthoringPanel>
          <AuthoringPanel role="complementary" title="Test examples" aside={<span className="text-muted-foreground text-xs">Optional</span>}>
            <p className="text-muted-foreground text-xs">Test matching without sending events. Select an example to inspect its fields.</p>
            <div className="flex flex-wrap gap-2">{canReadSamples ? <Button type="button" size="sm" variant="outline" onClick={() => setSampleDialog("traffic")}>Browse traffic</Button> : null}<Button type="button" size="sm" variant="outline" onClick={() => setSampleDialog("json")}>Paste JSON</Button></div>
            {journey.availableExample ? <div className="grid gap-2 rounded-lg border bg-card p-3"><p className="text-xs">A sent test event is available.</p><div className="flex flex-wrap gap-1"><Button type="button" size="sm" variant="outline" onClick={() => { try { addExamples(parseDescriptorExamples(journey.availableExample!.json), "Sent test event", journey.availableExample!.id); journey.dismissExample(); } catch (error) { setMessage({ tone: "danger", text: error instanceof Error ? error.message : "Could not add the example." }); } }}>Add to examples</Button><Button type="button" size="sm" variant="ghost" onClick={journey.dismissExample}>Dismiss</Button></div></div> : null}
            {initialKeyHash && !referenceDismissed && canReadSamples ? <div className="grid gap-2 rounded-lg border p-3"><span className="text-xs">A catalog example is available.</span><div className="flex flex-wrap gap-1"><Button type="button" variant="outline" size="sm" disabled={referencePending} onClick={() => void addReference()}>{referencePending ? "Loading…" : "Add catalog example"}</Button><Button type="button" variant="ghost" size="sm" onClick={() => { referenceRequest.current?.abort(); setReferenceDismissed(true); }}>Dismiss catalog example</Button></div></div> : null}
            {exampleChecks}
          </AuthoringPanel>
        </div> },
        { id: "descriptor-review", label: "Review", title: descriptor ? "Review and save this descriptor" : "Review and create this descriptor", blocked, content: <div className="grid gap-4">
          {message ? <Alert variant={message.tone}><AlertDescription>{message.text}</AlertDescription></Alert> : null}
          <div className="rounded-lg border bg-card p-4">{recipe}</div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs"><dt className="text-muted-foreground">Name</dt><dd>{draft.name}</dd><dt className="text-muted-foreground">Timestamp</dt><dd>{timeSummary}</dd><dt className="text-muted-foreground">Sample retention</dt><dd>7 days · sampling controlled at engine startup</dd><dt className="text-muted-foreground">Event archive</dt><dd>{draft.archiveRetentionHours ? `${draft.archiveRetentionHours} hours` : "Off"}</dd></dl>
          {versionWarning ? <Alert variant="warn"><AlertDescription>{versionWarning}</AlertDescription></Alert> : null}
          <Alert variant={examples.length ? matching === examples.length ? "ok" : "warn" : "info"}><AlertTitle>{examples.length ? `${matching} of ${examples.length} ${examples.length === 1 ? "example" : "examples"} matched` : "Not tested against examples"}</AlertTitle><AlertDescription>{examples.length ? "Only the attached examples were tested. New events must satisfy every rule." : "Examples are optional. The identity fields can be saved without one."}</AlertDescription></Alert>
          {examples.length ? exampleChecks : null}
          {descriptor?.definitions.length ? <Collapsible><CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>Affected metrics ({descriptor.definitions.length})</CollapsibleTrigger><CollapsibleContent><ul className="grid gap-1 p-3 text-xs">{descriptor.definitions.map(definition => <li key={definition.id}>{definition.namespaceName}/{definition.name}{definition.enabled ? "" : " (disabled)"}</li>)}</ul></CollapsibleContent></Collapsible> : null}
          <p className="text-muted-foreground text-xs">Next, create a metric to measure incoming events that match this descriptor.</p>
        </div> },
      ]}
      status={message?.text ?? "Examples are optional and never change the descriptor."}
      actions={canWrite ? <Button type="button" size="sm" disabled={pending || Boolean(blocked)} onClick={() => { if (validation.success) save.mutate(validation.data); }}>{pending ? "Saving…" : descriptor ? "Save descriptor" : "Create descriptor"}</Button> : null}
    />
    {sampleDialog ? <DescriptorSampleDialog initialTab={sampleDialog} paths={keySelectors.map(({ selector }) => selector.path)} canReadSamples={canReadSamples} onClose={() => setSampleDialog(null)} onAdd={addExamples} /> : null}
    {descriptor ? <DescriptorDeleteDialog descriptor={descriptor} open={deleteOpen} onOpenChange={setDeleteOpen} onDeleted={() => { setDeleteOpen(false); router.replace("/descriptors?deleted=1"); }} /> : null}
    {confirmationDialog}
  </View>;
}
