import { sql, type SQLWrapper } from "drizzle-orm";

const MAX_DESCRIPTION_BYTES = 64 * 1024;

// Apply the wire limit before materializing the page in the driver.
// A SQL NULL means no description, distinct from a withheld large value.
export function discoveryDescription(column: SQLWrapper, bounded: boolean) {
  const omitted = bounded
    ? sql<boolean>`coalesce(octet_length(${column}) > ${MAX_DESCRIPTION_BYTES}, false)`
    : sql<boolean>`false`;
  return {
    description: bounded
      ? sql<string | null>`case when ${omitted} then null else ${column} end`
      : sql<string | null>`${column}`,
    descriptionOmitted: omitted,
  };
}
