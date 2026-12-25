# 部署到 Cloudflare（纯 Worker + OAuth 2.1，不需要 Containers / Docker）

本目录的 `deploy` 分支把 `oschina/mcp-gitee` 的 MCP 服务**用纯 JavaScript 重写进了 Cloudflare Worker**，部署后是一个单独 Worker，不需要 Cloudflare Containers、不需要 Docker、不需要 Workers Paid 套餐，**Workers Free 免费计划即可运行**（参考 vlees 项目的部署形态）。`master` 分支保持上游原样，所有部署改动只在 `deploy` 分支。

上游 Go 代码（`main.go`、`operations/`、`Dockerfile` 等）保持不动；`Dockerfile` 仍可用于自建服务器/其他平台托管，但 Cloudflare 部署流程完全不再使用它。

## 架构

```
ChatGPT / Codex / Claude / Cursor
        │  HTTPS + OAuth 2.1 access token
        ▼
Cloudflare Worker  (src/index.js)
  ├─ OAuth 授权服务器 + 资源服务器  (@cloudflare/workers-oauth-provider)
  │    ├─ /.well-known/oauth-protected-resource/mcp
  │    ├─ /.well-known/oauth-authorization-server
  │    ├─ /oauth/register (DCR)  /oauth/token  /authorize
  │    └─ /authorize 页面由 ADMIN_PASSWORD 保护
  └─ /mcp  (src/mcp.js: 无状态 Streamable HTTP MCP 服务)
        └─ src/tools.js: 25 个 Gitee MCP 工具（与原 Go 实现一一对应）
              └─ src/gitee.js: fetch https://gitee.com/api/v5
                    Authorization: Bearer ${GITEE_ACCESS_TOKEN} (Cloudflare Secret)
```

- Worker 运行时只跑 JS，Go 二进制不能直接运行，所以这里把 25 个工具（都是 Gitee REST API 的薄封装）按原实现的参数 schema、接口路径、请求方法、错误信息逐一对齐移植到了 JS。
- MCP 协议部分是无状态的（只支持 `POST /mcp` 的 JSON-RPC：`initialize`、`ping`、`tools/list`、`tools/call`；`GET`/`DELETE /mcp` 返回 405），与上游 `--transport=http` 的 `WithStateLess(true)` 一致，也符合 Streamable HTTP 规范。
- 响应内容直接返回 Gitee API 的 JSON（`get_file_content` 会把 base64 的 `content` 解码成文本，和上游一致），不再经过 Go struct 二次序列化，字段只会更全不会更少。

新增 / 修改的文件：

| 文件 | 作用 |
|---|---|
| `src/index.js` | Worker 入口：OAuth 2.1 授权/资源服务 + 授权确认页 + 路由 |
| `src/mcp.js` | 无状态 MCP Streamable HTTP（JSON-RPC 2.0）处理器、工具白名单过滤、错误转 `isError` |
| `src/tools.js` | 25 个工具定义（JSON Schema + handler），对应上游 `operations/**` |
| `src/gitee.js` | Gitee API v5 客户端（Bearer PAT、查询串/JSON body、错误文案、base64 文件解码） |
| `wrangler.jsonc` | Worker、`OAUTH_KV`、默认只读工具白名单（无 containers / durable_objects） |
| `package.json` / `package-lock.json` | `@cloudflare/workers-oauth-provider`、`wrangler` |
| `deploy.sh` / `config.toml.example` | 本地一键部署脚本（沿用 vlees 的 `config.toml` 工作流，仅需 Node.js，不需要 Docker） |
| `DEPLOY_CLOUDFLARE.md` | 本文档 |

与上游 Go 实现的已知差异（均为修正上游笔误，其余行为一致）：

- `create_issue`：上游 Go 代码拼的是 `/repos/{owner}/issues`（缺少 repo 段），这里用 Gitee 真实端点 `/repos/{owner}/{repo}/issues`。
- `update_issue`：上游拼的是 `/repos/{owner}/issues/{number}`（缺少 repo 段），这里用 Gitee 真实端点 `PATCH /repos/{owner}/{repo}/issues/{number}`。
- `update_issue` 的 schema 按上游共享选项保留了 `title` 为必填（和原实现一致），调用时请一并传入。

## 前提条件

