# 部署到 Cloudflare（Worker + Container + OAuth 2.1）

本目录的 `deploy` 分支在保留 `oschina/mcp-gitee` 全部 Go 实现的前提下，增加了 Cloudflare 部署外壳。`master` 分支保持上游干净状态，所有部署相关改动只在 `deploy` 分支。

## 架构

```
ChatGPT / Codex / Claude / Cursor
        │  HTTPS + OAuth 2.1 access token
        ▼
Cloudflare Worker  (src/index.js)
  ├─ OAuth 授权服务器 + 资源服务器  (@cloudflare/workers-oauth-provider)
  │    ├─ /.well-known/oauth-protected-resource/mcp
  │    ├─ /.well-known/oauth-authorization-server
  │    ├─ /register (DCR)  /oauth/token  /authorize
  │    └─ /authorize 页面由 ADMIN_PASSWORD 保护
  └─ /mcp  ──►  GiteeMCPContainer (Durable Object)
                    │  启动容器、等待就绪、剥离 Authorization 头
                    ▼
              Container: Go mcp-gitee --transport=http --address=0.0.0.0:8080
                    │  GITEE_ACCESS_TOKEN 来自 Cloudflare Secret
                    ▼
                https://gitee.com/api/v5
```

新增 / 修改的文件：

| 文件 | 作用 |
|---|---|
| `Dockerfile` | 改用 `golang:1.25.4-bookworm` 构建（匹配 `go.mod`），暴露 HTTP 传输并监听 `0.0.0.0:8080` |
| `.dockerignore` | 避免把 `.git`、`node_modules`、密钥文件等打进构建上下文 |
| `src/index.js` | Worker 入口：OAuth 2.1 授权/资源服务 + 授权确认页 + 容器 Durable Object |
| `wrangler.jsonc` | Worker、Container、Durable Object、`OAUTH_KV`、默认只读工具白名单 |
| `package.json` / `package-lock.json` | `@cloudflare/workers-oauth-provider`、`wrangler` |
| `deploy.sh` / `config.toml.example` | 本地一键部署脚本（沿用 vlees 的 `config.toml` 工作流，需要本机 Docker） |
| `DEPLOY_CLOUDFLARE.md` | 本文档 |

## 前提条件

1. **Cloudflare 账号需要 Workers Paid 套餐（$5/月）**。Cloudflare Containers 在 Free 套餐不可用，Free 账号部署容器会失败。
2. 一个 Gitee 个人访问令牌（PAT）：<https://gitee.com/profile/personal_access_tokens>。第一版默认只开放只读工具，令牌只勾选读取仓库/Issue/PR/通知等权限即可。
3. 设置一个足够强的 `ADMIN_PASSWORD`（建议 16 位以上随机字符串，如 `openssl rand -base64 24`）。

不需要把任何密钥写进仓库。仓库里已经加入 `.gitignore`：`.dev.vars`、`.env`、`config.toml`、`.wrangler/`、`node_modules/`、`dist/` 都不会提交。

## 方式 A：GitHub → Workers Builds（推荐，不需要本地 Docker）

`deploy` 分支已推送到 `git@github.com:chatterzhao/mcp-gitee.git`。Cloudflare 会在云端构建 Dockerfile 镜像并部署，本机无需安装 Docker。

1. 打开 <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → 连接 Git 仓库（Workers Builds）→ 授权并选择 `chatterzhao/mcp-gitee`。
2. 配置：
   - 项目 / Worker 名称：`gitee-mcp`（与 `wrangler.jsonc` 的 `name` 一致）
   - Production branch：`deploy`
   - Root directory：`/`
   - Build command：留空即可（Workers Builds 会按 `package.json` / `package-lock.json` 自动安装依赖；如页面要求必填，可填 `npm ci`）
   - Deploy command：`npx wrangler deploy`
   - 非生产分支构建：关闭
3. 保存并等待首次构建。Wrangler 会自动创建并绑定 `OAUTH_KV`（无需手工创建，也不需要在仓库里填写 KV id）。
4. 打开这个 Worker → **Settings** → **Variables and Secrets** → **Add**，添加两个 **Secret**：
   - `GITEE_ACCESS_TOKEN`：你的 Gitee PAT
   - `ADMIN_PASSWORD`：授权确认页的登录密码
