/**
 * Minimal Gitee API v5 client for the Cloudflare Worker runtime.
 *
 * Mirrors the behaviour of utils/gitee_client.go:
 *   - Bearer token comes from the GITEE_ACCESS_TOKEN secret (never from the
 *     incoming request: that Authorization header is the Worker's own OAuth
 *     access token).
 *   - Tool arguments become a query string for GET calls and a JSON body for
 *     write calls; empty strings are omitted from the query.
 *   - Error messages match the Go server's wording so existing prompts and
 *     troubleshooting notes keep working.
 */

export const DEFAULT_API_BASE = "https://gitee.com/api/v5";
export const HTTP_TIMEOUT_MS = 120_000;
export const USER_AGENT = "mcp-gitee 1.0.1 (cloudflare-worker)";

export class GiteeError extends Error {
  /**
   * @param {"auth"|"network"|"api"|"param"|"internal"} kind
   * @param {string} toolMessage message returned to the MCP client
   */
  constructor(kind, toolMessage) {
    super(toolMessage);
    this.name = "GiteeError";
    this.kind = kind;
    this.toolMessage = toolMessage;
  }
}

// Same statuses the Go client treats as success.
const SUCCESS_STATUS = new Set([200, 201, 204, 302, 304]);

function apiBase(env) {
  const configured = typeof env.GITEE_API_BASE === "string" ? env.GITEE_API_BASE.trim() : "";
  return (configured || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function buildQuery(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string") {
      if (value !== "") params.set(key, value);
    } else if (typeof value === "number") {
      // Go formats numbers with "%.f"; all numeric tool params are integers.
      if (Number.isFinite(value)) params.set(key, String(Math.round(value)));
    } else if (typeof value === "boolean") {
      params.set(key, value ? "true" : "false");
    }
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

function extractErrorMessage(body) {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.message === "string" && parsed.message !== "") return parsed.message;
      if (typeof parsed.error === "string" && parsed.error !== "") return parsed.error;
    }
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return body;
}

/**
 * Perform one Gitee API request and return the raw response text.
 * Throws GiteeError with a client-facing message on failure.
 */
export async function giteeRequest(env, { method = "GET", path, query, payload, skipAuth = false }) {
  const url = apiBase(env) + path + buildQuery(query);
  const headers = { "User-Agent": USER_AGENT };

  if (!skipAuth) {
    const token = typeof env.GITEE_ACCESS_TOKEN === "string" ? env.GITEE_ACCESS_TOKEN.trim() : "";
    if (!token) {
      throw new GiteeError("auth", "Authentication failed: Please check your Gitee access token");
    }
    headers.Authorization = `Bearer ${token}`;
  }

  const init = { method, headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) };
  if (payload !== undefined && payload !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(payload);
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new GiteeError("network", "Network error: Unable to connect to Gitee API");
  }

  const text = await response.text().catch(() => "");
  if (!SUCCESS_STATUS.has(response.status)) {
    throw new GiteeError("api", `API error (${response.status}): ${extractErrorMessage(text)}`);
  }
  return text;
}

/** GET helper: returns the response body trimmed. */
export async function giteeGetText(env, path, query, options = {}) {
  const text = await giteeRequest(env, { method: "GET", path, query, ...options });
  return text.trim();
}

/** Write helper that returns the response body trimmed. */
export async function giteeSendText(env, method, path, payload) {
  const text = await giteeRequest(env, { method, path, payload });
  return text.trim();
}

/** Write helper that ignores the response body (Go's HandleMCPResult(nil)). */
export async function giteeSendVoid(env, method, path, payload) {
  await giteeRequest(env, { method, path, payload });
  return "Operation completed successfully";
}

function decodeBase64Utf8(value) {
  const binary = atob(String(value).replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Decode `content` (base64) on Gitee file content responses. The API returns
 * either a single object or an array (directory listing); both are handled.
 */
export function decodeFileContent(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new GiteeError("internal", `Failed to parse response: ${error.message}`);
  }

  const items = Array.isArray(data) ? data : [data];
  for (const item of items) {
    if (item && typeof item === "object" && typeof item.content === "string" && item.content.length > 0) {
      try {
        item.content = decodeBase64Utf8(item.content);
      } catch (error) {
        throw new GiteeError("internal", `Failed to decode base64 content: ${error.message}`);
      }
    }
  }
  return JSON.stringify(data);
}
