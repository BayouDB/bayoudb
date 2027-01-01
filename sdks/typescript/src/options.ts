const maxTimerMs = 2 ** 31 - 1;
export function invalidTimer(ms: number | undefined) {
  return (
    ms !== undefined && (!Number.isSafeInteger(ms) || ms < 0 || ms > maxTimerMs)
  );
}

export function validateApiKey(key: string) {
  if (typeof key !== "string" || /[^ -~]/.test(key))
    throw new Error("invalid apiKey");
}
