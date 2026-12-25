/**
 * Cloudflare Worker front door for oschina/mcp-gitee.
 *
 *   ChatGPT / Codex / MCP client
 *        │  HTTPS  (OAuth 2.1 access token)
 *        ▼
 *   Worker (this file)
 *        ├─ OAuth authorization + resource server (workers-oauth-provider)
 *        ├─ /authorize consent page, gated by ADMIN_PASSWORD
 *        └─ /mcp  ──►  GiteeMCPContainer Durable Object  ──►  Go mcp-gitee (:8080, Streamable HTTP)
 *
 * Secrets (set in Cloudflare dashboard or with `wrangler secret put`):
 *   - GITEE_ACCESS_TOKEN : Gitee personal access token used by the container
 *   - ADMIN_PASSWORD     : password protecting the /authorize consent page
 *
 * Vars (wrangler.jsonc):
 *   - ENABLED_TOOLSETS / DISABLED_TOOLSETS / GITEE_API_BASE : forwarded to container
 */
import { DurableObject } from "cloudflare:workers";
import { OAuthProvider, AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";

const MCP_PATH = "/mcp";
const CONTAINER_PORT = 8080;
const CONTAINER_INSTANCE = "singleton";
const CONTAINER_INACTIVITY_TIMEOUT_MS = 2 * 60 * 1000;
const OAUTH_SCOPE = "mcp";

// ---------------------------------------------------------------------------
// Container Durable Object
// ---------------------------------------------------------------------------

export class GiteeMCPContainer extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.starting = undefined;
    this.monitoring = undefined;

    // Restore the inactivity timeout and exit monitoring after a DO restart.
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() =>
        ctx.container.setInactivityTimeout(CONTAINER_INACTIVITY_TIMEOUT_MS),
      );
      this.observeExit();
    }
  }

  async fetch(request) {
    // Share startup across concurrent requests, including after a failed attempt.
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);

    // The incoming Authorization header is the Worker's own OAuth access token,
    // NOT a Gitee PAT. The Go server would treat it as a Gitee token, so strip
    // it and let the container use its GITEE_ACCESS_TOKEN environment variable.
    forwarded.headers.delete("authorization");
    forwarded.headers.delete("host");

    // Global ENABLED_TOOLSETS is the authority; do not let a caller widen the
    // tool list with per-request filtering headers.
    forwarded.headers.delete("x-mcp-enabled-tools");
    forwarded.headers.delete("x-mcp-disabled-tools");

    return this.ctx.container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;

    if (!container.running) {
      const token = this.env.GITEE_ACCESS_TOKEN;
      if (typeof token !== "string" || token.trim() === "") {
        throw new Error("GITEE_ACCESS_TOKEN secret is not configured on the Worker");
      }

      const env = { GITEE_ACCESS_TOKEN: token };
      for (const key of ["GITEE_API_BASE", "ENABLED_TOOLSETS", "DISABLED_TOOLSETS"]) {
        const value = this.env[key];
        if (typeof value === "string" && value.trim() !== "") {
          env[key] = value;
        }
      }

      container.start({
        image: container.images.base,
        instance: "lite",
        // The Go process must reach https://gitee.com/api/v5.
        enableInternet: true,
        env,
      });
    }

    this.observeExit();
    await container.setInactivityTimeout(CONTAINER_INACTIVITY_TIMEOUT_MS);

    // start() returns before the HTTP server is ready. Any HTTP response from
    // the Go server (even 400/404/405) proves it is listening.
    const port = container.getTcpPort(CONTAINER_PORT);
    let lastError;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch(`http://container${MCP_PATH}`, {
          method: "GET",
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        return;
      } catch (error) {
        lastError = error;
      }
      await scheduler.wait(200);
    }

    throw new Error(`Container did not become ready on port ${CONTAINER_PORT}`, {
      cause: lastError,
    });
  }

  observeExit() {
    if (this.monitoring) return;
    this.monitoring = this.ctx
      .container.monitor()
      .then(() => console.log("Gitee MCP container exited"))
      .catch((error) => console.error("Gitee MCP container failed:", error))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

// ---------------------------------------------------------------------------
// OAuth-protected MCP API handler
// ---------------------------------------------------------------------------

const apiHandler = {
  async fetch(request, env) {
    // Reached only after OAuthProvider validated a bearer access token.
    return env.GITEE_MCP.getByName(CONTAINER_INSTANCE).fetch(request);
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

function renderConsentPage(details, handle, errorMessage) {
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

function consentResponse(details, handle, errorMessage, extraHeaders, status = 200) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(renderConsentPage(details, handle, errorMessage), { status, headers });
}

async function handleAuthorize(request, env) {
  const oauth = env.OAUTH_PROVIDER;

  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method Not Allowed\n", {
      status: 405,
      headers: { Allow: "GET, POST" },
    });
  }

  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return consentResponse(details, consent.handle, "", consent.headers);
    }

    // POST: approve or deny the consent form posted by the browser.
    const form = await request.formData();
    const handle = String(form.get("handle") || "");
    const decision = String(form.get("decision") || "deny");

    if (decision !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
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
      return consentResponse(details, handle, "管理员密码不正确，请重试。", new Headers(), 401);
    }

    const approved = await oauth.approveConsent(request, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "owner",
      metadata: {},
      scope: approved.request.scope,
      props: { userId: "owner" },
    });

    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return new Response(escapeHtml(error.description || "授权请求无效"), {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (error instanceof CimdFetchError) {
      console.error("Failed to fetch client metadata:", error);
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
      clientRegistrationEndpoint: "/register",
      scopesSupported: [OAUTH_SCOPE, "offline_access"],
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
    const origin = new URL(request.url).origin;
    return getOAuthProvider(origin).fetch(request, env, ctx);
  },
};
