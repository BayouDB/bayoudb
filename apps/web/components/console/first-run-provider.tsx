"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";

import type { GrafanaExploreSource } from "@/lib/integrations/grafana";
import type { TestEventResult } from "@/lib/ui/first-run";

import { TestEventDrawer } from "./test-event-drawer";

export type TestEventSeed = {
  eventJson: string;
  apiKey: { value: string; origin: "created" | "pasted" } | null;
  descriptorId: string | null;
  descriptorName: string | null;
  keyHash: string | null;
  requiredSnapshotVersion: string | null;
  metric: { namespaceId: string; definitionId: string; metricId: string; name: string } | null;
};

type FirstRunValue = {
  seed: TestEventSeed | null;
  receipt: TestEventResult | null;
  lastSuccessfulQuery: GrafanaExploreSource | null;
  isOpen: boolean;
  setSeed(seed: TestEventSeed): void;
  mergeRequiredSnapshotVersion(version: string): void;
  setReceipt(receipt: TestEventResult | null): void;
  setLastSuccessfulQuery(source: GrafanaExploreSource | null): void;
  clearSeed(): void;
  openSender(patch?: Partial<TestEventSeed>): void;
  closeSender(): void;
};

const FirstRunContext = createContext<FirstRunValue | null>(null);
const EMPTY_SEED: TestEventSeed = {
  eventJson: "{\n  \"eventName\": \"checkout.completed\",\n  \"amount\": 42.5,\n  \"region\": \"us\",\n  \"timestamp\": \"2026-08-04T12:00:00Z\"\n}",
  apiKey: null,
  descriptorId: null,
  descriptorName: null,
  keyHash: null,
  requiredSnapshotVersion: null,
  metric: null,
};

export function FirstRunProvider({ children }: { children: React.ReactNode }) {
  const [seed, setSeed] = useState<TestEventSeed | null>(null);
  const [receipt, setReceipt] = useState<TestEventResult | null>(null);
  const [lastSuccessfulQuery, setLastSuccessfulQuery] = useState<GrafanaExploreSource | null>(null);
  const [isOpen, setOpen] = useState(false);
  const mergeRequiredSnapshotVersion = useCallback((version: string) => {
    if (!/^(?:0|[1-9]\d*)$/.test(version)) throw new Error("snapshot version must be canonical decimal");
    setSeed((current) => ({
      ...(current ?? EMPTY_SEED),
      requiredSnapshotVersion: current?.requiredSnapshotVersion === null || current?.requiredSnapshotVersion === undefined
        ? version
        : BigInt(version) > BigInt(current.requiredSnapshotVersion) ? version : current.requiredSnapshotVersion,
    }));
  }, []);
  const openSender = useCallback((patch: Partial<TestEventSeed> = {}) => {
    setSeed((current) => ({ ...(current ?? EMPTY_SEED), ...patch }));
    setOpen(true);
  }, []);
  const value = useMemo<FirstRunValue>(() => ({
    seed,
    receipt,
    lastSuccessfulQuery,
    isOpen,
    setSeed,
    mergeRequiredSnapshotVersion,
    setReceipt,
    setLastSuccessfulQuery,
    clearSeed: () => { setSeed(null); setReceipt(null); },
    openSender,
    closeSender: () => setOpen(false),
  }), [isOpen, lastSuccessfulQuery, mergeRequiredSnapshotVersion, openSender, receipt, seed]);
  return <FirstRunContext.Provider value={value}>{children}<TestEventDrawer key={isOpen ? seed?.eventJson ?? "open" : "closed"} /></FirstRunContext.Provider>;
}

export function useFirstRun(): FirstRunValue {
  const value = useContext(FirstRunContext);
  if (!value) throw new Error("useFirstRun must be used inside FirstRunProvider");
  return value;
}
