"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { isKeySelector } from "@/lib/db/metadata-types";

import { api, type Descriptor } from "./api";
import { DataTable, type Column } from "./data-table";
import {
  Badge,
  EmptyState,
  Notice,
  Segmented,
  StatusDot,
  Surface,
  Toolbar,
  ViewHeader,
} from "./primitives";

type DescriptorStatus = "all" | "active" | "disabled";
type DescriptorMutationResponse = {
  value: { descriptorId: string; revision: number };
  snapshotVersion: string;
};

export function DescriptorListView({
  initialDescriptors,
  canRead,
  canWrite,
}: {
  initialDescriptors: Descriptor[];
  canRead: boolean;
  canWrite: boolean;
}) {
  const router = useRouter();
  const [descriptors, setDescriptors] = useState(initialDescriptors);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<DescriptorStatus>("all");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return descriptors.filter((descriptor) => {
      if (status === "active" && !descriptor.enabled) return false;
      if (status === "disabled" && descriptor.enabled) return false;
      if (!needle) return true;
      return descriptor.name.toLowerCase().includes(needle)
        || descriptor.id.toLowerCase().includes(needle)
        || descriptor.selectors.some(({ path }) => path.toLowerCase().includes(needle));
    });
  }, [descriptors, query, status]);

  async function toggle(descriptor: Descriptor) {
    if (
      descriptor.enabled
      && descriptor.definitions.length > 0
      && !window.confirm("Disable this descriptor? Enabled definitions must remain assigned to another active descriptor.")
    ) return;
    setPendingId(descriptor.id);
    setMessage(null);
    try {
      const result = await api<DescriptorMutationResponse>(`/api/control/descriptors/${descriptor.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !descriptor.enabled, revision: descriptor.revision }),
      });
      setDescriptors((current) => current.map((item) => item.id === descriptor.id
        ? { ...item, enabled: !descriptor.enabled, revision: result.value.revision }
        : item));
      setMessage({ tone: "ok", text: `Descriptor ${descriptor.enabled ? "disabled" : "enabled"}.` });
      router.refresh();
    } catch (cause) {
      setMessage({
        tone: "danger",
        text: cause instanceof Error ? cause.message : "Could not update the descriptor.",
      });
    } finally {
      setPendingId(null);
    }
  }

  const columns: Array<Column<Descriptor>> = [
    {
      header: "Descriptor",
      cell: (descriptor) => (
        <span>
          <StatusDot
            tone={descriptor.enabled ? "ok" : "off"}
            label={descriptor.enabled ? "Active descriptor" : "Disabled descriptor"}
          />{" "}
          <strong>{descriptor.name}</strong>
          <br />
          <code className="faint">{descriptor.id}</code>
        </span>
      ),
    },
    {
      header: "Selectors",
      cell: (descriptor) => {
        const keys = descriptor.selectors.filter(isKeySelector).length;
        const matches = descriptor.selectors.length - keys;
        return (
          <span>
            {keys ? <Badge tone="info">{keys} key{keys === 1 ? "" : "s"}</Badge> : null}{" "}
            {matches ? <Badge>{matches} match{matches === 1 ? "" : "es"}</Badge> : null}
          </span>
        );
      },
      numeric: true,
    },
    {
      header: "Metrics",
      cell: (descriptor) => descriptor.definitions.length,
      numeric: true,
    },
    {
      header: "Retention",
      cell: (descriptor) => descriptor.samplingEnabled
        ? <Badge tone="ok">{descriptor.samplingTtlHours}h</Badge>
        : <Badge tone="off">off</Badge>,
    },
    {
      header: "Actions",
      actions: true,
      cell: (descriptor) => (
        <>
          <Link
            className="btn sm"
            href={`/descriptors/${descriptor.id}`}
            aria-label={`Edit descriptor ${descriptor.name}`}
            onClick={(event) => event.stopPropagation()}
          >
            Edit
          </Link>
          {canWrite ? (
            <button
              type="button"
              className="btn sm"
              aria-label={`${descriptor.enabled ? "Disable" : "Enable"} descriptor ${descriptor.name}`}
              disabled={pendingId === descriptor.id}
              onClick={(event) => {
                event.stopPropagation();
                void toggle(descriptor);
              }}
            >
              {pendingId === descriptor.id ? "Saving…" : descriptor.enabled ? "Disable" : "Enable"}
            </button>
          ) : null}
        </>
      ),
    },
  ];

  return (
    <main className="view">
      <ViewHeader
        title="Descriptors"
        caption="Ordered key and exact-match selectors route events to metrics"
        actions={canWrite ? <Link className="btn primary" href="/descriptors/new">New descriptor</Link> : null}
      />
      <Toolbar>
        <label htmlFor="descriptor-filter">Filter</label>
        <input
          id="descriptor-filter"
          className="input"
          type="search"
          value={query}
          placeholder="name, id, or path"
          aria-label="Filter descriptors"
          onChange={(event) => setQuery(event.target.value)}
        />
        <Segmented
          label="Descriptor status"
          value={status}
          options={[
            { value: "all", label: "All" },
            { value: "active", label: "Active" },
            { value: "disabled", label: "Disabled" },
          ]}
          onChange={setStatus}
        />
        <span className="spacer" />
        <span className="faint">Showing</span>
        <span className="num">{visible.length} / {descriptors.length}</span>
      </Toolbar>
      {!canRead ? (
        <Surface center label="Descriptor access">
          <EmptyState
            title="Descriptor access is unavailable"
            detail="This session is missing descriptors:read."
          />
        </Surface>
      ) : (
        <Surface label="Descriptors">
          {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
          <DataTable
            columns={columns}
            rows={visible}
            rowKey={(descriptor) => descriptor.id}
            onSelect={(descriptor) => router.push(`/descriptors/${descriptor.id}`)}
            empty={query || status !== "all"
              ? "No descriptors match the current filters."
              : "No descriptors yet. Create the first routing identity."}
            label="Descriptors"
          />
        </Surface>
      )}
    </main>
  );
}
