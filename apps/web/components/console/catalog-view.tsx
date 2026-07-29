"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  api,
  catalogBase,
  decodePayload,
  keyValueText,
  type CatalogEntry,
  type CatalogPage,
  type CatalogPayload,
  type Descriptor,
} from "./api";
import { KeyCombinationPicker } from "./key-combination-picker";
import { PayloadView } from "./payload-view";
import {
  Badge,
  EmptyState,
  Notice,
  Pane,
  Segmented,
  Spinner,
  Split,
  Surface,
  Toolbar,
  ViewHeader,
} from "./primitives";

type CatalogScope = "descriptor" | "unmatched";
type OversizedPayload = { oversized: { keyHash: string; encodedBytes: number } };

export function CatalogView({
  descriptors,
  canReadDescriptorCatalog,
  canReadUnmatchedCatalog,
}: {
  descriptors: Descriptor[];
  canReadDescriptorCatalog: boolean;
  canReadUnmatchedCatalog: boolean;
}) {
  const initialScope: CatalogScope = canReadDescriptorCatalog ? "descriptor" : "unmatched";
  const [scope, setScope] = useState<CatalogScope>(initialScope);
  const [descriptorId, setDescriptorId] = useState(descriptors[0]?.id ?? "");
  const [page, setPage] = useState<CatalogPage | null>(null);
  const [selected, setSelected] = useState<CatalogEntry | null>(null);
  const [payload, setPayload] = useState<CatalogPayload | null>(null);
  const [payloadJson, setPayloadJson] = useState("");
  const [oversized, setOversized] = useState<OversizedPayload["oversized"] | null>(null);
  const [filters, setFilters] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(false);
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const catalogRequest = useRef(0);
  const payloadRequest = useRef(0);

  const descriptor = descriptors.find(({ id }) => id === descriptorId) ?? null;
  const canReadScope = scope === "descriptor" ? canReadDescriptorCatalog : canReadUnmatchedCatalog;
  const base = useMemo(() => {
    if (scope === "descriptor") return descriptorId ? catalogBase({ kind: "descriptor", descriptorId }) : null;
    return catalogBase({ kind: "unmatched" });
  }, [descriptorId, scope]);

  const loadPayload = useCallback(async (entry: CatalogEntry, nextBase: string) => {
    const request = ++payloadRequest.current;
    setSelected(entry);
    setPayload(null);
    setPayloadJson("");
    setOversized(null);
    setPayloadLoading(true);
    setError(null);
    try {
      const result = await api<CatalogPayload | OversizedPayload>(`${nextBase}/${entry.keyHash}`);
      if (request !== payloadRequest.current) return;
      if ("oversized" in result) {
        setOversized(result.oversized);
        return;
      }
      setPayload(result);
      setPayloadJson(decodePayload(result));
    } catch (cause) {
      if (request === payloadRequest.current) {
        setError(cause instanceof Error ? cause.message : "Could not load the retained payload.");
      }
    } finally {
      if (request === payloadRequest.current) setPayloadLoading(false);
    }
  }, []);

  const loadCatalog = useCallback(() => {
    const request = ++catalogRequest.current;
    payloadRequest.current += 1;
    void Promise.resolve().then(() => {
      if (request !== catalogRequest.current) return;
      setPage(null);
      setSelected(null);
      setPayload(null);
      setPayloadJson("");
      setOversized(null);
      setFilters({});
      setError(null);
      if (!base || !canReadScope) return;
      setLoading(true);
      void api<CatalogPage>(`${base}?limit=200`)
        .then((result) => {
          if (request !== catalogRequest.current) return;
          setPage(result);
          const first = result.entries[0];
          if (first) void loadPayload(first, base);
        })
        .catch((cause) => {
          if (request === catalogRequest.current) {
            setError(cause instanceof Error ? cause.message : "Could not load the event catalog.");
          }
        })
        .finally(() => {
          if (request === catalogRequest.current) setLoading(false);
        });
    });
  }, [base, canReadScope, loadPayload]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const scopeCaption = scope === "descriptor"
    ? descriptor ? `${descriptor.name} · matched traffic` : "matched traffic"
    : "unclaimed traffic grouped by shape";

  return (
    <main className="view">
      <ViewHeader
        title="Event catalog"
        caption={scopeCaption}
        actions={
          <button
            type="button"
            className="btn"
            aria-label="Refresh event catalog"
            disabled={loading || !base || !canReadScope}
            onClick={() => void loadCatalog()}
          >
            Refresh
          </button>
        }
      />
      <Toolbar>
        <Segmented
          label="Catalog scope"
          value={scope}
          options={[
            { value: "descriptor", label: "Matched", disabled: !canReadDescriptorCatalog },
            { value: "unmatched", label: "Unclaimed", disabled: !canReadUnmatchedCatalog },
          ]}
          onChange={setScope}
        />
        {scope === "descriptor" ? (
          <>
            <label htmlFor="catalog-descriptor">Descriptor</label>
            <select
              id="catalog-descriptor"
              className="select"
              value={descriptorId}
              onChange={(event) => setDescriptorId(event.target.value)}
            >
              {descriptors.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </>
        ) : null}
        <span className="spacer" />
        <span className="faint">Combinations</span>
        <span className="num">{page?.entries.length ?? 0}</span>
        {page?.truncated ? <Badge tone="warn">first {page.limit}</Badge> : null}
      </Toolbar>
      {!canReadDescriptorCatalog && !canReadUnmatchedCatalog ? (
        <Surface center label="Event catalog access">
          <EmptyState
            title="Event catalog access is unavailable"
            detail="This session is missing descriptor_samples:read and unmatched_samples:read."
          />
        </Surface>
      ) : scope === "descriptor" && descriptors.length === 0 ? (
        <Surface center label="Event catalog">
          <EmptyState
            title="No descriptors yet"
            detail="Create a descriptor before browsing matched key combinations."
            action={<Link className="btn primary" href="/descriptors/new">New descriptor</Link>}
          />
        </Surface>
      ) : !canReadScope ? (
        <Surface center label="Event catalog access">
          <EmptyState
            title={`${scope === "descriptor" ? "Matched" : "Unclaimed"} catalog access is unavailable`}
            detail={`This session is missing ${scope === "descriptor" ? "descriptor_samples:read" : "unmatched_samples:read"}.`}
          />
        </Surface>
      ) : loading && !page ? (
        <Surface center label="Event catalog">
          <Spinner label="Loading event catalog" />
        </Surface>
      ) : error && !page ? (
        <Surface center label="Event catalog error">
          <EmptyState title="The event catalog could not be loaded" detail={error} />
        </Surface>
      ) : page && page.entries.length === 0 ? (
        <Surface center label="Event catalog">
          <EmptyState
            title={scope === "descriptor" ? "No retained key combinations" : "No unclaimed traffic retained"}
            detail={scope === "descriptor"
              ? "Enable retention for this descriptor and send a matching event."
              : "Enable unmatched retention in Settings and send an event that no descriptor claims."}
            action={scope === "descriptor"
              ? descriptor ? <Link className="btn" href={`/descriptors/${descriptor.id}`}>Review retention</Link> : null
              : <Link className="btn" href="/settings">Open settings</Link>}
          />
        </Surface>
      ) : (
        <Surface label="Event catalog">
          <Split weight="wide-left">
            <Pane title="Key combinations" aside={page?.truncated ? <Badge tone="warn">truncated</Badge> : null} pad>
              {error ? <Notice tone="danger">{error}</Notice> : null}
              <KeyCombinationPicker
                facets={page?.facets ?? []}
                entries={page?.entries ?? []}
                selectedKeyHash={selected?.keyHash ?? null}
                onSelect={(entry) => { if (base) void loadPayload(entry, base); }}
                selection={filters}
                onSelection={setFilters}
                caption="Choosing values narrows this page to the matching combinations."
                truncated={page?.truncated}
              />
            </Pane>
            <Pane
              title="Retained payload"
              aside={selected ? <code>{selected.keyHash}</code> : null}
              pad
            >
              {!selected ? (
                <EmptyState title="Select a key combination" detail="One recent real payload is retained for each combination." />
              ) : payloadLoading ? (
                <Spinner label="Loading retained payload" />
              ) : oversized ? (
                <EmptyState
                  title="Payload is too large to display"
                  detail={`${oversized.encodedBytes.toLocaleString()} encoded bytes exceed the response limit.`}
                />
              ) : payload ? (
                <div className="form-rows">
                  <div className="form-cols">
                    {Object.entries(payload.keyValues).map(([path, value]) => (
                      <div className="field" key={path}>
                        <span className="label"><code>{path || "(shape)"}</code></span>
                        <span className="readout"><span className="value">{keyValueText(value)}</span></span>
                      </div>
                    ))}
                  </div>
                  <div className="form-cols">
                    <div className="field"><span className="label">Sampled</span><time dateTime={payload.sampledAt}>{new Date(payload.sampledAt).toLocaleString()}</time></div>
                    <div className="field"><span className="label">Expires</span><time dateTime={payload.expiresAt}>{new Date(payload.expiresAt).toLocaleString()}</time></div>
                    <div className="field"><span className="label">Payload size</span><span className="num">{selected.payloadBytes.toLocaleString()} B</span></div>
                  </div>
                  <div className="view-actions">
                    {scope === "unmatched" ? (
                      <Link className="btn primary" href={`/descriptors/new?source=unmatched&key=${selected.keyHash}`}>
                        Claim this traffic
                      </Link>
                    ) : descriptor ? (
                      <Link className="btn primary" href={`/metrics/new?descriptor=${descriptor.id}&key=${selected.keyHash}`}>
                        Create metric from event
                      </Link>
                    ) : null}
                  </div>
                  <PayloadView json={payloadJson} label="Retained event payload" />
                </div>
              ) : (
                <EmptyState title="Payload unavailable" detail={error ?? "Select the combination again to retry."} />
              )}
            </Pane>
          </Split>
        </Surface>
      )}
    </main>
  );
}
