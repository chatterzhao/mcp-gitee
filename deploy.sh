#!/usr/bin/env bash

# 本地部署脚本（参考 cloudflare-vlees-proxy 的 config.toml 工作流）
#
# 用法:
#   cp config.toml.example config.toml   # 首次使用
#   ./deploy.sh
#
# 说明:
#   - 从 config.toml 读取 Cloudflare 账号 / API Token / Gitee PAT / 管理员密码
#   - 若配置 [domain].custom_domain，自动绑定 Cloudflare Custom Domain（含 DNS 与证书）
#   - 使用当前 git 分支的 wrangler.jsonc 部署纯 Worker（不需要 Docker / 容器）
#   - 只需要 Node.js 20+ 和网络；Workers 免费计划即可部署
#   - 等价于手动执行: npx wrangler deploy + wrangler secret put + Custom Domain 绑定
#
# 注意: 本脚本不会打印任何密钥内容（不 echo token/password）。

set -euo pipefail

cd "$(dirname "$0")"

CONFIG_FILE="${CONFIG_FILE:-config.toml}"

if [ ! -f "$CONFIG_FILE" ]; then
  echo "缺少配置文件: $CONFIG_FILE"
  echo "请先执行: cp config.toml.example config.toml，并填写真实值"
  exit 1
fi

