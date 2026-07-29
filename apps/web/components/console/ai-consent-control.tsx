"use client";

import { useEffect, useState } from "react";

import { api } from "@/components/console/api";
import { Badge, Disclosure, EmptyState, Notice, Spinner } from "@/components/console/primitives";
import { AI_DISCLOSURE } from "@/lib/recommendations/types";

type AiSetting = {
  scope: string;
  enabled: boolean;
  consentedAt: string | null;
  disclosureVersion: string;
  disclosure: string;
};

type AiConsentControlProps = {
  scope: string;
  scopeLabel: string;
  samplingEnabled: boolean;
  canManage: boolean;
};

export function AiConsentControl({
  scope,
  scopeLabel,
  samplingEnabled,
  canManage,
}: AiConsentControlProps) {
  const [context, setContext] = useState({ scope, canManage });
  if (context.scope !== scope || context.canManage !== canManage) {
    setContext({ scope, canManage });
  }

  const [settingState, setSettingState] = useState<{
    context: typeof context;
    value: AiSetting;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [messageState, setMessageState] = useState<{
    context: typeof context;
    value: string;
  } | null>(null);
  const setting = settingState?.context === context ? settingState.value : null;
  const message = messageState?.context === context ? messageState.value : null;

  useEffect(() => {
    if (!canManage) return;

    const controller = new AbortController();
    void api<AiSetting>(`/api/control/ai-settings/${scope}`, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          setSettingState({ context, value });
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setMessageState({
            context,
            value: error instanceof Error ? error.message : "Could not load AI consent.",
          });
        }
      });
    return () => controller.abort();
  }, [canManage, context, scope]);

  async function update(enabled: boolean) {
    if (enabled && !samplingEnabled) {
      setMessageState({
        context,
        value: "Enable retained sampling for this scope before AI recommendations.",
      });
      return;
    }
    if (enabled && !window.confirm(`${AI_DISCLOSURE}\n\nEnable AI recommendations for ${scopeLabel}?`)) return;
    if (!enabled && !window.confirm("Disable AI recommendations? Future payload sends stop, but prior third-party processing cannot be retracted.")) return;

    setPending(true);
    setMessageState(null);
    try {
      await api(`/api/control/ai-settings/${scope}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      setSettingState((current) => ({
        context,
        value: {
          scope,
          enabled,
          consentedAt: enabled ? new Date().toISOString() : null,
          disclosureVersion:
            current?.context === context ? current.value.disclosureVersion : "",
          disclosure:
            current?.context === context ? current.value.disclosure : AI_DISCLOSURE,
        },
      }));
      setMessageState({
        context,
        value: enabled
          ? "AI recommendations enabled. Eligible retained samples may now be sent."
          : "AI recommendations disabled. No future samples will be sent for this scope.",
      });
    } catch (error) {
      setMessageState({
        context,
        value: error instanceof Error ? error.message : "Could not update AI consent.",
      });
    } finally {
      setPending(false);
    }
  }

  if (!canManage) {
    return (
      <EmptyState
        title="AI consent unavailable"
        detail={<>This session is missing the <code>ai_settings:write</code> capability.</>}
      />
    );
  }

  return (
    <div className="form-rows">
      <div>
        <strong>AI recommendations</strong>{" "}
        {setting ? <Badge tone={setting.enabled ? "ok" : "off"}>{setting.enabled ? "Opted in" : "Off"}</Badge> : <Spinner label="Loading AI consent" />}
      </div>

      <Disclosure label="AI processing disclosure" tone="warn">
        <p>{setting?.disclosure ?? AI_DISCLOSURE}</p>
        <p>
          <strong>Separate consent.</strong> Sampling alone never authorizes third-party processing.
          OpenRouter and its routed model provider receive selected raw payloads;
          zero-data-retention/data-collection-deny routing is required.
        </p>
      </Disclosure>

      {!samplingEnabled ? (
        <Notice tone="warn">Retained sampling is off. AI execution remains blocked even if consent was previously recorded.</Notice>
      ) : null}

      <button
        type="button"
        className={setting?.enabled ? "btn danger" : "btn primary"}
        disabled={pending || !setting || (!setting.enabled && !samplingEnabled)}
        onClick={() => void update(!setting?.enabled)}
      >
        {pending ? "Saving…" : setting?.enabled ? "Disable AI recommendations…" : "Review and opt in…"}
      </button>

      {message ? <Notice tone={setting?.enabled ? "ok" : "info"}>{message}</Notice> : null}
    </div>
  );
}