1. **任意 Cloudflare 账号即可**（Free 计划可用，无需 Workers Paid）。Workers 免费额度：每天 10 万次请求、KV 每天 1000 次写/10 万次读，个人 MCP 使用足够。
2. 一个 Gitee 个人访问令牌（PAT）：<https://gitee.com/profile/personal_access_tokens>。第一版默认只开放只读工具，令牌勾选读取仓库/Issue/PR/通知等权限即可。
3. 设置一个足够强的 `ADMIN_PASSWORD`（建议 16 位以上随机字符串，如 `openssl rand -base64 24`）。

不需要把任何密钥写进仓库。`.gitignore` 已包含 `.dev.vars`、`.env`、`config.toml`、`.wrangler/`、`node_modules/`、`dist/`。

## 方式 A：GitHub → Workers Builds（推荐，全程云端，不需要本机装任何工具）

先 fork 本仓库，并切换到 `deploy` 分支。

1. 打开 <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → 连接 Git 仓库（Workers Builds）→ 授权并选择 `<your-owner>/mcp-gitee`。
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

> 纯 Worker 冷启动是毫秒级的，没有容器 provisioning 等待时间，部署完成后即可直接使用。

## 方式 B：本地 wrangler / `deploy.sh`（只需要 Node.js 20+）

沿用 vlees 项目的 `config.toml` 工作流（`config.toml` 已在 `.gitignore` 中）：

```bash
cd mcp-gitee                  # 当前位于 deploy 分支
cp config.toml.example config.toml
# 编辑 config.toml，填写 account_id / api_token / access_token / admin_password
# 如需自定义域名，再填 [domain].custom_domain（及可选 zone_name）
./deploy.sh
```

`deploy.sh` 会：读取 `config.toml` → 检查 Node.js → `npx wrangler deploy` → 用 `wrangler secret put` 写入 `GITEE_ACCESS_TOKEN`、`ADMIN_PASSWORD` 与 `PUBLIC_ORIGIN`（不会回显密钥）→ 若配置了 `[domain]`，绑定 Cloudflare Custom Domain 并等待证书签发。Secrets 立即生效，无需再次部署。

自定义域名自动绑定（沿用 `cloudflare-vlees-proxy` 的 `[domain]` 配置键名，但改用 Cloudflare 官方 Custom Domains API，避免依赖 workers.dev 可达性和手工 DNS/路由）：

```toml
[domain]
custom_domain = "mcp.yourdomain.com"
zone_name = "yourdomain.com"   # 可选
```

域名所在站点需已在 Cloudflare 激活。脚本调用 `PUT /accounts/{account_id}/workers/domains`，Cloudflare 自动创建 DNS 记录并签发 TLS 证书；现有 `Workers Scripts:Edit` 权限已足够，无需额外 DNS / Zone / Routes 权限。脚本同时把 `PUBLIC_ORIGIN` 写入 Worker Secret（`https://<custom_domain>`），Worker 据此校验 `/authorize` 来源；切换域名后客户端需要重新授权。

也可以手动执行等价命令：

```bash
npm ci
npx wrangler login            # 或 export CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID
npx wrangler deploy
npx wrangler secret put GITEE_ACCESS_TOKEN
npx wrangler secret put ADMIN_PASSWORD
```

## 部署后验证

`./deploy.sh` 若配置了 `[domain]`，末尾应打印：

```
OK: 自定义域名已绑定: mcp.example.com → gitee-mcp
OK: TLS 证书已就绪
访问地址: https://mcp.example.com/healthz  |  MCP: https://mcp.example.com/mcp
```

（若证书仍在签发，先等几分钟再测。）然后用实际访问地址验证，自定义域名优先，未配置域名时用 `https://gitee-mcp.<workers 子域>.workers.dev`：

```bash
BASE="https://mcp.example.com"

# 1) 存活与落地页
curl -sS -i "$BASE/healthz"                      # 期望: HTTP 200，正文 ok
curl -sS "$BASE/"                                # 期望: Gitee MCP server 落地页

# 2) 受保护资源元数据
curl -sS "$BASE/.well-known/oauth-protected-resource/mcp"
# 期望: "resource":"https://mcp.example.com/mcp"、"scopes_supported":["mcp:access"]

# 3) 授权服务器元数据（含 registration_endpoint，供客户端走 DCR）
curl -sS "$BASE/.well-known/oauth-authorization-server"
# 期望: "issuer":"https://mcp.example.com"、"authorization_endpoint":".../authorize"

# 4) 未认证访问 /mcp 必须返回 401 + WWW-Authenticate
curl -sS -i -X POST "$BASE/mcp" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -12
# 期望: HTTP 401，WWW-Authenticate: Bearer realm="OAuth", resource_metadata="..."
```

