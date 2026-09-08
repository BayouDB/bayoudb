"use client";

import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ChevronDown } from "lucide-react";
import { newMetricAssociation } from "@/lib/ui/metric-scope";
import { Alert, AlertDescription } from "@/components/ui/alert";
import type {
  DefinitionDescriptor,
  KeyBindingEntry,
  TaggedScalar,
} from "@/lib/db/metadata-types";
import { isKeySelector } from "@/lib/db/metadata-types";
import {
  keyValueFromTaggedScalar,
  taggedScalarFromKeyValue,
} from "@/lib/ui/authoring-model";
import type {
  SampleDiscoveryPage,
  SampleDiscoveryRequest,
} from "@/lib/catalog/discovery-contract";
import { api, type Descriptor } from "./api";

function KeySelection({
  descriptorId,
  path,
  binding,
  onChange,
  canReadSamples,
  open,
  setOpen,
}: {
  descriptorId: string;
  path: string;
  binding: KeyBindingEntry[];
  onChange: (binding: KeyBindingEntry[]) => void;
  canReadSamples: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const selected = binding.find((entry) => entry.path === path);
  const [search, setSearch] = useState("");
  const [allValues, setAllValues] = useState(false);
  const [cursor, setCursor] = useState<string>();
  const [history, setHistory] = useState<Array<string | undefined>>([]);
  const [customType, setCustomType] = useState<TaggedScalar["type"]>("string");
  const [custom, setCustom] = useState("");
  const [error, setError] = useState<string | null>(null);
  const siblings = binding.filter(
    (entry) => entry.path !== path && entry.values.length,
  );
  const filterKey = JSON.stringify(allValues ? [] : siblings);
  const [settled, setSettled] = useState({ search, filterKey });
  useEffect(() => {
    const timer = setTimeout(() => {
      setSettled({ search, filterKey });
      setCursor(undefined);
      setHistory([]);
    }, 200);
    return () => clearTimeout(timer);
  }, [search, filterKey]);
  const dirty = search !== settled.search || filterKey !== settled.filterKey;
  const request: SampleDiscoveryRequest = {
    mode: "groups",
    descriptorId,
    paths: [],
    search: settled.search,
    searchIn: "group",
    groupBy: path,
    cursor,
    limit: 20,
    keyFilters: (JSON.parse(settled.filterKey) as KeyBindingEntry[]).map(
      (entry) => ({
        path: entry.path,
        values: entry.values.map(keyValueFromTaggedScalar),
      }),
    ),
  };
  const query = useQuery({
    queryKey: ["control", "metric-key-values", request],
    queryFn: ({ signal }) =>
      api<SampleDiscoveryPage>("/api/control/sampling/discover", {
        method: "POST",
        signal,
        body: JSON.stringify(request),
      }),
    enabled: Boolean(open && selected && canReadSamples && !dirty),
    placeholderData: keepPreviousData,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const busy = query.isFetching || dirty || query.isPlaceholderData;
  const groups = (query.data?.groups ?? []).filter((group) =>
    taggedScalarFromKeyValue(group.value),
  );
  const selectedText = selected?.values.map(keyValueFromTaggedScalar) ?? [];
  const context = siblings
    .map(
      (entry) =>
        `${entry.path} = ${entry.values.slice(0, 2).map(keyValueFromTaggedScalar).join(" or ")}${entry.values.length > 2 ? ` +${entry.values.length - 2} more` : ""}`,
    )
    .join(" · ");
  function replace(values: TaggedScalar[] | null) {
    onChange([
      ...binding.filter((entry) => entry.path !== path),
      ...(values === null ? [] : [{ path, values }]),
    ]);
  }
  function add(value: TaggedScalar) {
    if (selectedText.includes(keyValueFromTaggedScalar(value))) return;
    replace([...(selected?.values ?? []), value]);
    setError(null);
  }
  function remove(value: TaggedScalar) {
    replace(
      (selected?.values ?? []).filter(
        (item) =>
          keyValueFromTaggedScalar(item) !== keyValueFromTaggedScalar(value),
      ),
    );
  }
  return (
    <Field className="gap-2 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel className="min-w-0 break-all font-mono">{path}</FieldLabel>
        <Button
          size="xs"
          variant="link"
          aria-label={`${selected ? "Use any value" : "Choose specific values"} for ${path}`}
          onClick={() => {
            replace(selected ? null : []);
            setOpen(!selected);
          }}
        >
          {selected ? "Use any value" : "Choose specific values"}
        </Button>
      </div>
      {!selected ? (
        <FieldDescription>Any value, including future values.</FieldDescription>
      ) : (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger
            render={
              <Button
                variant="outline"
                className="h-auto min-h-9 w-full justify-between gap-2 text-left"
              />
            }
            aria-label={`Choose values for ${path}`}
          >
            <span className="min-w-0 truncate font-mono text-xs">
              {selectedText.length
                ? `${selectedText.slice(0, 2).join(", ")}${selectedText.length > 2 ? ` +${selectedText.length - 2} more` : ""}`
                : `Choose ${path} values`}
            </span>
            <ChevronDown className="size-3 shrink-0" />
          </CollapsibleTrigger>
          <FieldDescription className="mt-1 break-words">
            {context
              ? `Values observed with ${context}`
              : "Choose specific values or explicitly include any value."}
          </FieldDescription>
          <CollapsibleContent className="mt-2 grid gap-3 rounded-md border bg-popover p-3">
            {selected.values.length ? (
              <div className="grid gap-1">
                <span className="text-muted-foreground text-xs">
                  Selected · {selected.values.length}
                </span>
                <div
                  className="flex max-h-28 flex-wrap gap-1 overflow-auto"
                  aria-label={`Selected ${path} values`}
                >
                  {selected.values.map((value) => (
                    <Button
                      key={keyValueFromTaggedScalar(value)}
                      variant="secondary"
                      size="xs"
                      aria-label={`Remove ${path} ${keyValueFromTaggedScalar(value)}`}
                      onClick={() => remove(value)}
                    >
                      <code className="max-w-52 truncate">
                        {keyValueFromTaggedScalar(value)}
                      </code>{" "}
                      ×
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}
            {canReadSamples ? (
              <>
                <Input
                  autoFocus
                  aria-label={`Search values for ${path}`}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={`Search all observed ${path} values`}
                />
                {context ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-muted-foreground text-xs">
                      {allValues
                        ? "Across this descriptor"
                        : "Matching your other selections"}
                    </span>
                    <Button
                      size="xs"
                      variant="link"
                      aria-pressed={allValues}
                      onClick={() => setAllValues((value) => !value)}
                    >
                      {allValues
                        ? "Show matching values"
                        : "Show all observed values"}
                    </Button>
                  </div>
                ) : null}
                {query.error ? (
                  <p role="alert" className="text-status-warn text-xs">
                    Could not search values. {query.error.message}{" "}
                    <Button
                      size="xs"
                      variant="link"
                      onClick={() => void query.refetch()}
                    >
                      Retry
                    </Button>
                  </p>
                ) : null}
                <div
                  aria-label={`Observed ${path} values`}
                  aria-busy={busy}
                  className="grid max-h-64 overflow-auto rounded-sm border"
                >
                  {groups.map((group) => (
                    <label
                      key={group.value}
                      aria-label={`${path} ${group.value}`}
                      className="flex min-h-10 cursor-pointer items-center gap-3 border-b px-2 py-2 last:border-b-0 hover:bg-secondary/60"
                    >
                      <Checkbox
                        aria-label={`${path} ${group.value}`}
                        checked={selectedText.includes(group.value)}
                        disabled={busy}
                        onCheckedChange={(checked) => {
                          const value = taggedScalarFromKeyValue(group.value)!;
                          if (checked) add(value);
                          else remove(value);
                        }}
                      />
                      <code className="min-w-0 flex-1 break-all text-xs">
                        {group.value}
                      </code>
                      <span
                        className="text-muted-foreground shrink-0 text-xs"
                        title="Retained sample entries"
                      >
                        {group.entries.toLocaleString()}
                      </span>
                    </label>
                  ))}
                  {busy ? (
                    <p
                      role="status"
                      className="text-muted-foreground p-3 text-xs"
                    >
                      Searching…
                    </p>
                  ) : !groups.length && !query.error ? (
                    <p className="text-muted-foreground p-3 text-xs">
                      No observed values match
                      {context && !allValues
                        ? " the other selections"
                        : " this search"}
                      . You can enter a known value below.
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy || !history.length}
                    onClick={() => {
                      setCursor(history.at(-1));
                      setHistory((value) => value.slice(0, -1));
                    }}
                  >
                    Previous values
                  </Button>
                  <span className="text-muted-foreground text-xs">
                    Page {history.length + 1} · retained entries
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy || !query.data?.nextCursor}
                    onClick={() => {
                      setHistory((value) => [...value, cursor]);
                      setCursor(query.data!.nextCursor!);
                    }}
                  >
                    More values
                  </Button>
                </div>
              </>
            ) : (
              <FieldDescription>
                Retained value discovery requires sample read permission. Enter
                known values below.
              </FieldDescription>
            )}
            <details open={!canReadSamples} className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">
                Enter a known or unseen value
              </summary>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Select
                  items={["string", "number", "boolean", "null"].map(
                    (value) => ({ value, label: value }),
                  )}
                  value={customType}
                  onValueChange={(value) => {
                    if (value) setCustomType(value as TaggedScalar["type"]);
                  }}
                >
                  <SelectTrigger
                    className="w-28"
                    size="sm"
                    aria-label={`Value type for ${path}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {["string", "number", "boolean", "null"].map((type) => (
                      <SelectItem key={type} value={type}>
                        {type}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {customType !== "null" ? (
                  <Input
                    className="min-w-28 flex-1"
                    aria-label={`Custom value for ${path}`}
                    value={custom}
                    onChange={(event) => setCustom(event.target.value)}
                    placeholder={
                      customType === "boolean"
                        ? "true or false"
                        : `Enter a ${customType} value`
                    }
                  />
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const text =
                      customType === "string"
                        ? JSON.stringify(custom)
                        : customType === "null"
                          ? "null"
                          : custom.trim();
                    const scalar = taggedScalarFromKeyValue(text);
                    if (!scalar || scalar.type !== customType) {
                      setError(
                        `Enter a valid ${customType}${customType === "number" ? " in canonical decimal form, such as 1.2" : ""}.`,
                      );
                      return;
                    }
                    add(scalar);
                    setCustom("");
                  }}
                >
                  Add value
                </Button>
              </div>
            </details>
            {error ? (
              <p role="alert" className="text-destructive text-xs">
                {error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground text-xs">
                {selected.values.length
                  ? "Selections stay when other keys change."
                  : "Choose a value or use Any value."}
              </span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setOpen(false)}
              >
                Done
              </Button>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </Field>
  );
}

export function MetricEventScope({
  descriptors,
  associations,
  onChange,
  canReadSamples,
}: {
  descriptors: Descriptor[];
  associations: DefinitionDescriptor[];
  onChange: (value: DefinitionDescriptor[]) => void;
  canReadSamples: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  function picker(index: number, id: string) {
    const available = descriptors.filter(
      (d) =>
        d.id === id ||
        (d.enabled && !associations.some((a) => a.descriptorId === d.id)),
    );
    return (
      <Select
        items={available.map((d) => ({ value: d.id, label: d.name }))}
        value={id || null}
        onValueChange={(value) => {
          if (!value || value === id) return;
          const next = [...associations];
          const descriptor = descriptors.find((item) => item.id === value)!;
          const association = newMetricAssociation(descriptor);
          if (index < next.length) next[index] = association;
          else next.push(association);
          onChange(next);
          setAdding(false);
        }}
      >
        <SelectTrigger
          aria-label={
            id ? `Replace descriptor ${index + 1}` : "Choose descriptor"
          }
        >
          <SelectValue placeholder="Choose a descriptor" />
        </SelectTrigger>
        <SelectContent>
          {available.map((d) => (
            <SelectItem key={d.id} value={d.id}>
              {d.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }
  return (
    <div className="grid gap-4" aria-label="Event scope">
      {associations.map((association, index) => {
        const descriptor = descriptors.find(
          (d) => d.id === association.descriptorId,
        );
        if (!descriptor)
          return (
            <Alert key={association.descriptorId} variant="warn">
              <AlertDescription>
                Descriptor unavailable.{" "}
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    onChange(associations.filter((_, i) => i !== index))
                  }
                >
                  Remove
                </Button>
              </AlertDescription>
            </Alert>
          );
        return (
          <section
            key={association.descriptorId}
            className="grid gap-3 rounded-md border p-3"
            aria-label={`Events from ${descriptor.name}`}
          >
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                {picker(index, descriptor.id)}
              </div>
              <Button
                variant="ghost"
                size="xs"
                aria-label={`Remove descriptor ${descriptor.name}`}
                onClick={() =>
                  onChange(associations.filter((_, i) => i !== index))
                }
              >
                Remove
              </Button>
            </div>
            {!descriptor.enabled ? (
              <p className="text-status-warn text-xs">
                This descriptor is disabled.
              </p>
            ) : null}
            {descriptor.selectors
              .filter((s) => !isKeySelector(s))
              .map((s) => (
                <p key={s.path} className="text-muted-foreground text-xs">
                  <code>
                    {s.path} = {keyValueFromTaggedScalar(s.expected!)}
                  </code>
                </p>
              ))}
            {descriptor.selectors.filter(isKeySelector).map((selector) => (
              <KeySelection
                key={selector.path}
                descriptorId={descriptor.id}
                path={selector.path}
                binding={association.keyBinding ?? []}
                onChange={(binding) =>
                  onChange(
                    associations.map((a, i) =>
                      i === index
                        ? {
                            descriptorId: a.descriptorId,
                            ...(binding.length ? { keyBinding: binding } : {}),
                          }
                        : a,
                    ),
                  )
                }
                canReadSamples={canReadSamples}
                open={openKey === `${descriptor.id}:${selector.path}`}
                setOpen={(open) =>
                  setOpenKey(open ? `${descriptor.id}:${selector.path}` : null)
                }
              />
            ))}
          </section>
        );
      })}
      {!associations.length || adding ? (
        picker(associations.length, "")
      ) : (
        <Button
          className="w-fit"
          size="sm"
          variant="outline"
          disabled={
            !descriptors.some(
              (d) =>
                d.enabled && !associations.some((a) => a.descriptorId === d.id),
            )
          }
          onClick={() => setAdding(true)}
        >
          Add another descriptor
        </Button>
      )}
      <p className="text-muted-foreground text-xs">
        An event can match any selected descriptor. Choosing test examples never
        changes this scope.
      </p>
    </div>
  );
}
