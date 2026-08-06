import "server-only";

export type OAuthSearchParams = Record<string, string | string[] | undefined>;

export function signedOAuthQuery(searchParams: OAuthSearchParams): string | null {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(searchParams)) {
    if (Array.isArray(value)) {
      for (const item of value) query.append(name, item);
    } else if (value !== undefined) {
      query.append(name, value);
    }
  }
  return query.has("sig") ? query.toString() : null;
}
