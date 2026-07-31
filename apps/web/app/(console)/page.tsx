import Link from "next/link";
import { ChevronRight } from "lucide-react";

import {
  Pane,
  Split,
  Surface,
  Toolbar,
  View,
  ViewHeader,
} from "@/components/console/primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import {
  listDefinitionsUsing,
  listDescriptorsUsing,
  listIngestionApiKeysUsing,
} from "@/lib/db/control-queries";
import { snapshotState, unmatchedSamplingConfig } from "@/lib/db/schema";

/** The tile caption: a machine-readable label, not a heading. */
const tileLabel =
  "text-muted-foreground font-mono text-[9.5px] font-semibold tracking-[0.14em] uppercase";
/** One number, read at a glance from across the room. */
const tileValue = "font-mono text-[22px] leading-tight tracking-tight tabular-nums";
const tileFoot = "text-muted-foreground flex items-center gap-1.5 text-[11px]";

/**
 * Overview: the state of the deployment in one screen, no scrolling.
 *
 * Everything here is a Postgres read, so the view is instant and never depends
 * on ClickHouse being reachable — an operator opening the console because
 * something is wrong should not be met with a spinner.
 */
export default async function Overview() {
  const session = await getSession();
  const database = getDb();
  const [descriptors, definitions, keys, [snapshot], [unmatched]] = await Promise.all([
    listDescriptorsUsing(),
    listDefinitionsUsing(),
    listIngestionApiKeysUsing(),
    database.select({ version: snapshotState.snapshotVersion }).from(snapshotState).limit(1),
    database
      .select({ enabled: unmatchedSamplingConfig.enabled, ttlHours: unmatchedSamplingConfig.ttlHours })
      .from(unmatchedSamplingConfig)
      .limit(1),
  ]);

  const activeDescriptors = descriptors.filter(({ enabled }) => enabled).length;
  const retaining = descriptors.filter(({ samplingEnabled }) => samplingEnabled).length;
  const scheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "scheduled").length;
  const unscheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "unscheduled");
  const activeKeys = keys.filter(({ revokedAt }) => !revokedAt).length;
  const ingestUrl = process.env.BAYOU_PUBLIC_INGEST_URL || "http://127.0.0.1:8080/ingest";

  return (
    <View>
      <ViewHeader
        title="Overview"
        caption={`snapshot v${snapshot ? String(snapshot.version) : "—"} · single-tenant deployment`}
        actions={
          <>
            <Link
              className={buttonVariants({ variant: "outline", size: "sm" })}
              href="/descriptors/new"
            >
              New descriptor
            </Link>
            <Link className={buttonVariants({ size: "sm" })} href="/metrics/new">
              New metric
            </Link>
          </>
        }
      />
      <Toolbar>
        <span className="text-muted-foreground">Signed in as</span>
        <span className="font-mono">{session?.subject}</span>
        <span className="text-muted-foreground ml-auto">Ingest</span>
        <code className="font-mono">{ingestUrl}</code>
      </Toolbar>
      <Surface pad label="Deployment state">
        <div className="grid gap-3">
          <div className="grid grid-cols-[repeat(auto-fit,minmax(168px,1fr))] gap-2.5">
            <Card size="sm" className="gap-1.5">
              <CardHeader>
                <CardTitle className={tileLabel}>Descriptors</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p className={tileValue}>{activeDescriptors}</p>
                <p className={tileFoot}>
                  {descriptors.length} total · {retaining} retaining samples
                </p>
              </CardContent>
            </Card>
            <Card
              size="sm"
              className={
                unscheduled.length ? "gap-1.5 ring-status-warn-border" : "gap-1.5"
              }
            >
              <CardHeader>
                <CardTitle className={tileLabel}>Metrics scheduled</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p
                  className={
                    unscheduled.length ? `${tileValue} text-status-warn` : tileValue
                  }
                >
                  {scheduled}
                </p>
                <p className={tileFoot}>
                  {unscheduled.length ? (
                    <Badge variant="warn">{unscheduled.length} unscheduled</Badge>
                  ) : (
                    <>{definitions.length} total</>
                  )}
                </p>
              </CardContent>
            </Card>
            <Card size="sm" className="gap-1.5">
              <CardHeader>
                <CardTitle className={tileLabel}>Ingestion keys</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p className={tileValue}>{activeKeys}</p>
                <p className={tileFoot}>{keys.length - activeKeys} revoked</p>
              </CardContent>
            </Card>
            <Card size="sm" className="gap-1.5">
              <CardHeader>
                <CardTitle className={tileLabel}>Unclaimed traffic</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p className={tileValue}>{unmatched?.enabled ? "on" : "off"}</p>
                <p className={tileFoot}>
                  {unmatched?.enabled ? (
                    <>retained {unmatched.ttlHours}h</>
                  ) : (
                    <Link className="text-primary hover:underline" href="/settings">
                      enable to see unclaimed shapes
                    </Link>
                  )}
                </p>
              </CardContent>
            </Card>
          </div>

          {unscheduled.length ? (
            <Alert variant="warn" role="alert">
              <AlertDescription className="flex flex-wrap items-baseline gap-2 text-xs text-inherit">
                <strong className="font-semibold">
                  {unscheduled.length} enabled metric definitions cannot receive events.
                </strong>
                <span>
                  They have no active descriptor, so nothing schedules them:{" "}
                  {unscheduled.map(({ name }) => name).join(", ")}.
                </span>
                <Link className="text-primary ml-auto hover:underline" href="/metrics">
                  Fix
                </Link>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="overflow-hidden rounded-lg border">
            <Split>
              <Pane title="Send an event" pad>
                <div className="grid gap-3">
                  <pre className="text-muted-foreground bg-muted/30 overflow-x-auto rounded-md p-2.5 font-mono text-[11.5px] leading-relaxed whitespace-pre">{`curl -X POST ${ingestUrl} \\
  -H 'Authorization: Bearer byu_…' \\
  -H 'Content-Type: application/json' \\
  -d '{"eventName":"checkout.completed","appName":"web","payload":{"amount":42.5}}'`}</pre>
                  <Collapsible className="grid gap-2">
                    <CollapsibleTrigger className="text-muted-foreground hover:text-foreground flex w-fit cursor-pointer items-center gap-1 text-xs font-medium [&[data-panel-open]>svg]:rotate-90">
                      <ChevronRight className="size-3.5 transition-transform" aria-hidden="true" />
                      How an event becomes a metric
                    </CollapsibleTrigger>
                    <CollapsibleContent className="text-muted-foreground grid gap-2 text-xs">
                      <p>
                        Descriptors resolve the event to an identity, definitions scheduled against those
                        descriptors extract a value, and the value lands in one aggregate row. Producers
                        are never redeployed to add a metric.
                      </p>
                      <p>
                        A key on a descriptor is an index declaration, not a filter: keying by{" "}
                        <code className="font-mono">eventName</code> means every distinct{" "}
                        <code className="font-mono">eventName</code> becomes its own entry in the event
                        catalog, each with one real retained payload to author against.
                      </p>
                    </CollapsibleContent>
                  </Collapsible>
                </div>
              </Pane>
              <Pane title="Next steps" pad>
                <div className="grid gap-2.5">
                  <NextStep
                    done={descriptors.length > 0}
                    href="/descriptors/new"
                    title="Claim your traffic"
                    detail="Turn an unclaimed event shape into a descriptor that keys by the fields identifying it."
                  />
                  <NextStep
                    done={retaining > 0}
                    href="/settings"
                    title="Retain samples to author against"
                    detail="Retention is opt-in per descriptor. Without it there is no payload to build a definition from."
                  />
                  <NextStep
                    done={scheduled > 0}
                    href="/metrics/new"
                    title="Extract a metric"
                    detail="Pick the event, pick the instance, then say what to pull out of it."
                  />
                  <NextStep
                    done={activeKeys > 0}
                    href="/keys"
                    title="Issue an ingestion key"
                    detail="Producers authenticate with a bearer key; the plaintext is shown once."
                  />
                </div>
              </Pane>
            </Split>
          </div>
        </div>
      </Surface>
    </View>
  );
}

function NextStep({
  done,
  href,
  title,
  detail,
}: {
  done: boolean;
  href: string;
  title: string;
  detail: string;
}) {
  return (
    <Link href={href} className="hover:bg-muted/40 grid gap-1 rounded-lg border px-3 py-2.5">
      <span className="flex items-baseline gap-2">
        <Badge variant={done ? "ok" : "warn"}>{done ? "done" : "todo"}</Badge>
        <strong className="text-xs font-semibold">{title}</strong>
      </span>
      <span className="text-muted-foreground text-[11.5px]">{detail}</span>
    </Link>
  );
}
