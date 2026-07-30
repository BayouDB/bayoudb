"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import {
  isKeySelector,
  type DescriptorSelector,
  type TaggedScalar,
} from "@/lib/db/metadata-types";
import { isExactJsonNumber, parseExactJson } from "@/lib/recommendations/exact-json";
import {
  descriptorDraftFromSuggestion,
  type SuggestionView,
} from "@/lib/ui/suggestion-model";
import {
  emptyTaggedScalar,
  moveItem,
  validateDescriptorDraft,
  type DescriptorDraft,
} from "@/lib/ui/authoring-model";
import { payloadPaths, type PayloadPath } from "@/lib/ui/payload-paths";
import { validateSampleTtlHours } from "@/lib/ui/sampling-model";

import {
  api,
  catalogBase,
  decodePayload,
  type CatalogEntry,
  type CatalogPage,
  type CatalogPayload,
  type Descriptor,
} from "./api";
import { DataTable, type Column } from "./data-table";
import { AiConsentControl } from "./ai-consent-control";
import { KeyCombinationPicker } from "./key-combination-picker";
import { PathField } from "./path-field";
import { PayloadView } from "./payload-view";
import {
  Badge,
  Disclosure,
  EmptyState,
  Field,
  Notice,
  Segmented,
  Spinner,
  Toolbar,
  ViewHeader,
} from "./primitives";
import { Wizard, WizardStepBody, type WizardStep } from "./wizard";

type StepId = "source" | "identity" | "retention" | "review";
type SelectorMode = "ignore" | "key" | "match";
type MutationResponse = {
  value: { descriptorId: string; revision: number };
  snapshotVersion: string;
  suggestionTransition?: "accepted" | "unchanged";
};
type OversizedPayload = { oversized: { keyHash: string; encodedBytes: number } };

const BLANK_DRAFT: DescriptorDraft = { name: "", selectors: [] };
const DEFAULT_DESCRIPTOR_TTL_HOURS = 168;

function scalarAtPath(payload: string, path: string): TaggedScalar | null {
  let current: unknown;
  try {
    current = parseExactJson(payload);
  } catch {
    return null;
  }
  for (const segment of path.trim().split(".")) {
    if (
      !segment
      || current === null
      || typeof current !== "object"
      || Array.isArray(current)
      || isExactJsonNumber(current)
      || !Object.hasOwn(current as Record<string, unknown>, segment)
    ) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  if (current === null) return { type: "null" };
  if (typeof current === "string") return { type: "string", value: current };
  if (typeof current === "boolean") return { type: "boolean", value: current };
  if (isExactJsonNumber(current)) return { type: "number", value: current.value };
  if (typeof current === "number" && Number.isFinite(current)) return { type: "number", value: String(current) };
  return null;
}

function scalarText(value: TaggedScalar): string {
  if (value.type === "null") return "null";
  if (value.type === "string") return JSON.stringify(value.value);
  return String(value.value);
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
    <div className="form-cols">
      <Field label={`Expected type ${index + 1}`} htmlFor={`selector-type-${index}`}>
        <select
          id={`selector-type-${index}`}
          className="select"
          value={value.type}
          onChange={(event) => onChange(emptyTaggedScalar(event.target.value as TaggedScalar["type"]))}
        >
          <option value="string">String</option>
          <option value="number">Number</option>
          <option value="boolean">Boolean</option>
          <option value="null">Null</option>
        </select>
      </Field>
      {value.type === "null" ? (
        <Field label={`Expected value ${index + 1}`} hint="Exact JSON null">
          <code>null</code>
        </Field>
      ) : value.type === "boolean" ? (
        <Field label={`Expected value ${index + 1}`} htmlFor={`selector-value-${index}`} error={error}>
          <select
            id={`selector-value-${index}`}
            className="select"
            value={String(value.value)}
            onChange={(event) => onChange({ type: "boolean", value: event.target.value === "true" })}
          >
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        </Field>
      ) : (
        <Field label={`Expected value ${index + 1}`} htmlFor={`selector-value-${index}`} error={error}>
          <input
            id={`selector-value-${index}`}
            className="input mono"
            aria-label={`Expected ${value.type} for selector ${index + 1}`}
            value={value.value}
            placeholder={value.type === "number" ? "42.5" : "checkout"}
            onChange={(event) => onChange({ type: value.type, value: event.target.value })}
          />
        </Field>
      )}
    </div>
  );
}