5. 添加 Secret 后按页面提示保存/重新部署一次（或点 **Deploy** 重新构建），让 Worker 读取到新 Secret。
6. 部署地址类似：`https://gitee-mcp.<你的 workers 子域>.workers.dev`（可在 Settings → Domains & Routes 查看）。MCP 端点就是该地址加 `/mcp`。

> 首次部署完成后，Cloudflare 可能需要几分钟把容器镜像和实例准备好；期间 Worker 已可访问，但调用 `/mcp` 可能短暂报错，属于正常现象。

## 方式 B：本地 wrangler / `deploy.sh`（需要本机 Docker）

沿用 vlees 项目的 `config.toml` 工作流（`config.toml` 已在 `.gitignore` 中）：

```bash
cd mcp-gitee                  # 当前位于 deploy 分支
cp config.toml.example config.toml
# 编辑 config.toml，填写 account_id / api_token / access_token / admin_password
./deploy.sh
```

`deploy.sh` 会：读取 `config.toml` → 检查 Docker → `npx wrangler deploy`（构建并推送容器镜像）→ 用 `wrangler secret put` 写入 `GITEE_ACCESS_TOKEN` 和 `ADMIN_PASSWORD`（不会回显密钥）。首次写入 Secrets 后再执行一次 `./deploy.sh` 或重新部署即可。

也可以手动执行等价命令：

```bash
npm ci
npx wrangler login            # 或 export CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
npx wrangler deploy
npx wrangler secret put GITEE_ACCESS_TOKEN
npx wrangler secret put ADMIN_PASSWORD
```

> `wrangler deploy` 会调用本机 Docker 构建 `Dockerfile`；没有 Docker 时请用方式 A（Workers Builds 在云端构建）。

## 部署后验证

```bash
BASE="https://gitee-mcp.<你的 workers 子域>.workers.dev"

# 1) 存活
curl -sS "$BASE/healthz"                         # 期望: ok

# 2) 受保护资源元数据
curl -sS "$BASE/.well-known/oauth-protected-resource/mcp"
# 期望包含 "resource":"$BASE/mcp"、"scopes_supported":["mcp"]

# 3) 授权服务器元数据（应包含 client_id_metadata_document_supported: true）
curl -sS "$BASE/.well-known/oauth-authorization-server"

# 4) 未认证访问 /mcp 必须返回 401 + WWW-Authenticate
curl -sS -i -X POST "$BASE/mcp" -H 'content-type: application/json' -d '{}' | head -12
# 期望: HTTP/1.1 401 Unauthorized
#       WWW-Authenticate: Bearer realm="OAuth", resource_metadata="$BASE/.well-known/oauth-protected-resource/mcp", scope="mcp"
```

## 接入客户端

### ChatGPT

1. 设置 → 连接器（或插件）→ 添加自定义 MCP 服务器。
2. URL 填 `https://gitee-mcp.<你的 workers 子域>.workers.dev/mcp`。
3. 身份验证选 **OAuth**（由 `.well-known` 自动发现，无需填 OAuth 客户端信息）。
4. 点击授权后会打开本服务的 `/authorize` 页面，输入 `ADMIN_PASSWORD` → **允许**。
5. 返回 ChatGPT 后应能看到工具列表（第一版为只读工具）。

### Codex CLI

```bash
codex mcp add gitee --url https://gitee-mcp.<你的 workers 子域>.workers.dev/mcp
codex mcp login gitee    # 浏览器会打开 /authorize，输入 ADMIN_PASSWORD 完成授权
```

### 其他 MCP 客户端（Claude、Cursor 等）

客户端支持 OAuth 时直接填上面的 URL（`/mcp`）。不支持 OAuth 的客户端本服务不提供静态 Bearer 入口，避免把 Gitee 权限暴露成长期明文 token。

## 安全设计

