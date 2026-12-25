// Public CIMD client metadata for ChatGPT, fetched from
// https://chatgpt.com/oauth/client.json.
//
// Cloudflare Workers' outbound fetch to chatgpt.com returns HTTP 403 on some
// networks, so this validated copy is used as an offline fallback. Only the
// "none" public-client auth method is advertised (PKCE), so no JWKS fetching
// or key rotation handling is required.
export const CHATGPT_CIMD_URL = "https://chatgpt.com/oauth/client.json";

export const CHATGPT_CIMD_FALLBACK = JSON.stringify({
  client_id: CHATGPT_CIMD_URL,
  client_uri: "https://chatgpt.com/",
  client_ip_ranges_uri: "https://openai.com/chatgpt-connectors-oauth.json",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  client_name: "ChatGPT",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_method: "none",
  token_endpoint_auth_methods_supported: ["none"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
});