read_toml_value() {
  local section="$1"
  local key="$2"
  awk -F'=' -v section="$section" -v key="$key" '
    BEGIN {
      in_section = 0
      target = "[" section "]"
    }
    /^[[:space:]]*\[/ {
      in_section = ($0 == target)
      next
    }
    in_section && $1 ~ "^[[:space:]]*" key "[[:space:]]*$" {
      value = substr($0, index($0, "=") + 1)
      sub(/^[[:space:]]*/, "", value)
      sub(/[[:space:]]*#.*$/, "", value)
      gsub(/^"/, "", value)
      gsub(/".*$/, "", value)
      print value
      exit
    }
  ' "$CONFIG_FILE"
}

ACCOUNT_ID="$(read_toml_value cloudflare account_id)"
API_TOKEN="$(read_toml_value cloudflare api_token)"
GITEE_TOKEN="$(read_toml_value gitee access_token)"
ADMIN_PASSWORD="$(read_toml_value auth admin_password)"
CUSTOM_DOMAIN="$(read_toml_value domain custom_domain)"
ZONE_NAME="$(read_toml_value domain zone_name)"

if [ -z "$CUSTOM_DOMAIN" ] && [ -n "$ZONE_NAME" ]; then
  echo "配置提示: 已填写 [domain].zone_name，但未填写 [domain].custom_domain，跳过域名绑定"
fi

cf_api() {
  local method="$1" endpoint="$2" data="${3:-}"
  local response
  if [ -n "$data" ]; then
    response="$(curl -sS -X "$method" "https://api.cloudflare.com/client/v4$endpoint" \
      -H "Authorization: Bearer $API_TOKEN" \
      -H "Content-Type: application/json" \
      --data "$data")"
  else
    response="$(curl -sS -X "$method" "https://api.cloudflare.com/client/v4$endpoint" \
      -H "Authorization: Bearer $API_TOKEN")"
  fi
  node -e '
    let raw = "";
    process.stdin.on("data", chunk => { raw += chunk; });
    process.stdin.on("end", () => {
      let json;
      try { json = JSON.parse(raw); }
      catch { console.error("Cloudflare API 返回非 JSON: " + raw.slice(0, 300)); process.exit(1); }
      if (!json.success) {
        const err = (json.errors || [{}])[0];
        console.error("Cloudflare API 错误: " + (err.message || "未知错误") +
          (err.code !== undefined ? " [code: " + err.code + "]" : ""));
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(json.result));
    });
  ' <<< "$response"
}

json_eval() {
  local expr="$1"
  shift
  node -e '
    const value = Function("data", "extra", "return (" + process.argv[1] + ")")(
      JSON.parse(require("fs").readFileSync(0, "utf8")), process.argv.slice(2));
    console.log(value == null ? "" : (typeof value === "object" ? JSON.stringify(value) : String(value)));
  ' "$expr" "$@"
}

read_worker_name() {
  node -e '
    const text = require("fs").readFileSync("wrangler.jsonc", "utf8");
    const match = text.match(/"name"\s*:\s*"([^"]+)"/);
    if (!match) { console.error("无法从 wrangler.jsonc 读取 Worker 名称"); process.exit(1); }
    console.log(match[1]);
  '
}

sync_custom_domain() {
  local worker_name="$1"
  echo "3/4 绑定自定义域名（Custom Domain）..."

  local payload result domain_id cert_id
  payload="$(printf '{"hostname":"%s","service":"%s","enabled":true' \
    "$CUSTOM_DOMAIN" "$worker_name")"
  if [ -n "$ZONE_NAME" ]; then
    payload="$(printf '%s,"zone_name":"%s"' "$payload" "$ZONE_NAME")"
  fi
  payload="$payload}"

  result="$(cf_api PUT "/accounts/$ACCOUNT_ID/workers/domains" "$payload")"
  domain_id="$(printf '%s' "$result" | json_eval 'data.id')"
  cert_id="$(printf '%s' "$result" | json_eval 'data.cert_id')"
  echo "  OK: 自定义域名已绑定: $CUSTOM_DOMAIN → $worker_name"

  if [ -z "$cert_id" ]; then
    echo "  TLS 证书签发中，等待最多 60 秒..."
    for _ in $(seq 1 12); do
      sleep 5
      cert_id="$(cf_api GET "/accounts/$ACCOUNT_ID/workers/domains/$domain_id" | json_eval 'data.cert_id')"
      [ -n "$cert_id" ] && break
    done
  fi
  if [ -n "$cert_id" ]; then
    echo "  OK: TLS 证书已就绪"
  else
    echo "  警告: TLS 证书尚未签发完成，请稍后重试访问"
  fi
  echo "  访问地址: https://$CUSTOM_DOMAIN/healthz  |  MCP: https://$CUSTOM_DOMAIN/mcp"
}

[ -n "$ACCOUNT_ID" ] && [ "$ACCOUNT_ID" != "your-account-id" ] || {
  echo "配置缺失: [cloudflare].account_id"; exit 1; }
[ -n "$API_TOKEN" ] && [ "$API_TOKEN" != "your-cloudflare-api-token" ] || {
  echo "配置缺失: [cloudflare].api_token"; exit 1; }
[ -n "$GITEE_TOKEN" ] && [ "$GITEE_TOKEN" != "your-gitee-personal-access-token" ] || {
  echo "配置缺失: [gitee].access_token"; exit 1; }
[ -n "$ADMIN_PASSWORD" ] && [ "$ADMIN_PASSWORD" != "use-a-long-random-password" ] || {
  echo "配置缺失: [auth].admin_password"; exit 1; }
[ "${#ADMIN_PASSWORD}" -ge 8 ] || {
  echo "[auth].admin_password 至少需要 8 位（建议 16 位以上随机字符串）"; exit 1; }

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js（需要 Node 20+ 来运行 wrangler）"; exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "未检测到 npm（需要随 Node.js 一起安装）"; exit 1
fi

export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID"
export CLOUDFLARE_API_TOKEN="$API_TOKEN"
export WRANGLER_SEND_METRICS=false

if [ ! -d node_modules ]; then
  echo "安装依赖 (npm ci)..."
  npm ci
fi

if [ -n "$CUSTOM_DOMAIN" ]; then
  echo "1/4 部署 Worker（纯 JS，无需 Docker）..."
else
  echo "1/3 部署 Worker（纯 JS，无需 Docker）..."
fi
npx wrangler deploy

if [ -n "$CUSTOM_DOMAIN" ]; then
  echo "2/4 写入 Secrets..."
else
  echo "2/3 写入 Secrets..."
fi
printf '%s' "$GITEE_TOKEN" | npx wrangler secret put GITEE_ACCESS_TOKEN
printf '%s' "$ADMIN_PASSWORD" | npx wrangler secret put ADMIN_PASSWORD
if [ -n "$CUSTOM_DOMAIN" ]; then
  printf 'https://%s' "$CUSTOM_DOMAIN" | npx wrangler secret put PUBLIC_ORIGIN
fi

if [ -n "$CUSTOM_DOMAIN" ]; then
  sync_custom_domain "$(read_worker_name)"
  echo "4/4 完成。"
else
  echo "3/3 完成。"
fi
echo "Worker 已部署，Secrets 已生效，无需再次部署。"
if [ -z "$CUSTOM_DOMAIN" ]; then
  echo "访问 https://gitee-mcp.<你的子域>.workers.dev/healthz 验证。"
fi
