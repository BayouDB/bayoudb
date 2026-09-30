import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ApplicationError } from "../errors/application-error";

function key(): Buffer {
  const text = process.env.BAYOU_STORAGE_ENCRYPTION_KEY ?? "";
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== text) {
    throw new ApplicationError(
      "storage_unavailable",
      "BAYOU_STORAGE_ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
  }
  return bytes;
}
export function encryptPassword(id: string, password: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), nonce);
  cipher.setAAD(Buffer.from(id));
  const ciphertext = Buffer.concat([
    cipher.update(password, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    nonce.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    ciphertext.toString("base64"),
  ].join(":");
}
export function decryptPassword(id: string, envelope: string): string {
  const encryptionKey = key();
  try {
    const [version, nonce, tag, ciphertext, extra] = envelope.split(":");
    if (
      version !== "v1" ||
      extra !== undefined ||
      !nonce ||
      !tag ||
      ciphertext === undefined
    )
      throw new Error();
    const nonceBytes = Buffer.from(nonce, "base64");
    const tagBytes = Buffer.from(tag, "base64");
    if (nonceBytes.length !== 12 || tagBytes.length !== 16) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, nonceBytes);
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(tagBytes);
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new ApplicationError(
      "storage_unavailable",
      "Stored ClickHouse credentials could not be decrypted",
    );
  }
}
