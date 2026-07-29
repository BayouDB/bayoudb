"use client";

import { useState } from "react";

import { AiConsentControl } from "@/components/console/ai-consent-control";
import { api, type UnmatchedSamplingConfig } from "@/components/console/api";
import { DataTable, type Column } from "@/components/console/data-table";
import { Badge, Disclosure, EmptyState, Field, Notice, Pane, Split, Surface, Toolbar, ViewHeader } from "@/components/console/primitives";
import { validateSampleTtlHours } from "@/lib/ui/sampling-model";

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
  const [enabled, setEnabled] = useState(scope.enabled);
  const [ttlHours, setTtlHours] = useState(String(scope.ttlHours));
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const ttlError = validateSampleTtlHours(ttlHours);
  const unchanged = enabled === scope.enabled && Number(ttlHours) === scope.ttlHours;

  async function save() {
    if (ttlError || !canWriteSampling) return;
    if (
      scope.enabled
      && !enabled
      && !window.confirm(
        scope.kind === "unmatched"
          ? "Disable unmatched sampling? Existing samples remain until their original expiry."
          : "Disable sampling? Future events will not be retained. Existing samples remain available until their original expiry.",
      )
    ) return;

    setPending(true);
    setMessage(null);
    try {
      if (scope.kind === "descriptor") {
        const result = await api<DescriptorSamplingResponse>(`/api/control/descriptors/${scope.key}/sampling`, {
          method: "PATCH",
          body: JSON.stringify({ enabled, ttlHours: Number(ttlHours), revision: scope.revision }),
        });
        onSaved({
          ...scope,
          enabled: result.value.sampling.enabled,
          ttlHours: result.value.sampling.ttlHours,
          revision: result.value.revision,
        });
        setMessage(enabled ? "Sampling settings saved." : "Sampling disabled; retained rows were not purged.");
      } else {
        const result = await api<UnmatchedSamplingResponse>("/api/control/sampling/unmatched", {
          method: "PATCH",
          body: JSON.stringify({ enabled, ttlHours: Number(ttlHours) }),
        });
        onSaved({
          ...scope,
          enabled: result.value.enabled,
          ttlHours: result.value.ttlHours,
        });
        setMessage(enabled ? "Unmatched sampling settings saved." : "Unmatched sampling disabled; retained rows were not purged.");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update sampling.");
    } finally {
      setPending(false);
    }
  }

  const scopeLabel = scope.kind === "unmatched" ? "unmatched events" : `descriptor “${scope.name}”`;

  return (
    <div className="form-rows">
      <div>
        <strong>Raw event sampling</strong>{" "}
        <Badge tone={scope.enabled ? "ok" : "off"}>{scope.enabled ? "On" : "Off"}</Badge>
      </div>

      <Field
        label="Collection"
        hint={canWriteSampling ? "Sampling is opt-in and off by default." : "Settings are read-only for this session; the sampling:write capability is absent."}
      >
        <label className="check">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!canWriteSampling || pending}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          {scope.kind === "unmatched" ? "Retain future unmatched events" : "Retain future matching events"}
        </label>
      </Field>

      <Field
        label="Retention (hours)"
        htmlFor={`retention-hours-${scope.key}`}
        error={ttlError}
        hint="Whole hours from 1 through 720."
      >
        <input
          id={`retention-hours-${scope.key}`}
          className="input mono"
          inputMode="numeric"
          value={ttlHours}
          disabled={!canWriteSampling || pending}
          aria-invalid={Boolean(ttlError)}
          onChange={(event) => setTtlHours(event.target.value)}
        />
      </Field>

      <button
        type="button"
        className="btn primary"
        disabled={!canWriteSampling || pending || Boolean(ttlError) || unchanged}
        onClick={() => void save()}
      >
        {pending ? "Saving…" : scope.kind === "unmatched" ? "Save unmatched sampling" : "Save sampling"}
      </button>

      {message ? <Notice>{message}</Notice> : null}

      <Disclosure label="Full payload retention" tone="warn">
        {scope.kind === "unmatched" ? (
          <p>Samples are unredacted and may contain credentials, personal data, or other sensitive fields. Access requires the explicit unmatched-sample capability.</p>
        ) : (
          <p>Opt-in stores the full, unredacted event payload. It may contain credentials, personal data, or other sensitive fields.</p>
        )}
      </Disclosure>

      <Disclosure label="Retention behavior">
        {scope.kind === "unmatched" ? (
          <p>TTL changes affect only future rows. Disabling stops new writes without purging retained samples.</p>
        ) : (
          <p>TTL changes apply only to rows sampled afterward. Disabling does not purge retained rows.</p>
        )}
      </Disclosure>

      {scope.kind === "unmatched" ? (
        <Disclosure label="Unmatched-event rate">
          <p>The true rate counts every accepted unmatched event and is emitted through OpenTelemetry. Retained samples are quota-capped and are never presented as a traffic rate; fleet-wide rate display awaits the observability query backend.</p>
        </Disclosure>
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
  const [selectedKey, setSelectedKey] = useState<string | null>(scopes[0]?.key ?? null);
  const selected = scopes.find(({ key }) => key === selectedKey) ?? scopes[0] ?? null;
  const retaining = scopes.filter(({ enabled }) => enabled).length;

  function updateScope(updated: RetentionScope) {
    setScopes((current) => current.map((scope) => scope.key === updated.key ? updated : scope));
  }

  const columns: Column<RetentionScope>[] = [
    {
      header: "Scope",
      cell: (scope) => (
        <span>
          {scope.name}{" "}
          {scope.kind === "descriptor" ? <code>{scope.key.slice(0, 8)}</code> : null}
        </span>
      ),
    },
    { header: "Kind", cell: (scope) => scope.kind === "descriptor" ? "Descriptor" : "Deployment" },
    { header: "Retention", numeric: true, cell: (scope) => `${scope.ttlHours}h` },
    { header: "Sampling", cell: (scope) => <Badge tone={scope.enabled ? "ok" : "off"}>{scope.enabled ? "On" : "Off"}</Badge> },
  ];

  return (
    <main className="view">
      <ViewHeader
        title="Retention & AI"
        caption="Raw payload retention and separate third-party processing consent"
      />
      <Toolbar>
        <span className="faint">Scopes</span>
        <span className="num">{scopes.length}</span>
        <span className="faint">Retaining</span>
        <span className="num">{retaining}</span>
        <span className="spacer" />
        <Badge tone={canWriteSampling ? "ok" : "off"}>sampling:write</Badge>
        <Badge tone={canManageAi ? "ok" : "off"}>ai_settings:write</Badge>
      </Toolbar>
      <Surface label="Retention and AI settings">
        {!selected ? (
          <EmptyState
            title="Retention settings unavailable"
            detail={canReadUnmatched
              ? "Create a descriptor to configure a retained sample scope."
              : <>This session is missing the <code>unmatched_samples:read</code> capability, and there are no descriptor scopes.</>}
          />
        ) : (
          <Split weight="wide-left">
            <Pane title="Retention scopes" aside={<span className="num">{scopes.length}</span>}>
              <DataTable
                columns={columns}
                rows={scopes}
                rowKey={(scope) => scope.key}
                selectedKey={selected.key}
                onSelect={(scope) => setSelectedKey(scope.key)}
                empty="No retention scopes."
                label="Retention scopes"
              />
            </Pane>
            <Pane title={selected.name} aside={<Badge tone={selected.enabled ? "ok" : "off"}>{selected.enabled ? "Sampling on" : "Sampling off"}</Badge>} pad>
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
    </main>
  );
}
