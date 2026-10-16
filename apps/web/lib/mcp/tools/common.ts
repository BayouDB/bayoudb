import "server-only";

import { createInsufficientScopeError } from "@better-auth/core/oauth2";

import { requirePermission, type ControlPermission } from "../../auth/authorization";
import { type UserPrincipal } from "../../auth/session";
import { withTenant } from "../../db/client";
import { ApplicationError, validationError } from "../../errors/application-error";
import { QueryValidationError } from "../../query/contract";
export const MAX_MCP_RESULT_BYTES = 512 * 1024;
export const MAX_MCP_EVENT_BYTES = 256 * 1024;

export type McpToolContext = {
  http?: {
    authInfo?: {
      scopes: string[];
      extra?: {
        principal?: UserPrincipal;
      };
    };
  };
};

type Structured = Record<string, unknown>;

function buildResult(
  summary: string,
  structuredContent: Structured,
  isError = false,
) {
  return {
    ...(isError ? { isError: true as const } : {}),
    content: [{
      type: "text" as const,
      text: `${summary}\n${JSON.stringify(structuredContent)}`,
    }],
    structuredContent,
  };
}

function errorResult(error: ApplicationError) {
  const structuredContent = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.fieldErrors ? { fields: error.fieldErrors } : {}),
      ...(error.details ? { details: error.details } : {}),
    },
  };
  return boundedResult(structuredContent, `${error.code}: ${error.message}`, true);
}

function resultTooLargeError() {
  return buildResult(
    "validation: Tool result exceeds the MCP context budget",
    {
      error: {
        code: "validation",
        message: "Tool result exceeds the MCP context budget",
        details: {
          code: "result_too_large",
          guidance: "Narrow the time range, filters, series limit, or page size and retry.",
        },
      },
    },
    true,
  );
}

function boundedResult(output: Structured, summary: string, isError = false) {
  const candidate = buildResult(summary, output, isError);
  if (Buffer.byteLength(JSON.stringify(candidate)) > MAX_MCP_RESULT_BYTES) {
    return resultTooLargeError();
  }
  return candidate;
}

export async function runMcpTool(
  context: McpToolContext,
  scope: string,
  permission: ControlPermission,
  summary: string,
  operation: (principal: UserPrincipal) => Promise<Structured> | Structured,
) {
  const granted = context.http?.authInfo?.scopes ?? [];
  if (!granted.includes(scope)) {
    throw createInsufficientScopeError([scope]);
  }
  try {
    const principal = context.http?.authInfo?.extra?.principal;
    if (!principal || principal.kind !== "user") {
      throw new ApplicationError("unauthenticated", "MCP principal is missing");
    }
    requirePermission(principal, permission);
    // A streaming transport can return before this callback finishes. Own the
    // transaction here, not around transport.fetch(), so every query completes
    // before commit and before a successful result is sent to the client.
    const output = await withTenant(principal.tenantId, async () => operation(principal));
    return boundedResult(output, summary);
  } catch (error) {
    if (error instanceof QueryValidationError) {
      return errorResult(validationError(error.fields));
    }
    if (error instanceof ApplicationError) return errorResult(error);
    throw error;
  }
}
