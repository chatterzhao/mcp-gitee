/**
 * Stateless MCP Streamable HTTP handler (JSON-RPC 2.0 over POST /mcp).
 *
 * Supported methods: initialize, ping, tools/list, tools/call (notifications
 * such as notifications/initialized get a 202 with an empty body).
 * GET /mcp (server-initiated SSE) and DELETE /mcp (sessions) answer 405, which
 * is exactly what the spec requires for stateless servers.
 */
import { GiteeError } from "./gitee.js";
import { getEnabledTools, getTool } from "./tools.js";

const SERVER_INFO = { name: "mcp-gitee", version: "1.0.1" };
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(text, isError = false) {
  const result = { content: [{ type: "text", text: String(text) }] };
  if (isError) result.isError = true;
  return result;
}

function methodNotAllowed() {
  return new Response("Method Not Allowed\n", {
    status: 405,
    headers: { Allow: "POST", "content-type": "text/plain; charset=utf-8" },
  });
}

async function callTool(id, params, env) {
  const name = params && typeof params.name === "string" ? params.name : "";
  if (!name) return rpcError(id, -32602, "Invalid params: tool name is required");

  const tool = getTool(name);
  const enabled = tool && getEnabledTools(env).some((candidate) => candidate.name === name);
  if (!tool || !enabled) return rpcError(id, -32602, `Unknown tool: ${name}`);

  const rawArguments = params && params.arguments;
  const args =
    rawArguments && typeof rawArguments === "object" && !Array.isArray(rawArguments) ? rawArguments : {};

  for (const key of tool.inputSchema.required || []) {
    if (args[key] === undefined || args[key] === null) {
      return rpcResult(id, toolResult(`Missing required parameter: ${key}`, true));
    }
  }

  try {
    const text = await tool.handler(env, args);
    return rpcResult(id, toolResult(text));
  } catch (error) {
    if (error instanceof GiteeError) {
      if (error.kind === "internal") console.error(`[mcp-gitee] ${name}:`, error.message);
      return rpcResult(id, toolResult(error.toolMessage, true));
    }
    console.error(`[mcp-gitee] ${name} failed:`, error);
    return rpcResult(id, toolResult(error instanceof Error ? error.message : String(error), true));
  }
}

async function processMessage(message, env) {
  if (
    !message ||
    typeof message !== "object" ||
    Array.isArray(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string"
  ) {
    const id = message && typeof message === "object" && "id" in message ? message.id : null;
    return rpcError(id ?? null, -32600, "Invalid Request");
  }

  // Notifications (no id) never get a JSON-RPC response.
  if (!("id" in message) || message.id === undefined) {
    return null;
  }

  const { id, method, params } = message;
  switch (method) {
    case "initialize": {
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Gitee MCP server on Cloudflare Workers. Tools call the Gitee REST API with the server's configured Gitee access token.",
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list": {
      const list = getEnabledTools(env).map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }));
      return rpcResult(id, { tools: list });
    }
    case "tools/call":
      return callTool(id, params, env);
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcpRequest(request, env) {
  if (request.method !== "POST") {
    // GET (SSE stream) and DELETE (session termination) are not offered by
    // this stateless server; the spec asks for 405.
    return methodNotAllowed();
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, "Parse error"), 400);
  }

  const messages = Array.isArray(payload) ? payload : [payload];
  if (messages.length === 0) {
    return jsonResponse(rpcError(null, -32600, "Invalid Request"), 400);
  }

  const responses = [];
  for (const message of messages) {
    const response = await processMessage(message, env);
    if (response) responses.push(response);
  }

  if (responses.length === 0) {
    // Only notifications: 202 Accepted, empty body.
    return new Response(null, { status: 202 });
  }
  return jsonResponse(Array.isArray(payload) ? responses : responses[0]);
}
