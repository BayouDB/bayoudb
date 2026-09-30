import { isIP } from "node:net";
import { validationError } from "../errors/application-error";
import type { ConnectionInput } from "./types";

export function parseConnection(
  input: Record<string, unknown>,
): ConnectionInput {
  const fields: Record<string, string[]> = {};
  for (const field of ["name", "host", "database", "username"] as const) {
    const value = input[field];
    if (
      typeof value !== "string" ||
      value !== value.trim() ||
      value.length < 1 ||
      value.length > 253
    )
      fields[field] = [
        "must be a nonempty trimmed string of at most 253 characters",
      ];
  }
  const host = typeof input.host === "string" ? input.host : "";
  if (
    !isIP(host) &&
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)
  )
    fields.host = [
      "must be a hostname or IP address without a scheme, port, or path",
    ];
  if (
    !Number.isInteger(input.port) ||
    Number(input.port) < 1 ||
    Number(input.port) > 65535
  )
    fields.port = ["must be a port between 1 and 65535"];
  if (typeof input.secure !== "boolean") fields.secure = ["must be a boolean"];
  if (typeof input.password !== "string" || input.password.length > 4096)
    fields.password = ["must be a string of at most 4096 characters"];
  if (Object.keys(fields).length) throw validationError(fields);
  return {
    name: input.name as string,
    host,
    port: input.port as number,
    secure: input.secure as boolean,
    database: input.database as string,
    username: input.username as string,
    password: input.password as string,
  };
}
export function connectionUrl(
  input: Pick<ConnectionInput, "host" | "port" | "secure">,
): string {
  const host = isIP(input.host) === 6 ? `[${input.host}]` : input.host;
  return `${input.secure ? "https" : "http"}://${host}:${input.port}`;
}
export function identifier(value: string): string {
  return `\`${value.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
}
