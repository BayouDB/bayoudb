import Link from "next/link";

import { Badge, Disclosure, Surface, Tile, ViewHeader } from "@/components/console/primitives";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import {
  listDefinitionsUsing,
  listDescriptorsUsing,
  listIngestionApiKeysUsing,
} from "@/lib/db/control-queries";
import { snapshotState, unmatchedSamplingConfig } from "@/lib/db/schema";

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
    <main className="view">
      <ViewHeader
        title="Overview"
        caption={`snapshot v${snapshot ? String(snapshot.version) : "—"} · single-tenant deployment`}
        actions={
          <>
            <Link className="btn" href="/descriptors/new">
              New descriptor
            </Link>
            <Link className="btn primary" href="/metrics/new">
              New metric
            </Link>
          </>
        }
      />
      <div className="toolbar">
        <span className="faint">Signed in as</span>
        <span className="mono">{session?.subject}</span>
        <span className="spacer" />
        <span className="faint">Ingest</span>
        <code>{ingestUrl}</code>
      </div>
      <Surface pad label="Deployment state">
        <div className="form-rows">
          <div className="tiles">
            <Tile
              label="Descriptors"
              value={activeDescriptors}
              foot={
                <>
                  {descriptors.length} total · {retaining} retaining samples
                </>
              }
            />
            <Tile
              label="Metrics scheduled"
              value={scheduled}
              alert={unscheduled.length > 0}
              foot={
                unscheduled.length ? (
                  <Badge tone="warn">{unscheduled.length} unscheduled</Badge>
                ) : (
                  <>{definitions.length} total</>
                )
              }
            />
            <Tile
              label="Ingestion keys"
              value={activeKeys}
              foot={<>{keys.length - activeKeys} revoked</>}
            />
            <Tile
              label="Unclaimed traffic"
              value={unmatched?.enabled ? "on" : "off"}
              foot={
                unmatched?.enabled ? (
                  <>retained {unmatched.ttlHours}h</>
                ) : (
                  <Link className="link" href="/settings">
                    enable to see unclaimed shapes
                  </Link>
                )
              }
            />
          </div>

          {unscheduled.length ? (
            <p className="notice warn" role="alert">
              <strong>{unscheduled.length} enabled metric definitions cannot receive events.</strong>
              <span>
                They have no active descriptor, so nothing schedules them:{" "}
                {unscheduled.map(({ name }) => name).join(", ")}.
              </span>
              <span className="spacer" />
              <Link className="link" href="/metrics">
                Fix
              </Link>
            </p>
          ) : null}

          <div className="split">
            <section className="pane">
              <div className="pane-head">
                <span>Send an event</span>
              </div>
              <div className="pane-body pad">
                <pre className="payload">{`curl -X POST ${ingestUrl} \\
  -H 'Authorization: Bearer byu_…' \\
  -H 'Content-Type: application/json' \\
  -d '{"eventName":"checkout.completed","appName":"web","payload":{"amount":42.5}}'`}</pre>
                <Disclosure label="How an event becomes a metric">
                  <p>
                    Descriptors resolve the event to an identity, definitions scheduled against those
                    descriptors extract a value, and the value lands in one aggregate row. Producers
                    are never redeployed to add a metric.
                  </p>
                  <p>
                    A key on a descriptor is an index declaration, not a filter: keying by{" "}
                    <code>eventName</code> means every distinct <code>eventName</code> becomes its own
                    entry in the event catalog, each with one real retained payload to author against.
                  </p>
                </Disclosure>
              </div>
            </section>
            <section className="pane">
              <div className="pane-head">
                <span>Next steps</span>
              </div>
              <div className="pane-body pad">
                <div className="form-rows">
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
              </div>
            </section>
          </div>
        </div>
      </Surface>
    </main>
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
    <Link href={href} className="tile" style={{ gridTemplateColumns: "auto 1fr", alignItems: "baseline" }}>
      <span className="tile-foot" style={{ gap: "0.5rem" }}>
        <Badge tone={done ? "ok" : "warn"}>{done ? "done" : "todo"}</Badge>
        <strong style={{ color: "var(--ink)", fontSize: 12 }}>{title}</strong>
      </span>
      <span className="faint" style={{ fontSize: 11.5, gridColumn: "1 / -1" }}>
        {detail}
      </span>
    </Link>
  );
}
