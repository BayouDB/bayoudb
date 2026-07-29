import { SuggestionsView } from "@/components/console/suggestions-view";
import { getSession } from "@/lib/auth/session";

export default async function SuggestionsPage() {
  const session = await getSession();
  const capabilities = session?.capabilities ?? [];

  return (
    <SuggestionsView
      canRead={capabilities.includes("suggestions:read")}
      canWrite={capabilities.includes("suggestions:write")}
      canWriteDescriptors={capabilities.includes("descriptors:write")}
      canWriteDefinitions={capabilities.includes("definitions:write")}
    />
  );
}
