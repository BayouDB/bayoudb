"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { type ReactNode, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { AiConsentControl } from "@/components/console/ai-consent-control";
import { api, type UnmatchedSamplingConfig } from "@/components/console/api";
import { DataTable } from "@/components/console/data-table";
import { Pane, Split, Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { sampleTtlHoursSchema } from "@/lib/ui/sampling-model";

export type RetentionDescriptor = {
  id: string;
  name: string;
  samplingEnabled: boolean;
  samplingTtlHours: number;
  revision: number;
};

type RetentionScope = {
  key: string;
  kind: "descriptor" | "unmatched";
  name: string;
  enabled: boolean;
  ttlHours: number;
  revision: number | null;
};

type DescriptorSamplingResponse = {
  value: {
    descriptorId: string;
    revision: number;
    sampling: { enabled: boolean; ttlHours: number };
  };
};

type UnmatchedSamplingResponse = {
  value: UnmatchedSamplingConfig;
};

const retentionEditorSchema = z.object({
  enabled: z.boolean(),
  ttlHours: sampleTtlHoursSchema,
});

type RetentionEditorForm = z.infer<typeof retentionEditorSchema>;

function RetentionDisclosure({
  label,
  warn = false,
  children,
}: {
  label: string;
  warn?: boolean;
  children: ReactNode;
}) {
  return (
    <Collapsible className={warn ? "rounded-lg border border-amber-500/30 bg-amber-500/10" : "rounded-lg border bg-card"}>
      <CollapsibleTrigger
        className={warn
          ? "flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-amber-400 before:font-mono before:text-amber-400/70 before:content-['›'] data-[panel-open]:before:rotate-90"
          : "flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium before:font-mono before:text-muted-foreground before:content-['›'] data-[panel-open]:before:rotate-90"}
      >
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 px-3 pb-3 pl-7 text-xs leading-relaxed text-muted-foreground">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

function RetentionEditor({
  scope,
  canWriteSampling,
  canManageAi,
  onSaved,
}: {
  scope: RetentionScope;
  canWriteSampling: boolean;
  canManageAi: boolean;
  onSaved: (scope: RetentionScope) => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const form = useForm<RetentionEditorForm>({
    resolver: zodResolver(retentionEditorSchema),
    mode: "onChange",
    defaultValues: {
      enabled: scope.enabled,
      ttlHours: String(scope.ttlHours),
    },
  });
  const enabled = form.watch("enabled");
  const ttlHours = form.watch("ttlHours");
  const ttlError = form.formState.errors.ttlHours?.message;
  const unchanged = enabled === scope.enabled && Number(ttlHours) === scope.ttlHours;

  const saveMutation = useMutation({
    mutationFn: async (values: RetentionEditorForm): Promise<RetentionScope> => {
      if (scope.kind === "descriptor") {
        const result = await api<DescriptorSamplingResponse>(`/api/control/descriptors/${scope.key}/sampling`, {
          method: "PATCH",
          body: JSON.stringify({
            enabled: values.enabled,
            ttlHours: Number(values.ttlHours),
            revision: scope.revision,
          }),
        });
        return {
          ...scope,
          enabled: result.value.sampling.enabled,
          ttlHours: result.value.sampling.ttlHours,
          revision: result.value.revision,
        };
      }

      const result = await api<UnmatchedSamplingResponse>("/api/control/sampling/unmatched", {
        method: "PATCH",
        body: JSON.stringify({ enabled: values.enabled, ttlHours: Number(values.ttlHours) }),
      });
      return {
        ...scope,
        enabled: result.value.enabled,
        ttlHours: result.value.ttlHours,
      };
    },
    onSuccess: async (updated) => {
      if (scope.kind === "unmatched") {
        queryClient.setQueryData<UnmatchedSamplingConfig>(
          ["control", "sampling", "unmatched"],
          (current) => current
            ? { ...current, enabled: updated.enabled, ttlHours: updated.ttlHours }
            : current,
        );
      }
      onSaved(updated);
      setMessage(
        updated.enabled
          ? scope.kind === "unmatched"
            ? "Unmatched sampling settings saved."
            : "Sampling settings saved."
          : scope.kind === "unmatched"
            ? "Unmatched sampling disabled; retained rows were not purged."
            : "Sampling disabled; retained rows were not purged.",
      );
      await queryClient.invalidateQueries({
        queryKey: scope.kind === "descriptor"
          ? ["control", "descriptors"]
          : ["control", "sampling", "unmatched"],
      });
      router.refresh();
    },
    onError: (error) => {
      setMessage(error instanceof Error ? error.message : "Could not update sampling.");
    },
  });

  function save(values: RetentionEditorForm) {
    if (!canWriteSampling) return;
    if (
      scope.enabled
      && !values.enabled
      && !window.confirm(
        scope.kind === "unmatched"
          ? "Disable unmatched sampling? Existing samples remain until their original expiry."
          : "Disable sampling? Future events will not be retained. Existing samples remain available until their original expiry.",
      )
    ) return;

    setMessage(null);
    saveMutation.mutate(values);
  }

  const scopeLabel = scope.kind === "unmatched" ? "unmatched events" : `descriptor “${scope.name}”`;
  const collectionLabel = scope.kind === "unmatched" ? "Retain future unmatched events" : "Retain future matching events";
  const collectionId = `retention-enabled-${scope.key}`;

  return (
    <div className="grid gap-3">
      <div>
        <strong>Raw event sampling</strong>{" "}
        <Badge variant={scope.enabled ? "ok" : "off"}>{scope.enabled ? "On" : "Off"}</Badge>
      </div>

      <Field>
        <FieldTitle>Collection</FieldTitle>
        <label className="flex items-center gap-2 text-xs" htmlFor={collectionId}>
          <input
            id={collectionId}
            type="checkbox"
            className="size-4 rounded border-input accent-primary"
            checked={enabled}
            disabled={!canWriteSampling || saveMutation.isPending}
            onChange={(event) => form.setValue("enabled", event.target.checked, { shouldDirty: true, shouldValidate: true })}
          />
          {collectionLabel}
        </label>
        <FieldDescription>
          {canWriteSampling
            ? "Sampling is opt-in and off by default."
            : "Settings are read-only for this session; the sampling:write capability is absent."}
        </FieldDescription>
      </Field>

      <Field data-invalid={Boolean(ttlError)}>
        <FieldLabel htmlFor={`retention-hours-${scope.key}`}>Retention (hours)</FieldLabel>
        <Input
          id={`retention-hours-${scope.key}`}
          className="font-mono tabular-nums"
          inputMode="numeric"
          disabled={!canWriteSampling || saveMutation.isPending}
          aria-invalid={Boolean(ttlError)}
          {...form.register("ttlHours")}
        />
        <FieldDescription>Whole hours from 1 through 720.</FieldDescription>
        <FieldError errors={[form.formState.errors.ttlHours]} />
      </Field>

      <Button
        type="button"
        size="sm"
        disabled={!canWriteSampling || saveMutation.isPending || Boolean(ttlError) || unchanged}
        onClick={form.handleSubmit(save)}
      >
        {saveMutation.isPending ? "Saving…" : scope.kind === "unmatched" ? "Save unmatched sampling" : "Save sampling"}
      </Button>

      {message ? (
        <Alert>
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}

      <RetentionDisclosure label="Full payload retention" warn>
        {scope.kind === "unmatched" ? (
          <p>Samples are unredacted and may contain credentials, personal data, or other sensitive fields. Access requires the explicit unmatched-sample capability.</p>
        ) : (
          <p>Opt-in stores the full, unredacted event payload. It may contain credentials, personal data, or other sensitive fields.</p>
        )}
      </RetentionDisclosure>

      <RetentionDisclosure label="Retention behavior">
        {scope.kind === "unmatched" ? (
          <p>TTL changes affect only future rows. Disabling stops new writes without purging retained samples.</p>
        ) : (
          <p>TTL changes apply only to rows sampled afterward. Disabling does not purge retained rows.</p>
        )}
      </RetentionDisclosure>

      {scope.kind === "unmatched" ? (
        <RetentionDisclosure label="Unmatched-event rate">
          <p>The true rate counts every accepted unmatched event and is emitted through OpenTelemetry. Retained samples are quota-capped and are never presented as a traffic rate; fleet-wide rate display awaits the observability query backend.</p>
        </RetentionDisclosure>
      ) : null}

      <AiConsentControl
        scope={scope.kind === "unmatched" ? "unmatched" : scope.key}
        scopeLabel={scopeLabel}
        samplingEnabled={scope.enabled}
        canManage={canManageAi}
      />
    </div>
  );
}

export function SettingsView({
  initialDescriptors,
  initialUnmatched,
  canReadUnmatched,
  canWriteSampling,
  canManageAi,
}: {
  initialDescriptors: RetentionDescriptor[];
  initialUnmatched: UnmatchedSamplingConfig | null;
  canReadUnmatched: boolean;
  canWriteSampling: boolean;
  canManageAi: boolean;
}) {
  const unmatchedQuery = useQuery({
    queryKey: ["control", "sampling", "unmatched"],
    queryFn: () => api<UnmatchedSamplingConfig>("/api/control/sampling/unmatched"),
    initialData: initialUnmatched ?? undefined,
    enabled: canReadUnmatched,
  });
  const [scopes, setScopes] = useState<RetentionScope[]>(() => [
    ...(canReadUnmatched && initialUnmatched
      ? [{
          key: "unmatched",
          kind: "unmatched" as const,
          name: "Unmatched events",
          enabled: initialUnmatched.enabled,
          ttlHours: initialUnmatched.ttlHours,
          revision: null,
        }]
      : []),
    ...initialDescriptors.map((descriptor) => ({
      key: descriptor.id,
      kind: "descriptor" as const,
      name: descriptor.name,
      enabled: descriptor.samplingEnabled,
      ttlHours: descriptor.samplingTtlHours,
      revision: descriptor.revision,
    })),
  ]);
  const currentScopes = useMemo(
    () => scopes.map((scope) => scope.kind === "unmatched" && unmatchedQuery.data
      ? { ...scope, enabled: unmatchedQuery.data.enabled, ttlHours: unmatchedQuery.data.ttlHours }
      : scope),
    [scopes, unmatchedQuery.data],
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(currentScopes[0]?.key ?? null);
  const selected = currentScopes.find(({ key }) => key === selectedKey) ?? currentScopes[0] ?? null;
  const retaining = currentScopes.filter(({ enabled }) => enabled).length;

  function updateScope(updated: RetentionScope) {
    setScopes((current) => current.map((scope) => scope.key === updated.key ? updated : scope));
  }

  const columns = useMemo<ColumnDef<RetentionScope, unknown>[]>(() => [
    {
      id: "scope",
      header: "Scope",
      accessorFn: (scope) => scope.name,
      cell: ({ row }) => (
        <span>
          {row.original.name}{" "}
          {row.original.kind === "descriptor" ? <code className="font-mono">{row.original.key.slice(0, 8)}</code> : null}
        </span>
      ),
    },
    {
      id: "kind",
      header: "Kind",
      accessorFn: (scope) => scope.kind,
      cell: ({ row }) => row.original.kind === "descriptor" ? "Descriptor" : "Deployment",
    },
    {
      id: "retention",
      header: "Retention",
      accessorFn: (scope) => scope.ttlHours,
      meta: { numeric: true },
      cell: ({ row }) => `${row.original.ttlHours}h`,
    },
    {
      id: "sampling",
      header: "Sampling",
      accessorFn: (scope) => scope.enabled,
      cell: ({ row }) => (
        <Badge variant={row.original.enabled ? "ok" : "off"}>
          {row.original.enabled ? "On" : "Off"}
        </Badge>
      ),
    },
  ], []);

  return (
    <View>
      <ViewHeader
        title="Retention & AI"
        caption="Raw payload retention and separate third-party processing consent"
      />
      <Toolbar>
        <span className="text-muted-foreground">Scopes</span>
        <span className="font-mono tabular-nums">{currentScopes.length}</span>
        <span className="text-muted-foreground">Retaining</span>
        <span className="font-mono tabular-nums">{retaining}</span>
        <span className="ml-auto" />
        <Badge variant={canWriteSampling ? "ok" : "off"}>sampling:write</Badge>
        <Badge variant={canManageAi ? "ok" : "off"}>ai_settings:write</Badge>
      </Toolbar>
      <Surface label="Retention and AI settings">
        {!selected ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Retention settings unavailable</EmptyTitle>
              <EmptyDescription>
                {canReadUnmatched
                  ? "Create a descriptor to configure a retained sample scope."
                  : <>This session is missing the <code className="font-mono">unmatched_samples:read</code> capability, and there are no descriptor scopes.</>}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Split weight="wide-left">
            <Pane title="Retention scopes" aside={<span className="font-mono tabular-nums">{currentScopes.length}</span>}>
              <DataTable
                columns={columns}
                rows={currentScopes}
                getRowId={(scope) => scope.key}
                selectedId={selected.key}
                onSelect={(scope) => setSelectedKey(scope.key)}
                empty={
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>No retention scopes.</EmptyTitle>
                    </EmptyHeader>
                  </Empty>
                }
                label="Retention scopes"
              />
            </Pane>
            <Pane
              title={selected.name}
              aside={
                <Badge variant={selected.enabled ? "ok" : "off"}>
                  {selected.enabled ? "Sampling on" : "Sampling off"}
                </Badge>
              }
              pad
            >
              <RetentionEditor
                key={selected.key}
                scope={selected}
                canWriteSampling={canWriteSampling}
                canManageAi={canManageAi}
                onSaved={updateScope}
              />
            </Pane>
          </Split>
        )}
      </Surface>
    </View>
  );
}
