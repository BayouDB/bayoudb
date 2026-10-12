/** Browser-safe metadata contract; payloads are fetched separately on selection. */
export type CatalogExplorerRequest = {
  scope: "all" | "descriptor" | "unmatched";
  descriptorId?: string;
  search: string;
  cursor?: string;
};
export type CatalogExplorerEntry = {
  kind: "descriptor" | "unmatched";
  scopeId: string;
  keyHash: string;
  sourceName: string;
  keys: { path: string; value: string }[];
  keyCount: number;
  lastSeenAt: string;
};
export type CatalogExplorerPage = {
  entries: CatalogExplorerEntry[];
  nextCursor: string | null;
};
export const CATALOG_EXPLORER_PAGE_SIZE = 50;
export const catalogEntryId = (entry: Pick<CatalogExplorerEntry, "kind" | "scopeId" | "keyHash">) => `${entry.kind}:${entry.scopeId}:${entry.keyHash}`;
