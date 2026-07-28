export function validatedApiOrigin(value: string, allowLocalHttp = false): URL {
  const parsed = new URL(value);
  const localHosts = new Set(["127.0.0.1", "localhost", "[::1]", "host.docker.internal"]);
  const localHttp = allowLocalHttp && parsed.protocol === "http:" && localHosts.has(parsed.hostname);
  if (
    (parsed.protocol !== "https:" && !localHttp) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("BAYOU_GRAFANA_API_URL must be an HTTPS origin without credentials, path, query, or fragment");
  }
  return parsed;
}