全部通过说明域名、TLS 证书、Worker 和 OAuth 保护已生效。若 IPv6 链路不通而 IPv4 正常，可用 `curl -4` 复核，属本地网络问题而非部署问题。

最后用 MCP 客户端走一次 OAuth 授权（输入 `ADMIN_PASSWORD`），调用 `get_user_info` 能返回 Gitee 用户信息，即证明 `GITEE_ACCESS_TOKEN` 也已生效。

## 接入客户端

部署完成后的 MCP 地址为 `https://mcp.example.com/mcp`（OAuth 2.1 保护，首次连接需输入 `ADMIN_PASSWORD`）。换域名/重新部署时把下面 URL 替换为脚本输出的「访问地址」加 `/mcp`。

### ChatGPT

1. 设置 → 连接器（或插件）→ 添加自定义 MCP 服务器。
2. URL 填 `https://mcp.example.com/mcp`。
3. 身份验证选 **OAuth**（由 `.well-known` 自动发现，无需填 OAuth 客户端信息）。
4. 点击授权后会打开 `/authorize` 页面，输入 `ADMIN_PASSWORD` → **允许**。
5. 返回 ChatGPT 后应能看到工具列表（第一版为 15 个只读工具）。

### Codex CLI

```bash
codex mcp add gitee --url https://mcp.example.com/mcp
codex mcp login gitee    # 浏览器会打开 /authorize，输入 ADMIN_PASSWORD 完成授权
```

### 其他 MCP 客户端（Claude、Cursor 等）

客户端支持 OAuth 时直接填 `https://mcp.example.com/mcp`。不支持 OAuth 的客户端本服务不提供静态 Bearer 入口，避免把 Gitee 权限暴露成长期明文 token。

## 安全设计

- **两套凭据严格分离**：客户端带来的 `Authorization: Bearer <OAuth access token>` 只用于 Worker 侧的 OAuth 校验；调用 Gitee API 时只使用 Cloudflare Secret `GITEE_ACCESS_TOKEN`，OAuth token 永远不会被当成 Gitee PAT。
- **访问保护**：`/mcp` 只能通过本项目签发的 OAuth access token 访问（1 小时有效 + 30 天 refresh token）；`/authorize` 的「允许」动作必须输入 `ADMIN_PASSWORD`（恒定时间比较，长度不足 8 位时直接拒绝）。
- **授权页防伪**：使用库自带的 `beginConsent` / `approveConsent` / `denyConsent`（浏览器绑定 Cookie、一次性 handle），页面带 CSP、禁止 iframe、所有客户端字段都做 HTML 转义。
- **默认只读**：`wrangler.jsonc` 的 `vars.ENABLED_TOOLSETS` 只开放 15 个只读工具；`DISABLED_TOOLSETS` 为备用黑名单。客户端无法通过请求头影响工具列表（白名单只在服务端配置中读取）。
- **密钥不落库**：`GITEE_ACCESS_TOKEN`、`ADMIN_PASSWORD` 只保存在 Cloudflare Secret，仓库内无任何真实密钥；`GITEE_API_BASE` 可在需要时指向兼容 Gitee API v5 的代理。
- **客户端注册**：开启 CIMD（`client_id_metadata_document_supported: true`），同时支持 `/oauth/register` 的 DCR；授权响应带 RFC 9207 `iss` 参数，与元数据 `issuer` 一致。由于 Cloudflare Worker 访问 `chatgpt.com/oauth/client.json` 在某些网络下会返回 403，`src/index.js` 对该公开文档做了 403 回退（见 `src/chatgpt-cimd.js`），避免 ChatGPT 授权时出现「无法验证客户端元数据」。

## 可访问的仓库范围

本服务**没有独立的「允许哪些仓库」配置项**，仓库范围由 Gitee PAT 决定（与官方 `oschina/mcp-gitee`、`api.gitee.com/mcp`、`mcp-gitee-ent` 及 `sumce/OpenaiMCP-Gitee` 一致）：

