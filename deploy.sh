#!/usr/bin/env bash

# 本地部署脚本（参考 cloudflare-vlees-proxy 的 config.toml 工作流）
#
# 用法:
#   cp config.toml.example config.toml   # 首次使用
#   ./deploy.sh
#
# 说明:
#   - 从 config.toml 读取 Cloudflare 账号 / API Token / Gitee PAT / 管理员密码
#   - 使用当前 git 分支的 wrangler.jsonc 部署纯 Worker（不需要 Docker / 容器）
#   - 只需要 Node.js 20+ 和网络；Workers 免费计划即可部署
#   - 等价于手动执行: npx wrangler deploy + wrangler secret put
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

echo "1/3 部署 Worker（纯 JS，无需 Docker）..."
npx wrangler deploy

echo "2/3 写入 Secrets..."
printf '%s' "$GITEE_TOKEN" | npx wrangler secret put GITEE_ACCESS_TOKEN
printf '%s' "$ADMIN_PASSWORD" | npx wrangler secret put ADMIN_PASSWORD

echo "3/3 完成。"
echo "Worker 已部署，Secrets 已生效，无需再次部署。"
echo "访问 https://gitee-mcp.<你的子域>.workers.dev/healthz 验证。"
