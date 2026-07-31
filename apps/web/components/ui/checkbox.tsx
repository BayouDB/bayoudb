"use client"

import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox"

import { cn } from "@/lib/utils"
import { CheckIcon } from "lucide-react"

function Checkbox({ className, ...props }: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input bg-control transition-colors outline-none after:absolute after:-inset-x-3 after:-inset-y-2 hover:border-input-hover hover:bg-control-hover focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/55 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-[0.45] data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground aria-invalid:border-status-danger-border aria-invalid:focus-visible:ring-status-danger/30 aria-invalid:data-checked:border-status-danger-border aria-invalid:data-checked:bg-status-danger",
        className
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none [&>svg]:size-3.5"
      >
        <CheckIcon
        />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
