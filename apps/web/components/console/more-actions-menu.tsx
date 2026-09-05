"use client";

import { Menu } from "@base-ui/react/menu";
import { ChevronDown } from "lucide-react";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Action = {
  label: string;
  onSelect: (trigger?: HTMLElement) => void | Promise<void>;
  disabled?: boolean;
  destructive?: boolean;
};

/** Keeps infrequent and destructive row actions available without dominating the view. */
export function MoreActionsMenu({
  actions,
  disabled = false,
  size = "xs",
}: {
  actions: Action[];
  disabled?: boolean;
  size?: "xs" | "sm";
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Menu.Root disabled={disabled}>
      <Menu.Trigger
        ref={triggerRef}
        render={(
          <Button
            type="button"
            variant="outline"
            size={size}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          />
        )}
      >
        More actions
        <ChevronDown className="size-3" aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-50 outline-none">
          <Menu.Popup className="min-w-40 rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-none">
            {actions.map((action) => (
              <Menu.Item
                key={action.label}
                disabled={action.disabled}
                onClick={(event) => {
                  event.stopPropagation();
                  // Let the menu close and return focus to its trigger before a
                  // selected action opens a confirmation dialog.
                  window.setTimeout(() => void action.onSelect(triggerRef.current ?? undefined), 0);
                }}
                className={cn(
                  "flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-xs outline-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-accent-foreground",
                  action.destructive && "text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive",
                )}
              >
                {action.label}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