- 想只开放某几个仓库：在 Gitee 为该 PAT 只授予对应仓库权限，或使用只具备目标仓库权限的账号令牌。
- 想开放账号下全部仓库：PAT 勾选 `projects`（以及 `issues`、`pull_requests`、`notes`、`user_info`）。
- 想限制能调用的操作：用 `wrangler.jsonc` 的 `ENABLED_TOOLSETS` / `DISABLED_TOOLSETS` 做工具级白/黑名单（上游 Go 版还支持每次请求的 `X-MCP-Enabled-Tools` 头；本 Worker 版固定由服务端配置，避免客户端绕过）。
- 少数单仓库场景的第三方 MCP（如 `liliangshan/mcp-server-gitee-pull-request`）会通过 `owner` + `repo` 环境变量锁定单个仓库，多仓库需运行多个实例；本服务面向通用 Gitee 账号，因此采用 PAT + 工具白名单模型。

如需在本 Worker 上增加 `ALLOWED_REPOS=owner/repo,owner2/*` 之类的仓库级白名单，可在 `src/gitee.js` 发出 API 请求前按 `owner`/`repo` 参数拦截，但要注意 `list_user_repos`、`search_open_source_repositories`、`get_user_info` 等全局工具不受 `owner/repo` 约束。

## 开放写工具（可选）

第一版只读白名单在 `wrangler.jsonc`：

```jsonc
"vars": {
  "ENABLED_TOOLSETS": "list_user_repos,get_file_content,search_files_by_content,list_releases,search_open_source_repositories,compare_branches_tags,list_repo_pulls,get_pull_detail,get_diff_files,list_comments,get_repo_issue_detail,list_repo_issues,list_user_notifications,get_user_info,search_users"
}
```

如需开放写操作（会创建 Issue、评论、合并 PR 等），把对应工具名加进 `ENABLED_TOOLSETS`，或删除该变量改为全量开放（25 个工具）；同时确认 Gitee PAT 有相应权限。全部工具名见 `README.md` 的 Available Tools 表，写工具包括：`create_repo`、`create_release`、`fork_repository`、`create_pull`、`update_pull`、`merge_pull`、`manage_pull_review`、`create_comment`、`create_issue`、`update_issue`。修改后重新部署即可。

也可以直接在 Cloudflare Dashboard → 该 Worker → Settings → Variables and Secrets 编辑 `ENABLED_TOOLSETS` 变量并保存（Dashboard 上改 `vars` 会触发一次重新部署）。

## 自定义域名

在 Worker → Settings → Domains & Routes 添加 Custom Domain，并把 `PUBLIC_ORIGIN` Secret 设为 `https://<你的域名>`（`./deploy.sh` 会自动完成）。Worker 按请求的 origin 动态生成 OAuth issuer / resource / 回调元数据，所以 workers.dev 和自定义域名都能工作。切换域名后，客户端需要重新走一次 OAuth 授权（旧 token 绑定旧 resource）。

## 排查

| 现象 | 处理 |
|---|---|
| 部署失败提示找不到 `OAUTH_KV` / 权限不足 | 确认 API Token 含 Workers Scripts:Edit 与 Workers KV:Edit；Workers Builds 方式会自动创建绑定 |
| 自定义域名未生效 / 浏览器提示无法连接 | 重跑 `./deploy.sh` 看「绑定自定义域名」是否报 Cloudflare API 错误，并确认打印了「TLS 证书已就绪」；再 `curl -i https://<你的域名>/healthz` 检查是否返回 200 `ok`（证书刚签发时可能需要几分钟） |
| `/mcp` 返回 401 | 属正常（需 OAuth token）。用 ChatGPT/Codex 走 OAuth，或按上面验证命令检查元数据是否可达 |
| ChatGPT 授权失败 | 依次确认 `/healthz`、`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-authorization-server` 公网可达且为 HTTPS；`npx wrangler tail` 查看 `[oauth]` 日志 |
| 提示密码错误 | 确认 Dashboard 里的 `ADMIN_PASSWORD` 已保存；密码长度需 ≥ 8 |
| 工具返回 `Authentication failed: Please check your Gitee access token` | `GITEE_ACCESS_TOKEN` 未设置或已失效，重新写入 Secret |
| 工具返回 `API error (403/404): ...` | Gitee PAT 权限不足，或仓库/Issue/PR 不存在、无权访问 |
| 工具返回 `Network error: Unable to connect to Gitee API` | Gitee 不可达或 `GITEE_API_BASE` 配置错误 |
| 工具返回 `Invalid parameter: number...` | `number` 类参数需为整数（数字或整数字符串） |
| 工具列表缺少某些工具 | 检查 `wrangler.jsonc` 或 Dashboard 里的 `ENABLED_TOOLSETS`；写工具默认被白名单挡住 |
| 想看请求日志 | `npx wrangler tail`（Workers Logs），工具错误会带 `[mcp-gitee]` 前缀 |

