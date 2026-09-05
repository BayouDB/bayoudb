"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type ConfirmationOptions = {
  title: string;
  description: ReactNode;
  confirmLabel: string;
  variant?: "default" | "destructive";
};

type ConfirmationRequest = {
  options: ConfirmationOptions;
  resolve: (confirmed: boolean) => void;
};

/**
 * Programmatic confirmation through the console's accessible dialog primitive.
 *
 * Callers can keep their mutation flow linear with `await confirm(...)` while
 * the shared dialog owns focus trapping, Escape/cancel behavior, and returning
 * focus to the control that opened it. This deliberately replaces native
 * `window.confirm`, which blocks the browser event loop and cannot follow the
 * console's accessible interaction or visual contracts.
 */
export function useConfirmationDialog() {
  const requestRef = useRef<ConfirmationRequest | null>(null);
  const [request, setRequest] = useState<ConfirmationRequest | null>(null);

  const settle = useCallback((confirmed: boolean) => {
    const current = requestRef.current;
    if (!current) return;
    requestRef.current = null;
    setRequest(null);
    current.resolve(confirmed);
  }, []);

  const confirm = useCallback((options: ConfirmationOptions) => {
    return new Promise<boolean>((resolve) => {
      // A second request should never strand the first caller.
      requestRef.current?.resolve(false);
      const next = { options, resolve };
      requestRef.current = next;
      setRequest(next);
    });
  }, []);

  useEffect(() => () => {
    requestRef.current?.resolve(false);
    requestRef.current = null;
  }, []);

  const dialog = (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
    >
      {request ? (
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{request.options.title}</DialogTitle>
            <DialogDescription>{request.options.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
              Cancel
            </DialogClose>
            <Button
              type="button"
              variant={request.options.variant ?? "default"}
              size="sm"
              onClick={() => settle(true)}
            >
              {request.options.confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );

  return { confirm, dialog };
}
