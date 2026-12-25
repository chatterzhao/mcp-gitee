/**
 * Cloudflare Worker for oschina/mcp-gitee — pure JavaScript, no Containers.
 *
 *   ChatGPT / Codex / MCP client
 *        │  HTTPS  (OAuth 2.1 access token)
 *        ▼
 *   Worker (this file)
 *        ├─ OAuth authorization + resource server (workers-oauth-provider)
 *        ├─ /authorize consent page, gated by ADMIN_PASSWORD
 *        └─ /mcp  ──►  mcp.js / tools.js (Streamable HTTP MCP server)
 *                          └── fetch ──► https://gitee.com/api/v5
 *
 * Secrets (set in Cloudflare dashboard or with `wrangler secret put`):
 *   - GITEE_ACCESS_TOKEN : Gitee personal access token used for API calls
 *   - ADMIN_PASSWORD     : password protecting the /authorize consent page
 *   - PUBLIC_ORIGIN      : canonical HTTPS origin of the custom domain (optional)
 *
 * Vars (wrangler.jsonc):
 *   - ENABLED_TOOLSETS / DISABLED_TOOLSETS : tool allow/deny list
 *   - GITEE_API_BASE (optional)            : override the Gitee API base URL
 */
import { OAuthProvider, AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { handleMcpRequest } from "./mcp.js";
import {
  CHATGPT_CIMD_URL,
  CHATGPT_CIMD_FALLBACK,
  CHATGPT_JWKS_URL,
  CHATGPT_JWKS_FALLBACK,
} from "./chatgpt-cimd.js";

// Cloudflare Workers' outbound fetch to chatgpt.com/oauth/* can return HTTP 403.
// Fall back to the validated public CIMD / JWKS documents so ChatGPT can still
// complete CIMD-based OAuth authorization and private_key_jwt token exchange.
const CHATGPT_PUBLIC_DOCS = new Map([
  [CHATGPT_CIMD_URL, CHATGPT_CIMD_FALLBACK],
  [CHATGPT_JWKS_URL, CHATGPT_JWKS_FALLBACK],
]);
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  const fallback = CHATGPT_PUBLIC_DOCS.get(url);
  if (!fallback) return nativeFetch(input, init);
  return nativeFetch(input, init).then((response) => {
    if (response.status !== 403) return response;
    response.body?.cancel().catch(() => {});
    return new Response(fallback, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
};

const MCP_PATH = "/mcp";
const OAUTH_SCOPE = "mcp:access";

// ---------------------------------------------------------------------------
// OAuth-protected MCP API handler
// ---------------------------------------------------------------------------

const apiHandler = {
  async fetch(request, env) {
    // Reached only after OAuthProvider validated a bearer access token.
    return handleMcpRequest(request, env);
  },
};

// ---------------------------------------------------------------------------
// Default handler: landing page + /authorize consent page
// ---------------------------------------------------------------------------

const defaultHandler = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/authorize") {
      return handleAuthorize(request, env);
    }

    if (url.pathname === "/healthz" && request.method === "GET") {
      return new Response("ok\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(
        [
          "Gitee MCP server",
          "",
          `MCP endpoint: ${MCP_PATH} (OAuth 2.1 protected)`,
          "Add this URL as a custom MCP connector in ChatGPT, Codex, Claude, Cursor, etc.",
          "",
        ].join("\n"),
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not Found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Constant-time comparison so the password check does not leak timing. */
async function verifyAdminPassword(input, expected) {
  if (typeof expected !== "string" || expected.length < 8) return false;
  if (typeof input !== "string" || input.length === 0) return false;

  const encoder = new TextEncoder();
  const [inputHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(input)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(inputHash);
  const b = new Uint8Array(expectedHash);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function parseSetCookie(setCookie) {
  if (!setCookie) return null;
  const pair = setCookie.split(";")[0];
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  return { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() };
}

// Some browsers drop the consent cookie when /authorize is opened from a
// cross-site popup. Carry the same high-entropy binding as hidden fields so
// the OAuth library's browser-binding check still succeeds.
function withConsentCookie(request, binding) {
  if (!binding?.name || !binding?.value) return request;
  const existing = request.headers.get("Cookie") || "";
  if (existing.split(";").some((part) => part.trim().startsWith(`${binding.name}=`))) return request;
  const headers = new Headers(request.headers);
  headers.set("Cookie", [existing, `${binding.name}=${binding.value}`].filter(Boolean).join("; "));
  return new Request(request, { headers });
}

function renderConsentPage(details, handle, errorMessage, binding) {
  const clientName = escapeHtml(details.clientName || "MCP 客户端");
  const redirectHost = escapeHtml(details.redirectHost || details.redirectUri || "");
  const clientDomain = details.clientDomain ? escapeHtml(details.clientDomain) : "";
  const scopes = (details.scope || []).map((scope) => escapeHtml(scope));

  const hiddenDetails = [
    `<input type="hidden" name="clientName" value="${escapeHtml(details.clientName || "")}">`,
    `<input type="hidden" name="clientDomain" value="${escapeHtml(details.clientDomain || "")}">`,
    `<input type="hidden" name="redirectHost" value="${escapeHtml(details.redirectHost || "")}">`,
    details.redirectIsLoopback ? '<input type="hidden" name="redirectIsLoopback" value="1">' : "",
    ...scopes.map((scope) => `<input type="hidden" name="scope" value="${scope}">`),
  ].join("\n      ");

  const scopeList = scopes.length
    ? `<ul>${scopes.map((scope) => `<li><code>${scope}</code></li>`).join("")}</ul>`
    : "<p><em>无额外权限范围</em></p>";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权访问 Gitee MCP</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif; background:#f5f6f8; color:#1f2329; margin:0; padding:40px 16px; }
  main { max-width: 520px; margin: 0 auto; background:#fff; border-radius:12px; padding:28px 32px; box-shadow:0 2px 12px rgba(0,0,0,.06); }
  h1 { font-size: 20px; margin: 0 0 16px; }
  .warn { background:#fff6e5; border:1px solid #ffd591; border-radius:8px; padding:10px 12px; font-size:13px; }
  .error { background:#fff1f0; border:1px solid #ffa39e; border-radius:8px; padding:10px 12px; color:#a8071a; }
  dl { display:grid; grid-template-columns: 110px 1fr; gap:8px 12px; margin:18px 0; font-size:14px; }
  dt { color:#646a73; }
  dd { margin:0; word-break: break-all; }
  input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border:1px solid #d0d3d9; border-radius:8px; font-size:15px; margin:6px 0 16px; }
  .actions { display:flex; gap:12px; justify-content:flex-end; }
  button { padding:9px 18px; border-radius:8px; border:1px solid #d0d3d9; background:#fff; font-size:14px; cursor:pointer; }
  button.primary { background:#1677ff; border-color:#1677ff; color:#fff; }
  small { color:#646a73; }
</style>
</head>
<body>
<main>
  <h1>允许「${clientName}」访问你的 Gitee MCP？</h1>
  ${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ""}
  <dl>
    <dt>客户端</dt><dd>${clientName}${clientDomain ? `<br><small>由 ${clientDomain} 发布</small>` : ""}</dd>
    <dt>回调地址</dt><dd>${redirectHost}</dd>
    <dt>请求权限</dt><dd>${scopeList}</dd>
  </dl>
  ${details.redirectIsLoopback ? '<p class="warn">⚠️ 授权将发送到本机地址：只有当授权流程正是你刚刚在本机发起的，才继续。</p>' : ""}
  <form method="post" action="/authorize" autocomplete="off">
    <label for="password">管理员密码（Cloudflare Secret <code>ADMIN_PASSWORD</code>）</label>
    <input id="password" name="password" type="password" required autofocus>
    <input type="hidden" name="handle" value="${escapeHtml(handle)}">
    ${binding?.name ? `<input type="hidden" name="bindingName" value="${escapeHtml(binding.name)}">` : ""}
    ${binding?.value ? `<input type="hidden" name="bindingValue" value="${escapeHtml(binding.value)}">` : ""}
    ${hiddenDetails}
    <div class="actions">
      <button type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
      <button type="submit" name="decision" value="approve" class="primary">允许</button>
    </div>
  </form>
</main>
</body>
</html>`;
}

function consentResponse(details, handle, errorMessage, extraHeaders, status = 200, binding) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(renderConsentPage(details, handle, errorMessage, binding), { status, headers });
}

async function handleAuthorize(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  const origin = new URL(request.url).origin;

  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method Not Allowed\n", {
      status: 405,
      headers: { Allow: "GET, POST" },
    });
  }

  if (env.PUBLIC_ORIGIN && origin !== env.PUBLIC_ORIGIN) {
    return new Response("Forbidden\n", { status: 403 });
  }

  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      const binding = parseSetCookie(consent.headers.get("Set-Cookie"));
      return consentResponse(details, consent.handle, "", consent.headers, 200, binding);
    }

    // POST: approve or deny the consent form posted by the browser.
    if (request.headers.get("Origin") && request.headers.get("Origin") !== origin) {
      return new Response("Forbidden\n", { status: 403 });
    }
    const form = await request.formData();
    const handle = String(form.get("handle") || "");
    const decision = String(form.get("decision") || "deny");
    const binding = {
      name: String(form.get("bindingName") || ""),
      value: String(form.get("bindingValue") || ""),
    };
    const consentRequest = withConsentCookie(request, binding);

    if (decision !== "approve") {
      const denied = await oauth.denyConsent(consentRequest, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const password = String(form.get("password") || "");
    if (!(await verifyAdminPassword(password, env.ADMIN_PASSWORD))) {
      // Do not consume the handle on a wrong password: re-render the form so
      // the user can retry (it expires after a few minutes and is bound to
      // this browser by the consent cookie).
      const details = {
        clientName: String(form.get("clientName") || ""),
        clientDomain: String(form.get("clientDomain") || ""),
        redirectHost: String(form.get("redirectHost") || ""),
        redirectIsLoopback: form.get("redirectIsLoopback") === "1",
        scope: form.getAll("scope").map(String),
      };
      return consentResponse(details, handle, "管理员密码不正确，请重试。", new Headers(), 401, binding);
    }

    const approved = await oauth.approveConsent(consentRequest, handle, { scope: [OAUTH_SCOPE] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: {},
      scope: [OAUTH_SCOPE],
      props: { userId: "owner" },
      revokeExistingGrants: false,
    });
    // RFC 9207: our metadata advertises authorization_response_iss_parameter_supported,
    // so every authorization response (including the code redirect) must carry iss.
    const redirectUrl = new URL(redirectTo);
    if (!redirectUrl.searchParams.has("iss")) {
      redirectUrl.searchParams.set("iss", origin);
    }
    approved.headers.set("Location", redirectUrl.href);
    approved.headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      const redirectUrl = new URL(error.redirectTo);
      if (!redirectUrl.searchParams.has("iss")) {
        redirectUrl.searchParams.set("iss", origin);
      }
      return Response.redirect(redirectUrl.href, 302);
    }
    if (error instanceof AuthorizationError) {
      return new Response(escapeHtml(error.description || "授权请求无效"), {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (error instanceof CimdFetchError) {
      console.error("[oauth] CIMD fetch failed:", error.reason, error.metadataUrl, error.detail);
      return new Response("无法验证客户端元数据，请稍后重试。", {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Worker entry: build/cache one OAuthProvider per origin (workers.dev or custom domain)
// ---------------------------------------------------------------------------

const providers = new Map();

function getOAuthProvider(origin) {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider({
      apiRoute: MCP_PATH,
      apiHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: [OAUTH_SCOPE],
      requiredScopes: [OAUTH_SCOPE],
      resourceMetadata: {
        resource: `${origin}${MCP_PATH}`,
        authorization_servers: [origin],
        resource_name: "Gitee MCP",
      },
      // Lets ChatGPT use its Client ID Metadata Document; requires the
      // `global_fetch_strictly_public` compatibility flag in wrangler.jsonc.
      clientIdMetadataDocumentEnabled: true,
      onError: ({ status, code, description }) => {
        console.warn(`[oauth] ${status} ${code}: ${description}`);
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    return getOAuthProvider(url.origin).fetch(request, env, ctx);
  },
};
