import "server-only";

import { createInsufficientScopeError } from "@better-auth/core/oauth2";

import { ApplicationError, validationError } from "../../errors/application-error";
import { QueryValidationError } from "../../query/contract";

export const MAX_MCP_RESULT_BYTES = 512 * 1024;
export const MAX_MCP_EVENT_BYTES = 256 * 1024;

export type McpToolContext = {
  http?: {
    authInfo?: {
      scopes: string[];
    };
  };
};

type Structured = Record<string, unknown>;

function errorResult(error: ApplicationError) {
  const structuredContent = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.fieldErrors ? { fields: error.fieldErrors } : {}),
      ...(error.details ? { details: error.details } : {}),
    },
  };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `${error.code}: ${error.message}` }],
    structuredContent,
  };
}

function boundedResult(output: Structured, summary: string) {
  if (Buffer.byteLength(JSON.stringify(output)) > MAX_MCP_RESULT_BYTES) {
    return errorResult(new ApplicationError(
      "validation",
      "Tool result exceeds the MCP context budget",
      undefined,
      {
        code: "result_too_large",
        guidance: "Narrow the time range, filters, series limit, or page size and retry.",
      },
    ));
  }
  return {
    content: [{ type: "text" as const, text: summary }],
    structuredContent: output,
  };
}

export async function runMcpTool(
  context: McpToolContext,
  scope: string,
  summary: string,
  operation: () => Promise<Structured> | Structured,
) {
  const granted = context.http?.authInfo?.scopes ?? [];
  if (!granted.includes(scope)) {
    throw createInsufficientScopeError([scope]);
  }
  try {
    return boundedResult(await operation(), summary);
  } catch (error) {
    if (error instanceof QueryValidationError) {
      return errorResult(validationError(error.fields));
    }
    if (error instanceof ApplicationError) return errorResult(error);
    throw error;
  }
}
