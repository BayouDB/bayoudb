"use client";

import Link from "next/link";
import { StorageSettings } from "./storage-settings";
import type { ConnectionView } from "@/lib/storage/types";
import { useState } from "react";

import type { ConnectedClient } from "@/lib/auth/connected-clients";
import { formatLocalTimestamp } from "@/lib/ui/time";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { api } from "./api";
import { useConfirmationDialog } from "./confirmation-dialog";
import { Pane, Surface, View, ViewHeader } from "./primitives";

export function SettingsView({ initialConnectedClients, storage }: { initialConnectedClients: ConnectedClient[]; storage?: { connection: ConnectionView | null } }) {
  const [clients, setClients] = useState(initialConnectedClients);
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const { confirm, dialog } = useConfirmationDialog();

  async function disconnect(client: ConnectedClient) {
    if (!await confirm({
      title: `Disconnect ${client.clientName ?? client.clientId}?`,
      description: "Refresh tokens and stored access-token records will be revoked. Existing access tokens can remain valid for up to five minutes.",
      confirmLabel: "Disconnect client",
      variant: "destructive",
    })) return;
    setDisconnecting(client.consentId);
    setMessage(null);
    try {
      await api<{ disconnected: true }>(
        `/api/control/oauth-clients/${encodeURIComponent(client.consentId)}/disconnect`,
        { method: "POST" },
      );
      setClients((current) => current.filter(({ consentId }) => consentId !== client.consentId));
      setMessage("Client disconnected. Existing access tokens can remain valid for up to five minutes.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not disconnect the client.");
    } finally {
      setDisconnecting(null);
    }
  }

  return (
    <View hasToolbar={false}>
      <ViewHeader title="Settings" caption="Storage and connected clients" />
      <Surface pad label="Settings">
        <div className="grid min-w-0 items-start gap-5 xl:grid-cols-2">
        {storage && <StorageSettings initialConnection={storage.connection} />}
        <Pane title="Connected MCP clients" aside={<span className="font-mono tabular-nums">{clients.length}</span>} pad>
          <div className="grid min-w-0 gap-3">
            <p className="text-xs text-muted-foreground">
              Review the clients you have authorized to use BayouDB. <Link href="/mcp" className="text-primary-text hover:underline">Connect a client →</Link>
            </p>
            {clients.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>No connected MCP clients</EmptyTitle>
                  <EmptyDescription>Clients appear here after OAuth consent is granted.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="grid min-w-0 gap-2">
                {clients.map((client) => (
                  <li key={client.consentId} className="grid min-w-0 gap-2 rounded-lg border p-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <strong className="block truncate text-xs">{client.clientName ?? client.clientId}</strong>
                        <code className="block truncate font-mono text-[11px] text-muted-foreground">{client.clientId}</code>
                      </div>
                      <Button type="button" size="sm" variant="outline" disabled={disconnecting === client.consentId} onClick={() => void disconnect(client)}>
                        {disconnecting === client.consentId ? "Disconnecting…" : "Disconnect"}
                      </Button>
                    </div>
                    <div className="flex min-w-0 flex-wrap gap-1">
                      {client.scopes.map((scope) => <Badge key={scope} variant="off">{scope}</Badge>)}
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      Updated {client.updatedAt || client.createdAt
                        ? formatLocalTimestamp({ kind: "iso", value: client.updatedAt ?? client.createdAt! })
                        : "unknown"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {message ? <Alert><AlertDescription>{message}</AlertDescription></Alert> : null}
          </div>
        </Pane>
        </div>
      </Surface>
      {dialog}
    </View>
  );
}
