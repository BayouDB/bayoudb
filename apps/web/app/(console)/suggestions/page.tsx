import { SuggestionsView } from "@/components/console/suggestions-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";

export default async function SuggestionsPage() {
  const session = await getSession();

  return (
    <SuggestionsView
      canRead={session ? hasPermission(session, "suggestions:read") : false}
      canWrite={session ? hasPermission(session, "suggestions:write") : false}
      canWriteDescriptors={session ? hasPermission(session, "descriptors:write") : false}
      canWriteDefinitions={session ? hasPermission(session, "definitions:write") : false}
    />
  );
}
