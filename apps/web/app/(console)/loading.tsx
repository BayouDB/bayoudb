import { Surface, View } from "@/components/console/primitives";
import { Skeleton } from "@/components/ui/skeleton";

export default function ConsoleLoading() {
  return (
    <View>
      <div className="flex items-center gap-3 border-b px-4 py-3" role="status" aria-label="Loading destination">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="ml-auto h-8 w-24" />
      </div>
      <Surface pad label="Loading destination work surface">
        <div className="grid gap-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </Surface>
    </View>
  );
}
