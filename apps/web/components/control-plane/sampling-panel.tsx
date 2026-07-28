"use client";

import { useCallback, useEffect, useState } from "react";

import { validateSampleTtlHours } from "@/lib/ui/sampling-model";
import { AiConsentControl } from "./ai-consent-control";
import { api, samplePayload, type EventSample, type SamplePage, type UnmatchedSamplingConfig } from "./types";

function SampleList({ samples }: { samples: EventSample[] }) {
  if (!samples.length) return <p className="empty">No retained unmatched samples.</p>;
  return <div className="sample-list">{samples.map((sample) => <article key={sample.sampleId} className="sample-row">
    <div><strong>{new Date(sample.sampledAt).toLocaleString()}</strong><small>Expires {new Date(sample.expiresAt).toLocaleString()}</small></div>
    <details open><summary>Full payload</summary><pre>{samplePayload(sample)}</pre></details>
  </article>)}</div>;
}

export function SamplingPanel({ canRead, canWrite, canReadSuggestions, canWriteAi }: { canRead: boolean; canWrite: boolean; canReadSuggestions: boolean; canWriteAi: boolean }) {
  const [config, setConfig] = useState<UnmatchedSamplingConfig | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [ttlHours, setTtlHours] = useState("24");
  const [samples, setSamples] = useState<EventSample[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const ttlError = validateSampleTtlHours(ttlHours);

  const load = useCallback(async () => {
    if (!canRead) return;
    const [nextConfig, page] = await Promise.all([
      api<UnmatchedSamplingConfig>("/api/control/sampling/unmatched"),
      api<SamplePage>("/api/control/sampling/unmatched/samples"),
    ]);
    setConfig(nextConfig); setEnabled(nextConfig.enabled); setTtlHours(String(nextConfig.ttlHours));
    setSamples(page.samples); setNextCursor(page.nextCursor);
    if (page.oversizedSample) setMessage(`Sample ${page.oversizedSample.sampleId} is too large to display (${page.oversizedSample.encodedBytes} encoded bytes). Pagination cannot pass it; reduce the retained sample size at the producer.`);
  }, [canRead]);

  useEffect(() => {
    if (!canRead) return;
    void Promise.all([
      api<UnmatchedSamplingConfig>("/api/control/sampling/unmatched"),
      api<SamplePage>("/api/control/sampling/unmatched/samples"),
    ]).then(([nextConfig, page]) => {
      setConfig(nextConfig); setEnabled(nextConfig.enabled); setTtlHours(String(nextConfig.ttlHours));
      setSamples(page.samples); setNextCursor(page.nextCursor);
      if (page.oversizedSample) setMessage(`Sample ${page.oversizedSample.sampleId} is too large to display (${page.oversizedSample.encodedBytes} encoded bytes). Pagination cannot pass it; reduce the retained sample size at the producer.`);
    }).catch((error) => setMessage(error instanceof Error ? error.message : "Could not load unmatched sampling."));
  }, [canRead]);

  async function save() {
    if (ttlError) return;
    if (config?.enabled && !enabled && !window.confirm("Disable unmatched sampling? Existing samples remain until their original expiry.")) return;
    setPending(true); setMessage(null);
    try {
      await api("/api/control/sampling/unmatched", { method: "PATCH", body: JSON.stringify({ enabled, ttlHours: Number(ttlHours) }) });
      setMessage(enabled ? "Unmatched sampling settings saved." : "Unmatched sampling disabled; retained rows were not purged.");
      await load();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not update unmatched sampling."); }
    finally { setPending(false); }
  }

  async function loadMore() {
    if (!nextCursor) return;
    setPending(true);
    try {
      const page = await api<SamplePage>(`/api/control/sampling/unmatched/samples?cursor=${encodeURIComponent(nextCursor)}`);
      setSamples((current) => [...current, ...page.samples]); setNextCursor(page.nextCursor);
      if (page.oversizedSample) setMessage(`Sample ${page.oversizedSample.sampleId} is too large to display (${page.oversizedSample.encodedBytes} encoded bytes). Pagination cannot pass it; reduce the retained sample size at the producer.`);
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load more samples."); }
    finally { setPending(false); }
  }

  return <section className="workspace" aria-labelledby="sampling-heading">
    <div className="section-heading"><div><p className="eyebrow">Coverage</p><h2 id="sampling-heading">Unmatched events</h2></div>{config ? <span className={`status ${config.enabled ? "active" : "inactive"}`}>{config.enabled ? "Sampling on" : "Sampling off"}</span> : null}</div>
    <p className="lede">Inspect a capped trickle of accepted events that matched no descriptor, then author routing rules for them.</p>
    <div className="privacy-disclosure" role="note"><strong>Full payload retention</strong><p>Samples are unredacted and may contain credentials, personal data, or other sensitive fields. Access requires the explicit unmatched-sample capability.</p></div>
    <div className="rate-disclosure"><strong>Unmatched-event rate</strong><p>The true rate counts every accepted unmatched event and is emitted through OpenTelemetry. Retained samples are quota-capped and are never presented as a traffic rate; fleet-wide rate display awaits the observability query backend.</p></div>
    {message ? <p className="notice" role="status">{message}</p> : null}
    {!canRead ? <p className="blocked-notice">This session cannot read unmatched samples.</p> : <div className="sampling-layout">
      <div className="sampling-settings card">
        <h3>Deployment-wide sampling</h3>
        <label className="inline-check"><input type="checkbox" checked={enabled} disabled={!canWrite} onChange={(event) => setEnabled(event.target.checked)} />Retain future unmatched events</label>
        <label htmlFor="unmatched-sample-ttl">Retention (hours)</label>
        <input id="unmatched-sample-ttl" inputMode="numeric" disabled={!canWrite} value={ttlHours} onChange={(event) => setTtlHours(event.target.value)} aria-invalid={Boolean(ttlError)} />
        {ttlError ? <small className="field-error">{ttlError}</small> : null}
        <small>TTL changes affect only future rows. Disabling stops new writes without purging retained samples.</small>
        {canWrite ? <button type="button" className="primary" disabled={pending || Boolean(ttlError) || (config !== null && enabled === config.enabled && Number(ttlHours) === config.ttlHours)} onClick={() => void save()}>{pending ? "Saving…" : "Save unmatched sampling"}</button> : <small>Settings are read-only for this session.</small>}
        <AiConsentControl scope="unmatched" scopeLabel="unmatched events" samplingEnabled={config?.enabled ?? false} canRead={canReadSuggestions} canWrite={canWriteAi} />
      </div>
      <div className="card"><div className="card-title"><h3>Recent unmatched samples</h3><span className="muted">Retained rows, not event rate</span></div><SampleList samples={samples} />{nextCursor ? <button type="button" className="secondary" disabled={pending} onClick={() => void loadMore()}>Load more samples</button> : null}</div>
    </div>}
  </section>;
}
