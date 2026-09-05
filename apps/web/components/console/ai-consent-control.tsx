"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { api } from "@/components/console/api";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { AI_DISCLOSURE } from "@/lib/recommendations/types";
import { useConfirmationDialog } from "./confirmation-dialog";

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
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const queryKey = ["control", "ai-settings", scope] as const;
  const [messageState, setMessageState] = useState<{ scope: string; value: string } | null>(null);

  const settingQuery = useQuery({
    queryKey,
    queryFn: () => api<AiSetting>(`/api/control/ai-settings/${scope}`),
    enabled: canManage,
  });
  const setting = settingQuery.data ?? null;
  const message = messageState?.scope === scope ? messageState.value : null;

  const updateMutation = useMutation({
    mutationFn: (enabled: boolean) => api(`/api/control/ai-settings/${scope}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
    onSuccess: async (_result, enabled) => {
      setMessageState({
        scope,
        value: enabled
          ? "AI recommendations enabled. Eligible retained samples may now be sent."
          : "AI recommendations disabled. No future samples will be sent for this scope.",
      });
      await queryClient.invalidateQueries({ queryKey });
    },
    onError: (error) => {
      setMessageState({
        scope,
        value: error instanceof Error ? error.message : "Could not update AI consent.",
      });
    },
  });

  async function update(enabled: boolean) {
    if (enabled && !samplingEnabled) {
      setMessageState({
        scope,
        value: "Enable retained sampling for this scope before AI recommendations.",
      });
      return;
    }
    if (enabled && !await confirm({
      title: `Enable AI recommendations for ${scopeLabel}?`,
      description: AI_DISCLOSURE,
      confirmLabel: "Enable AI recommendations",
    })) return;
    if (!enabled && !await confirm({
      title: "Disable AI recommendations?",
      description: "Future payload sends stop, but prior third-party processing cannot be retracted.",
      confirmLabel: "Disable AI recommendations",
      variant: "destructive",
    })) return;

    setMessageState(null);
    updateMutation.mutate(enabled);
  }

  if (!canManage) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>AI consent unavailable</EmptyTitle>
          <EmptyDescription>
            This session is missing the <code className="font-mono">ai_settings:write</code> capability.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const errorMessage = settingQuery.error instanceof Error ? settingQuery.error.message : null;

  return (
    <div className="grid gap-3">
      <div>
        <strong>AI recommendations</strong>{" "}
        {setting ? (
          <Badge variant={setting.enabled ? "ok" : "off"}>
            {setting.enabled ? "Opted in" : "Off"}
          </Badge>
        ) : (
          <Spinner aria-label="Loading AI consent" className="inline-block" />
        )}
      </div>

      <Collapsible className="rounded-lg border border-status-warn-border bg-status-warn-bg">
        <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-status-warn before:font-mono before:text-status-warn/70 before:content-['›'] data-[panel-open]:before:rotate-90">
          AI processing disclosure
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 px-3 pb-3 pl-7 text-xs leading-relaxed text-muted-foreground">
          <p>{setting?.disclosure ?? AI_DISCLOSURE}</p>
          <p>
            <strong>Separate consent.</strong> Sampling alone never authorizes third-party processing.
            OpenRouter and its routed model provider receive selected raw payloads;
            zero-data-retention/data-collection-deny routing is required.
          </p>
        </CollapsibleContent>
      </Collapsible>

      {!samplingEnabled ? (
        <Alert variant="warn">
          <AlertDescription>
            Retained sampling is off. AI execution remains blocked even if consent was previously recorded.
          </AlertDescription>
        </Alert>
      ) : null}

      <Button
        type="button"
        variant={setting?.enabled ? "destructive" : "default"}
        size="sm"
        disabled={updateMutation.isPending || !setting || (!setting.enabled && !samplingEnabled)}
        onClick={() => void update(!setting?.enabled)}
      >
        {updateMutation.isPending ? "Saving…" : setting?.enabled ? "Disable AI recommendations…" : "Review and opt in…"}
      </Button>

      {message || errorMessage ? (
        <Alert variant={settingQuery.error ? "danger" : setting?.enabled ? "ok" : "info"}>
          <AlertDescription>{message ?? errorMessage}</AlertDescription>
        </Alert>
      ) : null}
      {confirmationDialog}
    </div>
  );
}
