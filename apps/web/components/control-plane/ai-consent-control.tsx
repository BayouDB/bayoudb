"use client";

import { useEffect, useState } from "react";

import { AI_DISCLOSURE } from "@/lib/recommendations/types";
import { api } from "./types";

type AiSetting = {
  scope: string;
  enabled: boolean;
  consentedAt: string | null;
  disclosureVersion: string;
  disclosure: string;
};

export function AiConsentControl({ scope, scopeLabel, samplingEnabled, canRead, canWrite }: {
  scope: string;
  scopeLabel: string;
  samplingEnabled: boolean;
  canRead: boolean;
  canWrite: boolean;
}) {
  const [setting, setSetting] = useState<AiSetting | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    void api<AiSetting>(`/api/control/ai-settings/${scope}`, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setSetting(value); })
      .catch((error) => { if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "Could not load AI consent."); });
    return () => controller.abort();
  }, [canRead, scope]);

  async function update(enabled: boolean) {
    if (enabled && !samplingEnabled) {
      setMessage("Enable retained sampling for this scope before AI recommendations.");
      return;
    }
    if (enabled && !window.confirm(`${AI_DISCLOSURE}\n\nEnable AI recommendations for ${scopeLabel}?`)) return;
    if (!enabled && !window.confirm("Disable AI recommendations? Future payload sends stop, but prior third-party processing cannot be retracted.")) return;
    setPending(true); setMessage(null);
    try {
      await api(`/api/control/ai-settings/${scope}`, { method: "PATCH", body: JSON.stringify({ enabled }) });
      setSetting((current) => ({
        scope,
        enabled,
        consentedAt: enabled ? new Date().toISOString() : null,
        disclosureVersion: current?.disclosureVersion ?? "",
        disclosure: current?.disclosure ?? AI_DISCLOSURE,
      }));
      setMessage(enabled ? "AI recommendations enabled. Eligible retained samples may now be sent." : "AI recommendations disabled. No future samples will be sent for this scope.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not update AI consent.");
    } finally { setPending(false); }
  }

  if (!canRead) return null;
  return <div className="ai-consent-control">
    <div className="card-title"><div><strong>AI recommendations</strong><span className={`status ${setting?.enabled ? "active" : "inactive"}`}>{setting?.enabled ? "Opted in" : "Off"}</span></div></div>
    <p>{setting?.disclosure ?? AI_DISCLOSURE}</p>
    <p className="muted"><strong>Separate consent.</strong> Sampling alone never authorizes third-party processing. OpenRouter and its routed model provider receive selected raw payloads; zero-data-retention/data-collection-deny routing is required.</p>
    {!samplingEnabled ? <small className="field-error">Retained sampling is off. AI execution remains blocked even if consent was previously recorded.</small> : null}
    {canWrite ? <button type="button" className={setting?.enabled ? "secondary" : "primary"} disabled={pending || !setting || (!setting.enabled && !samplingEnabled)} onClick={() => void update(!setting?.enabled)}>{pending ? "Saving…" : setting?.enabled ? "Disable AI recommendations…" : "Review and opt in…"}</button> : <small>AI consent is read-only for this session.</small>}
    {message ? <p className="notice" role="status">{message}</p> : null}
  </div>;
}