## ChatGPT 接入踩坑记录

部署与 ChatGPT OAuth 联调中遇到并已解决的问题，供二次开发参考：

| 现象 | 根因 | 处理 |
|---|---|---|
| 首次部署报 `Authentication error [code: 10000]` 且提示 provision `OAUTH_KV` | API Token 缺少 KV 创建权限 | 补 `Workers KV Storage:Edit`（Edit 已包含 Read），`wrangler.jsonc` 不写死 KV id，由 Wrangler 自动创建 |
| 域名配置不生效、workers.dev 不可达 | `deploy.sh` 原来没读 `[domain]`，且手工 DNS/route 不稳定 | 改用 Cloudflare Custom Domains API（`PUT /accounts/{id}/workers/domains`），并写入 `PUBLIC_ORIGIN` Secret |
| ChatGPT 报「无法验证客户端元数据」 | Worker 出站访问 `chatgpt.com/oauth/client.json` 返回 403 | `src/index.js` 对公开的 CIMD / JWKS 文档做 403 回退（`src/chatgpt-cimd.js`），保留 `private_key_jwt` 与 `jwks_uri` |
| 授权后报 `This authorization was not started in this browser` | Safari 跨站弹窗丢失 `__Host-oauth-consent-*` Cookie | 把同一绑定值放入隐藏表单字段 `bindingName`/`bindingValue`，POST 时补回 Cookie |
| ChatGPT 拿到 code 后不换 token | 元数据声明 `authorization_response_iss_parameter_supported: true`，但重定向缺 RFC 9207 `iss` | 授权成功与错误重定向都补 `iss`，且值必须与发现元数据 `issuer` 完全一致 |
| 点「允许」后页面只显示 `Forbidden` | 对 POST `/authorize` 额外加了 `Origin` 校验，ChatGPT 弹窗提交的 Origin 与 Worker origin 不同 | 移除 POST `Origin` 校验（OAuth 绑定 Cookie + 一次性 handle 已防 CSRF） |
| 工具返回 `404 Not Found Project` / `401 no 'projects' scope` | 仓库属于 GitHub 或 Gitee PAT 缺少 `projects` scope | 确认使用 Gitee 上的 `owner/repo`；PAT 勾选 `projects`、`issues`、`pull_requests`、`notes`、`user_info` |

经验：OAuth 配置（scope、注册端点、`iss`、CIMD）尽量对齐已验证可接入 ChatGPT 的实现（如 `sumce/OpenaiMCP-Gitee`），改动务必逐项验证；不要在授权表单 POST 上叠加额外 Origin 限制。

## 本地自测（无需 Docker / 无需 Cloudflare 账号）

`.wrangler/test/`（gitignored）里有两套测试：

1. **工具处理器单元测试**（25 个工具全覆盖 + 参数/错误/白名单）：

```bash
node .wrangler/test/tools.test.mjs
# 本地起 mock Gitee API :9901，校验每个工具的方法/路径/查询串/请求体/鉴权头/返回内容
```

2. **完整端到端测试**（OAuth 发现 → DCR → 授权页密码校验 → PKCE 换 token → MCP initialize / tools/list / tools/call / 通知 / 405 / refresh）：

```bash
# 终端 1：启动本地 Worker（mock Gitee API 由测试脚本自己起在 :9901）
WRANGLER_SEND_METRICS=false npx wrangler dev --ip 127.0.0.1 --port 8799 \
  --var GITEE_API_BASE:http://127.0.0.1:9901/api/v5 \
  --var GITEE_ACCESS_TOKEN:test-gitee-pat \
  --var ADMIN_PASSWORD:test-admin-pass-1234

# 终端 2：
node .wrangler/test/mcp-e2e.test.mjs
```
