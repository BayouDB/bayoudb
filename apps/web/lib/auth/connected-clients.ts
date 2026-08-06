import "server-only";

import { and, asc, eq, isNull } from "drizzle-orm";

import { notFound } from "../errors/application-error";
import { getDb, type Database } from "../db/client";
import {
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
} from "../db/schema";
import { DEPLOYMENT_ADMIN_USER_ID } from "./better-auth";

export type ConnectedClient = {
  consentId: string;
  clientId: string;
  clientName: string | null;
  clientUri: string | null;
  scopes: string[];
  createdAt: string | null;
  updatedAt: string | null;
};

export async function listConnectedClientsUsing(
  database: Database,
  userId = DEPLOYMENT_ADMIN_USER_ID,
): Promise<ConnectedClient[]> {
  const rows = await database
    .select({
      consentId: oauthConsent.id,
      clientId: oauthConsent.clientId,
      clientName: oauthClient.name,
      clientUri: oauthClient.uri,
      scopes: oauthConsent.scopes,
      createdAt: oauthConsent.createdAt,
      updatedAt: oauthConsent.updatedAt,
    })
    .from(oauthConsent)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(eq(oauthConsent.userId, userId))
    .orderBy(asc(oauthClient.name), asc(oauthConsent.clientId), asc(oauthConsent.id));

  return rows.map((row) => ({
    ...row,
    createdAt: row.createdAt?.toISOString() ?? null,
    updatedAt: row.updatedAt?.toISOString() ?? null,
  }));
}

export function listConnectedClients(): Promise<ConnectedClient[]> {
  return listConnectedClientsUsing(getDb());
}

export async function disconnectConnectedClientUsing(
  database: Database,
  consentId: string,
  userId = DEPLOYMENT_ADMIN_USER_ID,
  now = new Date(),
): Promise<void> {
  await database.transaction(async (tx) => {
    const [consent] = await tx
      .select({ clientId: oauthConsent.clientId })
      .from(oauthConsent)
      .where(and(eq(oauthConsent.id, consentId), eq(oauthConsent.userId, userId)))
      .for("update");
    if (!consent) throw notFound("Connected client");

    await tx
      .update(oauthAccessToken)
      .set({ revoked: now })
      .where(and(
        eq(oauthAccessToken.clientId, consent.clientId),
        eq(oauthAccessToken.userId, userId),
        isNull(oauthAccessToken.revoked),
      ));
    await tx
      .update(oauthRefreshToken)
      .set({ revoked: now })
      .where(and(
        eq(oauthRefreshToken.clientId, consent.clientId),
        eq(oauthRefreshToken.userId, userId),
        isNull(oauthRefreshToken.revoked),
      ));
    await tx
      .delete(oauthConsent)
      .where(and(eq(oauthConsent.id, consentId), eq(oauthConsent.userId, userId)));
  });
}

export function disconnectConnectedClient(consentId: string): Promise<void> {
  return disconnectConnectedClientUsing(getDb(), consentId);
}
