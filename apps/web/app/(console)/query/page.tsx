import { redirect } from "next/navigation";

import { EmptyState, Surface, Toolbar, ViewHeader } from "@/components/console/primitives";
import { QueryConsole } from "@/components/console/query-console";
import { getSession } from "@/lib/auth/session";

export default async function QueryPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!session.capabilities.includes("queries:read")) {
    return (
      <main className="view">
        <ViewHeader title="Query" />
        <Toolbar><span className="faint">Capability required</span></Toolbar>
        <Surface center label="Query unavailable">
          <EmptyState title="Query unavailable" detail="This session is missing queries:read." />
        </Surface>
      </main>
    );
  }
  return <QueryConsole />;
}
