import "server-only";

import { createHash } from "node:crypto";

import { ApplicationError } from "../errors/application-error";
import {
  systemLookup,
  type Database,
  type DatabaseTransaction,
} from "../db/client";
import { and, eq, isNull } from "drizzle-orm";
import { queryApiKeys } from "../db/schema";
import type { QueryKeyPrincipal } from "../db/access-control";

const QUERY_KEY = /^byq_[A-Za-z0-9_-]{43}$/;

export async function authorizeQueryKey(
  authorization?: string,
  database?: Database,
): Promise<QueryKeyPrincipal> {
  if (!authorization?.startsWith("Bearer "))
    throw new ApplicationError("unauthenticated", "Authentication required");
  const key = authorization.slice(7);
  if (!QUERY_KEY.test(key))
    throw new ApplicationError("unauthenticated", "Authentication required");
  const digest = createHash("sha256").update(key).digest();
  const lookup = async (db: Database | DatabaseTransaction) =>
    db
      .select({ id: queryApiKeys.id, tenantId: queryApiKeys.tenantId })
      .from(queryApiKeys)
      .where(
        and(
          eq(queryApiKeys.sha256, digest.toString("hex")),
          isNull(queryApiKeys.revokedAt),
        ),
      )
      .limit(1);
  const [accepted] = await (database ? lookup(database) : systemLookup(lookup));
  if (!accepted)
    throw new ApplicationError("unauthenticated", "Authentication required");
  return {
    kind: "query_key",
    tenantId: accepted.tenantId,
    subject: `query-key:${digest.toString("hex").slice(0, 12)}`,
    permission: "queries:read",
    namespaceAccess: { kind: "all" },
  };
}
