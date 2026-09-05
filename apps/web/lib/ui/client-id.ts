type FillRandomBytes = (bytes: Uint8Array) => Uint8Array;

/**
 * Creates a browser-local UUID without requiring a secure context.
 *
 * `crypto.randomUUID()` is restricted to secure contexts, so it is absent on
 * BayouDB's explicit trusted-LAN HTTP demo origin. `getRandomValues()` remains
 * available there and is sufficient for these ephemeral authoring IDs.
 */
export function createClientId(
  fillRandomBytes: FillRandomBytes = (bytes) => globalThis.crypto.getRandomValues(bytes),
): string {
  const bytes = fillRandomBytes(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}