export function DescriptorWizardView({
  mode,
  initialDescriptor,
  initialSuggestion,
  initialKeyHash,
  canRead,
  canWrite,
  canReadSamples,
  canWriteSampling,
  canReadSuggestions,
  canWriteSuggestions,
  canWriteAi,
}: {
  mode: "create" | "edit";
  initialDescriptor?: Descriptor;
  initialSuggestion?: string;
  initialKeyHash?: string;
  canRead: boolean;
  canWrite: boolean;
  canReadSamples: boolean;
  canWriteSampling: boolean;
  canReadSuggestions: boolean;
  canWriteSuggestions: boolean;
  canWriteAi: boolean;
}) {
  const router = useRouter();
  const editing = mode === "edit";
  const [descriptor, setDescriptor] = useState(initialDescriptor ?? null);
  const [draft, setDraft] = useState<DescriptorDraft>(() => initialDescriptor
    ? { name: initialDescriptor.name, selectors: structuredClone(initialDescriptor.selectors) }
    : structuredClone(BLANK_DRAFT));
  const [samplingEnabled, setSamplingEnabled] = useState(initialDescriptor?.samplingEnabled ?? false);
  const [ttlHours, setTtlHours] = useState(String(initialDescriptor?.samplingTtlHours ?? DEFAULT_DESCRIPTOR_TTL_HOURS));
  const [current, setCurrent] = useState<StepId>(editing ? "identity" : "source");
  const [catalog, setCatalog] = useState<CatalogPage | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<CatalogEntry | null>(null);
  const [sourcePayload, setSourcePayload] = useState("");
  const [sourceKind, setSourceKind] = useState<"catalog" | "fallback" | "suggestion" | null>(null);
  const [sourceFilters, setSourceFilters] = useState<Record<string, string[]>>({});
  const [sourceLoading, setSourceLoading] = useState(false);
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [oversized, setOversized] = useState<OversizedPayload["oversized"] | null>(null);
  const [suggestionId, setSuggestionId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "danger"; text: string } | null>(null);
  const sourceRequest = useRef(0);
  const payloadRequest = useRef(0);

  const sourceBase = editing && descriptor
    ? catalogBase({ kind: "descriptor", descriptorId: descriptor.id })
    : catalogBase({ kind: "unmatched" });
  const pathsResult = useMemo(() => payloadPaths(sourcePayload), [sourcePayload]);
  const scalarPaths = useMemo(() => pathsResult.paths.filter(({ leaf }) => leaf), [pathsResult.paths]);
  const draftErrors = useMemo(() => validateDescriptorDraft(draft), [draft]);
  const ttlError = validateSampleTtlHours(ttlHours);

  const loadPayload = useCallback(async (entry: CatalogEntry, base: string) => {
    const request = ++payloadRequest.current;
    setSelectedEntry(entry);
    setPayloadLoading(true);
    setOversized(null);
    setMessage(null);
    try {
      const result = await api<CatalogPayload | OversizedPayload>(`${base}/${entry.keyHash}`);
      if (request !== payloadRequest.current) return;
      if ("oversized" in result) {
        setSourcePayload("");
        setSourceKind(null);
        setOversized(result.oversized);
        return;
      }
      setSourcePayload(decodePayload(result));
      setSourceKind("catalog");
    } catch (cause) {
      if (request === payloadRequest.current) {
        setMessage({
          tone: "danger",
          text: cause instanceof Error ? cause.message : "Could not load the retained payload.",
        });
      }
    } finally {
      if (request === payloadRequest.current) setPayloadLoading(false);
    }
  }, []);

  useEffect(() => {
    if (editing || !canRead || !canReadSamples || initialSuggestion) return;
    const request = ++sourceRequest.current;
    payloadRequest.current += 1;
    void Promise.resolve().then(() => {
      if (request !== sourceRequest.current) return;
      setSourceLoading(true);
      setCatalog(null);
      setSelectedEntry(null);
      setOversized(null);
      setSourceFilters({});
    });
    void api<CatalogPage>(`${sourceBase}?limit=200`)
      .then((result) => {
        if (request !== sourceRequest.current) return;
        setCatalog(result);
        const selected = result.entries.find(({ keyHash }) => keyHash === initialKeyHash) ?? result.entries[0];
        if (selected) void loadPayload(selected, sourceBase);
      })
      .catch((cause) => {
        if (request === sourceRequest.current) {
          setMessage({
            tone: "danger",
            text: cause instanceof Error ? cause.message : "Could not load event samples.",
          });
        }
      })
      .finally(() => {
        if (request === sourceRequest.current) setSourceLoading(false);
      });
  }, [canRead, canReadSamples, editing, initialKeyHash, initialSuggestion, loadPayload, sourceBase]);

  useEffect(() => {
    if (editing || !initialSuggestion) return;
    const controller = new AbortController();
    if (!canReadSuggestions || !canWriteSuggestions) {
      void Promise.resolve().then(() => {
        if (controller.signal.aborted) return;
        setMessage({
          tone: "danger",
          text: "Opening this suggestion requires suggestions:read and suggestions:write.",
        });
      });
      return () => controller.abort();
    }
    void api<{ suggestions: SuggestionView[] }>("/api/control/suggestions", { signal: controller.signal })
      .then(({ suggestions }) => {
        if (controller.signal.aborted) return;
        const suggestion = suggestions.find(({ id }) => id === initialSuggestion);
        const suggestionDraft = suggestion ? descriptorDraftFromSuggestion(suggestion) : null;
        if (!suggestionDraft) {
          setMessage({ tone: "danger", text: "The descriptor suggestion is unavailable or no longer pending." });
          return;
        }
        setDraft(suggestionDraft.draft);
        setSuggestionId(suggestionDraft.suggestionId);
        setSourceKind("suggestion");
        setMessage({
          tone: "warn",
          text: "Suggestion opened as an editable draft. Nothing is accepted until descriptor creation succeeds.",
        });
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setMessage({
            tone: "danger",
            text: cause instanceof Error ? cause.message : "Could not load the descriptor suggestion.",
          });
        }
      });
    return () => controller.abort();
  }, [canReadSuggestions, canWriteSuggestions, editing, initialSuggestion]);

  function selectorMode(path: string): SelectorMode {
    const selector = draft.selectors.find((item) => item.path === path);
    if (!selector) return "ignore";
    return isKeySelector(selector) ? "key" : "match";
  }

  function setGuidedMode(path: string, mode: SelectorMode) {
    const remaining = draft.selectors.filter((selector) => selector.path !== path);
    if (mode === "ignore") {
      setDraft((value) => ({ ...value, selectors: value.selectors.filter((selector) => selector.path !== path) }));
      return;
    }
    if (mode === "key") {
      setDraft((value) => ({ ...value, selectors: [...remaining, { path }] }));
      return;
    }
    const expected = scalarAtPath(sourcePayload, path);
    if (expected) setDraft((value) => ({ ...value, selectors: [...remaining, { path, expected }] }));
  }

  function updateSelector(index: number, selector: DescriptorSelector) {
    setDraft((value) => ({
      ...value,
      selectors: value.selectors.map((item, itemIndex) => itemIndex === index ? selector : item),
    }));
  }

  const sourceBlocked = !suggestionId && !sourcePayload
    ? "Choose an unclaimed event or provide fallback JSON."
    : pathsResult.error
      ? "Provide valid event JSON before continuing."
      : null;
  const identityBlocked = draftErrors.name
    ?? draftErrors.selectors
    ?? Object.entries(draftErrors).find(([field]) => field.startsWith("selectors."))?.[1]
    ?? null;
  const retentionBlocked = ttlError;
  const steps: WizardStep[] = [
    ...(!editing ? [{ id: "source", label: "Source", blocked: sourceBlocked } satisfies WizardStep] : []),
    { id: "identity", label: "Identity", blocked: identityBlocked },
    { id: "retention", label: "Retention", blocked: retentionBlocked },
    { id: "review", label: "Review", blocked: null },
  ];
  const stepIndex = steps.findIndex(({ id }) => id === current);
  const currentStep = steps[stepIndex] ?? steps[0]!;

  async function toggleEnabled() {
    if (!descriptor || !canWrite) return;
    if (
      descriptor.enabled
      && descriptor.definitions.length > 0
      && !window.confirm("Disable this descriptor? Enabled definitions must remain assigned to another active descriptor.")
    ) return;
    setPending(true);
    setMessage(null);
    try {
      const result = await api<MutationResponse>(`/api/control/descriptors/${descriptor.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !descriptor.enabled, revision: descriptor.revision }),
      });
      setDescriptor({ ...descriptor, enabled: !descriptor.enabled, revision: result.value.revision });
      setMessage({ tone: "ok", text: `Descriptor ${descriptor.enabled ? "disabled" : "enabled"}.` });
      router.refresh();
    } catch (cause) {
      setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "Could not update the descriptor." });
    } finally {
      setPending(false);
    }
  }

  async function save() {
    const errors = validateDescriptorDraft(draft);
    if (Object.keys(errors).length || ttlError) {
      setMessage({ tone: "danger", text: Object.values(errors)[0] ?? ttlError ?? "Review the descriptor." });
      return;
    }
    if (
      descriptor?.samplingEnabled
      && !samplingEnabled
      && !window.confirm("Disable sampling? Future events will not be retained. Existing samples remain available until their original expiry.")
    ) return;
    setPending(true);
    setMessage(null);
    let savedId = descriptor?.id ?? null;
    let savedRevision = descriptor?.revision ?? 0;
    let suggestionTransition: MutationResponse["suggestionTransition"];
    try {
      if (descriptor && canWrite) {
        const result = await api<MutationResponse>(`/api/control/descriptors/${descriptor.id}`, {
          method: "PATCH",
          body: JSON.stringify({ ...draft, revision: descriptor.revision }),
        });
        savedRevision = result.value.revision;
        setDescriptor({ ...descriptor, ...draft, revision: savedRevision });
      } else if (!descriptor) {
        const result = await api<MutationResponse>("/api/control/descriptors", {
          method: "POST",
          body: JSON.stringify({ ...draft, ...(suggestionId ? { suggestionId } : {}) }),
        });
        savedId = result.value.descriptorId;
        savedRevision = result.value.revision;
        suggestionTransition = result.suggestionTransition;
      }

      const samplingChanged = descriptor
        ? samplingEnabled !== descriptor.samplingEnabled || Number(ttlHours) !== descriptor.samplingTtlHours
        : samplingEnabled || Number(ttlHours) !== DEFAULT_DESCRIPTOR_TTL_HOURS;
      if (savedId && canWriteSampling && samplingChanged) {
        const sampling = await api<MutationResponse>(`/api/control/descriptors/${savedId}/sampling`, {
          method: "PATCH",
          body: JSON.stringify({
            enabled: samplingEnabled,
            ttlHours: Number(ttlHours),
            revision: savedRevision,
          }),
        });
        savedRevision = sampling.value.revision;
      }

      if (!descriptor && savedId) {
        setCreatedId(savedId);
        if (suggestionId && suggestionTransition !== "accepted") {
          setMessage({
            tone: "warn",
            text: "Descriptor created, but the suggestion status was unchanged. Open the descriptor to review it.",
          });
          return;
        }
        // An accepted suggestion has nothing left to review on this page —
        // open the created descriptor directly. A plain create instead
        // leaves the "Open created descriptor" link for the operator to
        // follow explicitly.
        if (suggestionId) {
          router.push(`/descriptors/${savedId}`);
          router.refresh();
        }
        return;
      }

      if (descriptor) {
        setDescriptor((value) => value ? {
          ...value,
          ...(canWrite ? draft : {}),
          samplingEnabled,
          samplingTtlHours: Number(ttlHours),
          revision: savedRevision,
        } : value);
        setMessage({
          tone: "ok",
          text: descriptor.samplingEnabled && !samplingEnabled
            ? "Sampling disabled; retained rows were not purged."
            : canWrite ? "Descriptor and retention settings saved." : "Retention settings saved.",
        });
        router.refresh();
      }
    } catch (cause) {
      const prefix = !descriptor && savedId ? "Descriptor created, but retention could not be saved. " : "";
      setMessage({
        tone: "danger",
        text: `${prefix}${cause instanceof Error ? cause.message : "Could not save the descriptor."}`,
      });
    } finally {
      setPending(false);
    }
  }

  const guidedColumns: Array<Column<PayloadPath>> = [
    {
      header: "Observed field",
      cell: (path) => <code>{path.path}</code>,
    },
    {
      header: "Sample value",
      cell: (path) => <code>{path.preview}</code>,
    },
    {
      header: "Identity",
      cell: (path) => (
        <Segmented
          label={`Selector mode for ${path.path}`}
          value={selectorMode(path.path)}
          options={[
            { value: "ignore", label: "Ignore" },
            { value: "key", label: "Key" },
            { value: "match", label: "Match", disabled: scalarAtPath(sourcePayload, path.path) === null },
          ]}
          onChange={(mode) => setGuidedMode(path.path, mode)}
          disabled={!canWrite}
        />
      ),
      actions: true,
    },
  ];

  const reviewColumns: Array<Column<{ selector: DescriptorSelector; index: number }>> = [
    { header: "Order", cell: ({ index }) => index + 1, numeric: true },
    { header: "Path", cell: ({ selector }) => <code>{selector.path}</code> },
    {
      header: "Mode",
      cell: ({ selector }) => isKeySelector(selector)
        ? <Badge tone="info">key · any scalar</Badge>
        : <Badge>match · exact</Badge>,
    },
    {
      header: "Expected",
      cell: ({ selector }) => selector.expected ? <code>{scalarText(selector.expected)}</code> : <span className="faint">any scalar</span>,
    },
  ];

  if ((!editing && !canWrite) || (editing && !canRead)) {
    return (
      <main className="view">
        <ViewHeader title={editing ? "Descriptor" : "New descriptor"} />
        <Toolbar><span className="faint">Capability required</span></Toolbar>
        <WizardStepBody>
          <EmptyState
            title="Descriptor authoring is unavailable"
            detail={`This session is missing ${editing ? "descriptors:read" : "descriptors:write"}.`}
            action={<Link className="btn" href="/descriptors">Back to descriptors</Link>}
          />
        </WizardStepBody>
      </main>
    );
  }

  return (
    <main className="view">
      <ViewHeader
        title={descriptor ? descriptor.name : "New descriptor"}
        caption={descriptor ? `revision ${descriptor.revision} · ${descriptor.enabled ? "active" : "disabled"}` : "claim an observed event identity"}
        actions={
          <>
            <Link className="btn" href="/descriptors">Back to descriptors</Link>
            {descriptor && canWrite ? (
              <button
                type="button"
                className="btn"
                disabled={pending}
                aria-label={`${descriptor.enabled ? "Disable" : "Enable"} descriptor ${descriptor.name}`}
                onClick={() => void toggleEnabled()}
              >
                {descriptor.enabled ? "Disable" : "Enable"}
              </button>
            ) : null}
          </>
        }
      />
      <Toolbar>
        <Badge tone={editing ? "info" : "ok"}>{editing ? "Edit" : "Create"}</Badge>
        <span className="faint">Source</span>
        <span>{editing ? "matched catalog" : "unclaimed catalog"}</span>
        {selectedEntry ? <code>{selectedEntry.keyHash}</code> : null}
        <span className="spacer" />
        <span className="faint">Selectors</span>
        <span className="num">{draft.selectors.length}</span>
      </Toolbar>
      <Wizard
        steps={steps}
        current={current}
        onStep={(id) => setCurrent(id as StepId)}
        status={message
          ? <span className={message.tone === "danger" ? "error" : ""}>{message.text}</span>
          : currentStep.blocked ?? (current === "review" && (canWrite || canWriteSampling)
            ? "Commit the descriptor and its retention policy."
            : undefined)}
        back={stepIndex > 0 ? (
          <button type="button" className="btn" onClick={() => setCurrent(steps[stepIndex - 1]!.id as StepId)}>
            Back
          </button>
        ) : undefined}
        next={stepIndex < steps.length - 1 ? (
          <button
            type="button"
            className="btn primary"
            disabled={Boolean(currentStep.blocked)}
            onClick={() => setCurrent(steps[stepIndex + 1]!.id as StepId)}
          >
            Continue
          </button>
        ) : undefined}
        commit={current !== "review" ? undefined : createdId ? (
          <Link className="btn primary" href={`/descriptors/${createdId}`}>Open created descriptor</Link>
        ) : canWrite || (descriptor && canWriteSampling) ? (
          <button type="button" className="btn primary" disabled={pending || Boolean(identityBlocked) || Boolean(ttlError)} onClick={() => void save()}>
            {pending ? "Saving…" : descriptor ? canWrite ? "Save descriptor" : "Save retention" : "Create descriptor"}
          </button>
        ) : undefined}
      >
        {current === "source" ? (
          <WizardStepBody
            full
            lede={editing
              ? "Choose a retained matched event to check selector values while editing."
              : "Start from a real unclaimed event shape, then decide what identifies it."}
          >
            {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
            {sourceLoading && !catalog ? <Spinner label="Loading event samples" /> : null}
            {catalog && catalog.entries.length > 0 ? (
              <KeyCombinationPicker
                facets={catalog.facets}
                entries={catalog.entries}
                selectedKeyHash={selectedEntry?.keyHash ?? null}
                onSelect={(entry) => void loadPayload(entry, sourceBase)}
                selection={sourceFilters}
                onSelection={setSourceFilters}
                caption="Choosing values narrows this list to the matching combinations."
                truncated={catalog.truncated}
              />
            ) : !sourceLoading ? (
              <EmptyState
                title={editing ? "No retained matched events" : "No unclaimed events retained"}
                detail="Use the fallback only when no retained sample is available."
              />
            ) : null}
            {payloadLoading ? <Spinner label="Loading retained event" /> : null}
            {oversized ? (
              <Notice tone="warn">The selected payload is too large to display ({oversized.encodedBytes.toLocaleString()} encoded bytes).</Notice>
            ) : sourcePayload ? (
              <PayloadView json={sourcePayload} label="Source event payload" />
            ) : null}
            {(!catalog?.entries.length || !canReadSamples) ? (
              <Disclosure label="Advanced: fallback event JSON">
                <Field
                  label="Fallback event JSON"
                  htmlFor="descriptor-fallback-json"
                  hint="Available only as a fallback when no retained sample can be selected."
                  error={pathsResult.error}
                >
                  <textarea
                    id="descriptor-fallback-json"
                    className="textarea mono"
                    rows={10}
                    value={sourceKind === "fallback" ? sourcePayload : ""}
                    onChange={(event) => {
                      setSourcePayload(event.target.value);
                      setSourceKind("fallback");
                      setSelectedEntry(null);
                    }}
                  />
                </Field>
              </Disclosure>
            ) : null}
          </WizardStepBody>
        ) : current === "identity" ? (
          <WizardStepBody
            full
            lede={editing
              ? "This saved identity contains only the fields the engine keys or matches."
              : "A key accepts any scalar and adds it to the catalog identity; a match requires one exact tagged scalar."}
          >
            <Field label="Descriptor name" htmlFor="descriptor-name" error={draftErrors.name}>
              <input
                id="descriptor-name"
                className="input"
                value={draft.name}
                autoComplete="off"
                disabled={!canWrite}
                onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))}
              />
            </Field>
            {editing ? (
              <DataTable
                columns={reviewColumns}
                rows={draft.selectors.map((selector, index) => ({ selector, index }))}
                rowKey={({ index }) => String(index)}
                empty="Add at least one selector."
                label="Saved descriptor selectors"
              />
            ) : (
              <DataTable
                columns={guidedColumns}
                rows={scalarPaths}
                rowKey={(path) => path.path}
                empty="Load a source payload to classify observed scalar fields."
                label="Observed scalar fields"
              />
            )}
            {draft.selectors.some((selector, index) => draft.selectors.findIndex((item) => item.path === selector.path) !== index) ? (
              <Notice tone="warn">This descriptor intentionally uses the same path in more than one selector. Preserve that ordering in Advanced.</Notice>
            ) : null}
            <Disclosure label={editing ? "Edit ordered selectors" : "Advanced: ordered selector editor"} open={editing || scalarPaths.length === 0}>
              <div className="form-rows">
                {draft.selectors.map((selector, index) => (
                  <div className="form-rows" key={index}>
                    <div className="form-cols">
                      <PathField
                        id={`descriptor-selector-path-${index}`}
                        label={`Selector path ${index + 1}`}
                        value={selector.path}
                        onChange={(path) => updateSelector(index, { ...selector, path })}
                        paths={pathsResult.paths}
                        payload={sourcePayload}
                        placeholder="event.name"
                        error={draftErrors[`selectors.${index}.path`]}
                      />
                      <Segmented
                        label={`Selector ${index + 1} semantics`}
                        value={isKeySelector(selector) ? "key" : "match"}
                        options={[
                          { value: "key", label: "Key · any scalar" },
                          { value: "match", label: "Match · exact scalar" },
                        ]}
                        onChange={(mode) => updateSelector(index, mode === "key"
                          ? { path: selector.path }
                          : { path: selector.path, expected: scalarAtPath(sourcePayload, selector.path) ?? { type: "string", value: "" } })}
                        disabled={!canWrite}
                      />
                    </div>
                    {selector.expected ? (
                      <ScalarEditor
                        index={index}
                        value={selector.expected}
                        onChange={(expected) => updateSelector(index, { ...selector, expected })}
                        error={draftErrors[`selectors.${index}.value`]}
                      />
                    ) : null}
                    <div className="view-actions">
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`Move selector ${index + 1} up`}
                        disabled={!canWrite || index === 0}
                        onClick={() => setDraft((value) => ({ ...value, selectors: moveItem(value.selectors, index, index - 1) }))}
                      >↑</button>
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`Move selector ${index + 1} down`}
                        disabled={!canWrite || index === draft.selectors.length - 1}
                        onClick={() => setDraft((value) => ({ ...value, selectors: moveItem(value.selectors, index, index + 1) }))}
                      >↓</button>
                      <button
                        type="button"
                        className="btn sm danger"
                        aria-label={`Remove selector ${index + 1}`}
                        disabled={!canWrite}
                        onClick={() => setDraft((value) => ({ ...value, selectors: value.selectors.filter((_, itemIndex) => itemIndex !== index) }))}
                      >Remove</button>
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn"
                  disabled={!canWrite}
                  onClick={() => setDraft((value) => ({ ...value, selectors: [...value.selectors, { path: "" }] }))}
                >
                  Add selector
                </button>
                {draftErrors.selectors ? <Notice tone="danger">{draftErrors.selectors}</Notice> : null}
              </div>
            </Disclosure>
          </WizardStepBody>
        ) : current === "retention" ? (
          <WizardStepBody lede="Retention is opt-in per descriptor and applies only to future matching events.">
            <label>
              <input
                type="checkbox"
                checked={samplingEnabled}
                disabled={!canWriteSampling}
                onChange={(event) => setSamplingEnabled(event.target.checked)}
              />{" "}
              Retain future matching events
            </label>
            <Field
              label="Retention (hours)"
              htmlFor="descriptor-retention-hours"
              hint={canWriteSampling ? "Applies to rows sampled after this save." : "Sampling settings are read-only for this session."}
              error={ttlError}
            >
              <input
                id="descriptor-retention-hours"
                className="input mono"
                inputMode="numeric"
                value={ttlHours}
                disabled={!canWriteSampling}
                onChange={(event) => setTtlHours(event.target.value)}
              />
            </Field>
            <Disclosure label="Raw payload privacy and retention">
              <p>Opt-in stores the full, unredacted event payload. It may contain credentials, personal data, or other sensitive fields.</p>
              <p>TTL changes apply only to rows sampled afterward. Disabling does not purge retained rows.</p>
            </Disclosure>
            {descriptor ? (
              <AiConsentControl
                scope={descriptor.id}
                scopeLabel={`descriptor “${descriptor.name}”`}
                samplingEnabled={descriptor.samplingEnabled}
                canManage={canWriteAi}
              />
            ) : null}
          </WizardStepBody>
        ) : (
          <WizardStepBody full lede="Review the identity and retention policy before it reaches the engine snapshot.">
            {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
            {suggestionId ? (
              <Notice tone="warn">This editable suggestion is accepted only if Create descriptor succeeds.</Notice>
            ) : null}
            <div className="form-cols">
              <div className="field"><span className="label">Name</span><strong>{draft.name}</strong></div>
              <div className="field"><span className="label">Retention</span><span>{samplingEnabled ? `${ttlHours} hours` : "Off"}</span></div>
              <div className="field"><span className="label">Source</span><span>{sourceKind === "catalog" ? "Retained real event" : sourceKind === "suggestion" ? "Editable suggestion" : sourceKind === "fallback" ? "Fallback JSON" : "No sample"}</span></div>
            </div>
            <DataTable
              columns={reviewColumns}
              rows={draft.selectors.map((selector, index) => ({ selector, index }))}
              rowKey={({ index }) => String(index)}
              empty="Add at least one selector."
              label="Ordered descriptor selectors"
            />
            {descriptor?.definitions.length ? (
              <Disclosure label={`Affected metrics (${descriptor.definitions.length})`}>
                <ul>
                  {descriptor.definitions.map((definition) => (
                    <li key={definition.id}>{definition.name}{definition.enabled ? "" : " (disabled)"}</li>
                  ))}
                </ul>
                <p>Descriptors cannot be deleted. Reassign or disable associated definitions first.</p>
              </Disclosure>
            ) : null}
            {sourcePayload ? <PayloadView json={sourcePayload} label="Review source payload" /> : null}
          </WizardStepBody>
        )}
      </Wizard>
    </main>
  );
}
