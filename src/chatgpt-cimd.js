// Public CIMD client metadata and JWKS for ChatGPT, fetched from
// https://chatgpt.com/oauth/client.json and https://chatgpt.com/oauth/jwks.json.
//
// Cloudflare Workers' outbound fetch to chatgpt.com returns HTTP 403 on some
// networks, so these validated public documents are used as offline fallbacks.
export const CHATGPT_CIMD_URL = "https://chatgpt.com/oauth/client.json";
export const CHATGPT_JWKS_URL = "https://chatgpt.com/oauth/jwks.json";

export const CHATGPT_CIMD_FALLBACK = JSON.stringify({
  client_id: CHATGPT_CIMD_URL,
  client_uri: "https://chatgpt.com/",
  client_ip_ranges_uri: "https://openai.com/chatgpt-connectors-oauth.json",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  client_name: "ChatGPT",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  token_endpoint_auth_signing_alg: "RS256",
  jwks_uri: CHATGPT_JWKS_URL,
});

export const CHATGPT_JWKS_FALLBACK = JSON.stringify({
  keys: [
    {
      kty: "RSA",
      kid: "cimd-20260428030119",
      use: "sig",
      alg: "RS256",
      n: "y09nMyYX6LhSgS3YmbLOZrFoR8SffxG0kM5gQ5PKpHVMzbAu__-7rf0_Q_pwhVa9vxJzv3cRkGnXKNWKOHDdEXp8YFPVUql4NcDjDdS_0w0uos8gazoa7Td47qVquxOsG3861l8oKEh-E4r5C_6w6Sx0Rl2WEEs2-dmvn3fwH9PkLCQOo4tsNAEnrW_ge2vQE-pFo-kJp5QRRiX2w0YvaMFtIfEvNbdPSJ3xd7NbGrvRt279HrxgDLGUvpbeWrCsp3D7HdR2QZn-9MZp7CHPlMGtFgN9aIB4Guf7qYlRiC3Ja0ZI22jSMct6xrI-90XX4AK2FhiWmYOmjV_2d3vEVw",
      e: "AQAB",
    },
  ],
});