- **两套凭据严格分离**：客户端带来的 `Authorization: Bearer <OAuth access token>` 在 Worker/DO 内被剥离，绝不会被转发进容器当作 Gitee PAT；容器只使用 Cloudflare Secret `GITEE_ACCESS_TOKEN`。
- **访问保护**：`/mcp` 只能通过本项目签发的 OAuth access token 访问（1 小时有效 + 30 天 refresh token）；`/authorize` 的「允许」动作必须输入 `ADMIN_PASSWORD`（恒定时间比较，长度不足 8 位时直接拒绝）。
- **授权页防伪**：使用库自带的 `beginConsent` / `approveConsent` / `denyConsent`（浏览器绑定 Cookie、一次性 handle），页面带 CSP、禁止 iframe、所有客户端字段都做 HTML 转义。
- **默认只读**：`wrangler.jsonc` 的 `vars.ENABLED_TOOLSETS` 限定只开放只读工具；同时 Worker 会删除客户端自带的 `X-MCP-Enabled-Tools` / `X-MCP-Disabled-Tools` 请求头，防止按请求绕过白名单。
- **密钥不落库**：`GITEE_ACCESS_TOKEN`、`ADMIN_PASSWORD` 只保存在 Cloudflare Secret，仓库内无任何真实密钥。
- **CIMD**：开启 `client_id_metadata_document_supported`，ChatGPT 会用其 Client ID 元数据文档作为 `client_id`，无需动态注册。

## 开放写工具（可选）

第一版只读白名单在 `wrangler.jsonc`：

```jsonc
"vars": {
  "ENABLED_TOOLSETS": "list_user_repos,get_file_content,..."
}
```

如需开放写操作（会创建 Issue、评论、合并 PR 等），把对应工具名加进 `ENABLED_TOOLSETS`，或删除该变量改为全量开放；同时确认 Gitee PAT 有相应权限。全部工具名见 `README.md` 的 Available Tools 表，写工具包括：`create_repo`、`create_release`、`fork_repository`、`create_pull`、`update_pull`、`merge_pull`、`manage_pull_review`、`create_comment`、`create_issue`、`update_issue`。修改后重新部署即可。

## 自定义域名

在 Worker → Settings → Domains & Routes 添加 Custom Domain 即可。Worker 会按请求的 origin 动态生成 OAuth issuer / resource / 回调元数据，所以 workers.dev 和自定义域名都能工作。切换域名后，客户端需要重新走一次 OAuth 授权（旧 token 绑定旧 resource）。

## 排查

| 现象 | 处理 |
|---|---|
| 部署报 Containers 不可用 / 需要升级套餐 | 升级到 Workers Paid（$5/月） |
| 部署成功但 `/mcp` 调用报容器错误 | 首次部署等待几分钟让容器完成 provisioning；再看 Containers 面板 / `npx wrangler tail` 日志 |
| 容器启动立即失败 | 检查 Secrets 是否已设置 `GITEE_ACCESS_TOKEN`；`wrangler tail` 里会看到 `GITEE_ACCESS_TOKEN secret is not configured` |
| ChatGPT 授权失败 | 依次确认 `/healthz`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server` 公网可达且为 HTTPS；`/mcp` 无 token 返回 401 且带 `WWW-Authenticate`；用 `npx wrangler tail` 查看 `[oauth]` 日志 |
| 提示密码错误 | 确认 Dashboard 里的 `ADMIN_PASSWORD` 已保存并重新部署；密码长度需 ≥ 8 |
| 本地 `wrangler deploy` 报找不到 Docker | 用方式 A（Workers Builds）在云端构建镜像 |
| Gitee API 报 401/权限不足 | 检查 `GITEE_ACCESS_TOKEN` 是否有效、是否有对应仓库/Issue/PR 权限；只读工具需要读取权限 |

## 不用 Paid 套餐的替代思路

如果暂时不升级 Workers Paid，无法使用 Cloudflare Containers，可以：

1. 把 Go 服务部署到任意支持 Docker 的平台（VPS、Fly.io、Render、Koyeb 等），再把本 Worker 的 `GiteeMCPContainer` 转发目标改为该上游 HTTPS URL —— OAuth、授权页、只读白名单等代码都可以复用；
2. 或把 Gitee MCP 的只读工具用纯 Worker（JS）重写，完全不依赖容器，但这会脱离上游 Go 实现，工作量大得多。

## 本地自测（可选，无需 Docker）

`.wrangler/test/`（gitignored）里有一套用 stub Durable Object 跑通的 OAuth 全流程测试（DCR → `/authorize` 密码校验 → PKCE 换 token → 带 token 访问 `/mcp` → refresh）。启动 `wrangler dev --config .wrangler/test/wrangler.jsonc --port 8799` 后运行 `node .wrangler/test/oauth-flow.test.mjs` 即可复现。
