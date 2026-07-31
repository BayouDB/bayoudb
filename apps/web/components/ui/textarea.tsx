import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-md border border-input bg-control px-2.5 py-2 text-base transition-colors outline-none placeholder:text-muted-foreground hover:border-input-hover hover:bg-control-hover focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/55 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-[0.45] aria-invalid:border-status-danger-border aria-invalid:focus-visible:ring-status-danger/30 md:text-sm",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
