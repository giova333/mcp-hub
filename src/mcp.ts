/**
 * Minimal, stateless MCP server over Streamable HTTP: every POST carries JSON-RPC and gets a
 * plain JSON answer. No sessions and no server-sent events, which a tools-only server
 * doesn't need. Each integration is served as its own MCP server at /mcp/<id>; the OAuth
 * resource server has already checked that the bearer token was issued for that URL.
 */
import { makeContext, rememberOrigin } from "./context";
import type { Env, Integration, JsonSchemaObject, ToolDef } from "./types";
import { errorMessage, jsonResponse } from "./util";

const SERVER_VERSION = "0.1.0";
const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type JsonRpcId = string | number | null;
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

interface ToolEntry {
  fullName: string;
  integration: Integration;
  tool: ToolDef;
}

function toolEntries(integration: Integration): ToolEntry[] {
  return integration.tools.map((tool) => ({ fullName: `${integration.id}_${tool.name}`, integration, tool }));
}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function instructions(integration: Integration): string {
  const readOnly = integration.tools.every((t) => t.readOnly);
  return `${integration.title}: ${integration.summary}${readOnly ? " All tools are read-only." : ""}`;
}

/** Checks argument types against the tool's schema well enough to give the model a useful error. */
export function validateArgs(schema: JsonSchemaObject, args: Record<string, unknown>): string | null {
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null || args[key] === "") return `Missing required argument "${key}".`;
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties[key];
    if (!prop) {
      if (schema.additionalProperties === false) return `Unknown argument "${key}".`;
      continue;
    }
    if (value === undefined || value === null) continue;
    const type = prop.type as string | undefined;
    const ok =
      type === undefined ||
      (type === "string" && typeof value === "string") ||
      (type === "number" && typeof value === "number" && Number.isFinite(value)) ||
      (type === "integer" && Number.isInteger(value)) ||
      (type === "boolean" && typeof value === "boolean") ||
      (type === "array" && Array.isArray(value)) ||
      (type === "object" && typeof value === "object" && !Array.isArray(value));
    if (!ok) return `Argument "${key}" must be of type ${type}.`;
    const allowed = prop.enum as unknown[] | undefined;
    if (allowed && !allowed.includes(value)) return `Argument "${key}" must be one of: ${allowed.join(", ")}.`;
  }
  return null;
}

async function handleMessage(
  msg: JsonRpcMessage,
  env: Env,
  ctx: ExecutionContext,
  integration: Integration,
): Promise<object | null> {
  const isRequest = msg && typeof msg === "object" && "id" in msg && msg.id !== undefined;
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return isRequest ? rpcError(msg.id ?? null, -32600, "Invalid Request") : null;
  }
  if (!isRequest) return null; // notifications (e.g. notifications/initialized) need no answer
  const id = msg.id as JsonRpcId;
  const params = msg.params ?? {};

  switch (msg.method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return rpcResult(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `mcp-hub-${integration.id}`, title: integration.title, version: SERVER_VERSION },
        instructions: instructions(integration),
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: toolEntries(integration).map(({ fullName, tool }) => ({
          name: fullName,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { title: tool.title, readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: !tool.readOnly },
        })),
      });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const entry = toolEntries(integration).find((t) => t.fullName === name);
      if (!entry) return rpcError(id, -32602, `Unknown tool: ${name}`);
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      const invalid = validateArgs(entry.tool.inputSchema, args);
      if (invalid) return rpcResult(id, { content: [{ type: "text", text: invalid }], isError: true });
      try {
        const context = await makeContext(env, entry.integration, (p) => ctx.waitUntil(p));
        const result = await entry.tool.run(args, context);
        const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
        return rpcResult(id, { content: [{ type: "text", text }] });
      } catch (e) {
        return rpcResult(id, { content: [{ type: "text", text: `Error: ${errorMessage(e)}` }], isError: true });
      }
    }
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  integration: Integration,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  ctx.waitUntil(rememberOrigin(env, new URL(request.url).origin).catch(() => {}));

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, "Parse error"), { status: 400 });
  }
  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as JsonRpcMessage[];
  const answers: object[] = [];
  for (const m of messages) {
    const answer = await handleMessage(m, env, ctx, integration);
    if (answer) answers.push(answer);
  }
  if (!answers.length) return new Response(null, { status: 202 });
  return jsonResponse(batch ? answers : answers[0]);
}
