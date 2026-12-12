import Image from "next/image";
import { cn } from "@/lib/utils";

export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2.5 font-display text-[26px] leading-none tracking-[-0.045em] text-foreground">
      <Image src="/brand/bayoudb-gator.png" alt="" width={38} height={38} unoptimized priority className="size-10 [image-rendering:pixelated]" />
      BayouDB
    </span>
  );
}

/** Keep the wildlife on the same native pixel grid as the site's 544 × 230 painting. */
export function Bayou({ className, still = false }: { className?: string; still?: boolean }) {
  return (
    <div aria-hidden="true" className={cn("bayou", className)}>
      <div className="bayou-painting">
        {!still && <>
          <div className="bayou-skiff" />
          <div className="bayou-gator" />
          <div className="bayou-flock"><i /><i /><i /></div>
        </>}
      </div>
    </div>
  );
}
