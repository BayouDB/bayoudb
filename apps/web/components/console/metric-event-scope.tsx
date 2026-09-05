"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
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
}: {
  descriptorId: string;
  path: string;
  binding: KeyBindingEntry[];
  onChange: (binding: KeyBindingEntry[]) => void;
  canReadSamples: boolean;
}) {
  const selected = binding.find((entry) => entry.path === path);
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [debouncedFilterKey, setDebouncedFilterKey] = useState(
    JSON.stringify(binding.filter((entry) => entry.path !== path)),
  );
  const [cursor, setCursor] = useState<string>();
  const [history, setHistory] = useState<Array<string | undefined>>([]);
  const [customType, setCustomType] = useState<TaggedScalar["type"]>("string");
  const [custom, setCustom] = useState("");
  const [error, setError] = useState<string | null>(null);
  const filterKey = JSON.stringify(
    binding.filter((entry) => entry.path !== path),
  );
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(search);
      setDebouncedFilterKey(filterKey);
      setCursor(undefined);
      setHistory([]);
    }, 250);
    return () => clearTimeout(timer);
  }, [search, filterKey]);
  const request: SampleDiscoveryRequest = {
    mode: "groups",
    descriptorId,
    paths: [],
    search: debounced,
    searchIn: "group",
    groupBy: path,
    cursor,
    limit: 20,
    keyFilters: binding
      .filter((entry) => entry.path !== path && entry.values.length)
      .map((entry) => ({
        path: entry.path,
        values: entry.values.map(keyValueFromTaggedScalar),
      })),
  };
  const query = useQuery({
    queryKey: ["control", "metric-key-values", request],
    queryFn: ({ signal }) =>
      api<SampleDiscoveryPage>("/api/control/sampling/discover", {
        method: "POST",
        signal,
        body: JSON.stringify(request),
      }),
    enabled: Boolean(
      selected &&
      canReadSamples &&
      search === debounced &&
      filterKey === debouncedFilterKey,
    ),
    gcTime: 0,
    retry: false,
  });
  const busy =
    query.isFetching ||
    search !== debounced ||
    filterKey !== debouncedFilterKey;
  function replace(values: TaggedScalar[] | null) {
    onChange([
      ...binding.filter((entry) => entry.path !== path),
      ...(values === null ? [] : [{ path, values }]),
    ]);
  }
  function add(value: TaggedScalar) {
    if (
      selected?.values.some(
        (v) => keyValueFromTaggedScalar(v) === keyValueFromTaggedScalar(value),
      )
    )
      return;
    replace([...(selected?.values ?? []), value]);
    setError(null);
  }
  return (
    <Field className="gap-2 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel className="font-mono">{path}</FieldLabel>
        <ToggleGroup
          aria-label={`Values for ${path}`}
          value={[selected ? "specific" : "any"]}
          onValueChange={([value]) => {
            if (value && value !== (selected ? "specific" : "any"))
              replace(value === "any" ? null : []);
          }}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="any">Any value</ToggleGroupItem>
          <ToggleGroupItem value="specific">Specific values</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {!selected ? (
        <FieldDescription>Includes new values as they arrive.</FieldDescription>
      ) : (
        <>
          <div className="flex flex-wrap gap-1">
            {selected.values.map((value) => (
              <Button
                key={keyValueFromTaggedScalar(value)}
                variant="secondary"
                size="xs"
                aria-label={`Remove ${path} ${keyValueFromTaggedScalar(value)}`}
                onClick={() =>
                  replace(
                    selected.values.filter(
                      (v) =>
                        keyValueFromTaggedScalar(v) !==
                        keyValueFromTaggedScalar(value),
                    ),
                  )
                }
              >
                <code className="max-w-64 truncate">
                  {keyValueFromTaggedScalar(value)}
                </code>{" "}
                ×
              </Button>
            ))}
          </div>
          {canReadSamples ? (
            <>
              <Input
                aria-label={`Search values for ${path}`}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={`Search ${path} values`}
              />
              {query.error ? (
                <p role="alert" className="text-status-warn text-xs">
                  Could not search values. {query.error.message}
                </p>
              ) : null}
              <div
                aria-label={`Observed ${path} values`}
                aria-busy={busy}
                className="flex flex-wrap gap-1"
              >
                {query.data?.groups
                  .filter((group) => taggedScalarFromKeyValue(group.value))
                  .map((group) => (
                    <Button
                      key={group.value}
                      variant="outline"
                      size="xs"
                      disabled={
                        busy ||
                        selected.values.some(
                          (v) => keyValueFromTaggedScalar(v) === group.value,
                        )
                      }
                      onClick={() =>
                        add(taggedScalarFromKeyValue(group.value)!)
                      }
                    >
                      <code className="max-w-48 truncate">{group.value}</code>
                      <span className="text-muted-foreground">
                        {group.entries}
                      </span>
                    </Button>
                  ))}
                {busy ? (
                  <span role="status" className="text-muted-foreground text-xs">
                    Searching…
                  </span>
                ) : !query.data?.groups.length && !query.error ? (
                  <span className="text-muted-foreground text-xs">
                    No observed values. You can enter a value below.
                  </span>
                ) : null}
              </div>
              <div className="flex items-center justify-between gap-2">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy || !history.length}
                  onClick={() => {
                    setCursor(history.at(-1));
                    setHistory((v) => v.slice(0, -1));
                  }}
                >
                  Previous values
                </Button>
                <span className="text-muted-foreground text-xs">
                  Retained sample counts
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy || !query.data?.nextCursor}
                  onClick={() => {
                    setHistory((v) => [...v, cursor]);
                    setCursor(query.data!.nextCursor!);
                  }}
                >
                  More values
                </Button>
              </div>
            </>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Select
              items={["string", "number", "boolean", "null"].map((value) => ({
                value,
                label: value,
              }))}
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
                className="min-w-32 flex-1"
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
          {error ? (
            <p role="alert" className="text-destructive text-xs">
              {error}
            </p>
          ) : null}
          {!selected.values.length ? (
            <p className="text-status-warn text-xs">
              Choose at least one value or select Any value.
            </p>
          ) : null}
        </>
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
          if (index < next.length) next[index] = { descriptorId: value };
          else next.push({ descriptorId: value });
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
