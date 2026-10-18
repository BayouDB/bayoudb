"use client";

import { useId, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Textarea } from "./textarea";

/** A nonmodal multiline combobox. Enter always inserts a newline; Tab completes. */
export function CompletionTextarea({ options, open, onOpenChange, onComplete, inputRef, ...props }: Omit<ComponentProps<typeof Textarea>, "ref"> & {
  options: { value: string; label: ReactNode }[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete: (value: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const id = useId();
  const [active, setActive] = useState(0);
  const visible = open && options.length > 0;
  const index = Math.min(active, Math.max(0, options.length - 1));
  return <div className="relative min-w-0">
    <Textarea {...props} ref={inputRef} role="combobox" aria-autocomplete="list" aria-expanded={visible}
      aria-controls={visible ? id : undefined} aria-activedescendant={visible ? `${id}-${index}` : undefined}
      onBlur={(event) => { onOpenChange(false); props.onBlur?.(event); }}
      onKeyDown={(event) => {
        if (visible && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
          event.preventDefault();
          setActive((index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
        } else if (visible && event.key === "Tab") {
          event.preventDefault(); onComplete(options[index]!.value); setActive(0);
        } else if (event.key === "Escape" || event.key === "Enter") {
          onOpenChange(false);
        }
        props.onKeyDown?.(event);
      }} />
    {visible ? <div id={id} role="listbox" aria-label="Input suggestions" className="absolute z-50 mt-1 max-h-48 w-full overflow-auto rounded-md border bg-popover p-1 shadow-md">
      {options.map((option, i) => <div key={option.value} id={`${id}-${i}`} role="option" aria-selected={i === index}
        className={`cursor-pointer rounded-sm px-2 py-1 text-xs ${i === index ? "bg-accent text-accent-foreground" : ""}`}
        onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setActive(i)}
        onClick={() => { onComplete(option.value); setActive(0); }}>{option.label}</div>)}
    </div> : null}
  </div>;
}
