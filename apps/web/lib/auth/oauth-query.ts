import "server-only";
import { validateSignedOAuthQuery } from "./better-auth";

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

/** The provider can report authorization errors as redirects after sign-in. */
export async function authorizationSucceeded(url: string | undefined, base: URL, signedQuery: string, secret: string): Promise<boolean> {
  if (!url || !URL.canParse(url, base)) return false;
  const target = new URL(url, base);
  const fragment = new URLSearchParams(target.hash.slice(1));
  if (fragment.has("error")) return false;
  if (!target.searchParams.has("error")) return true;

  if (target.origin === base.origin && target.pathname === "/oauth/consent" &&
      await validateSignedOAuthQuery(target.search.slice(1), secret)) return true;

  // A registered callback may already contain an unrelated error parameter.
  const redirect = new URLSearchParams(signedQuery).get("redirect_uri");
  if (!redirect || !URL.canParse(redirect)) return false;
  const registered = new URL(redirect);
  const original = registered.searchParams.getAll("error");
  const errors = target.searchParams.getAll("error");
  const code = fragment.get("code") ?? target.searchParams.get("code");
  return target.protocol === registered.protocol && target.host === registered.host &&
    target.pathname === registered.pathname && errors.length === original.length &&
    errors.every((value, i) => value === original[i]) &&
    !!code && !registered.searchParams.getAll("code").includes(code);
}
