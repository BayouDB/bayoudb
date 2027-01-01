// Match only the two test windows, even if one RPC expires before fetch.
const originalFetch = globalThis.fetch;
const windows = new Map([
  ["2026-01-01 00:00:01", "cancel"],
  ["2026-01-01 00:00:02", "deadline"],
]);
globalThis.fetch = (url, options) => {
  const from = options?.body instanceof FormData && options.body.get("param_from");
  const marker = typeof from === "string" && windows.get(from.replace(/\.000$/, ""));
  if (!marker) return originalFetch(url, options);
  console.info("test-fetch-start-" + marker);
  return new Promise((_, reject) => {
    const abort = () => {
      console.info("test-fetch-abort-" + marker);
      reject(options.signal.reason);
    };
    if (options.signal.aborted) abort();
    else options.signal.addEventListener("abort", abort, { once: true });
  });
};
