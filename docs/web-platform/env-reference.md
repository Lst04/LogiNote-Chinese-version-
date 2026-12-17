# 环境变量参考（阶段 0）

> 状态：阶段 0 契约设计。示例文件位于 `deploy/.env.example`（新增），根目录 `.env.example` 保留给桌面/社区发布变量（ADR-0009 / Q23）。
> 秘密只通过 `.env` + Compose `env_file` 注入 `api`/`worker`；`db` 只通过 Compose 插值读取 `POSTGRES_*`；`gateway` 不接任何应用秘密；不使用 `ARG`/`ENV` 构建参数。`.dockerignore` 排除 `.env*`；`.gitignore` 已忽略 `.env*` 且保留 `.env.example`。
> 命名约定：应用配置 `LOGINOTE_*`；模型配置 `LLM_*`（**绝不**以 `VITE_` 开头，避免进入前端构建）；数据库 `POSTGRES_*`。

## 1. 公共与认证

| 变量 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|
| `LOGINOTE_PUBLIC_URL` | 是 | `http://localhost:8080` | 合法 URL；决定 Cookie 是否 `Secure`/`__Host-` 前缀、允许的 `Origin`、生成激活链接/公开地址。生产建议 `https://` |
| `LOGINOTE_SESSION_SECRET` | 是 | — | 至少 32 字节随机值（base64url/hex 均可，启动时解码校验）；用于服务端 HMAC/令牌派生；轮换需重启并会使现有会话失效（或按实现保留旧密钥） |
| `LOGINOTE_BOOTSTRAP_ADMIN_EMAIL` | 否 | — | 空库首次启动创建管理员；有用户后忽略并警告 |
| `LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD` | 否 | — | 12–128 字符；仅与 EMAIL 成对使用；创建后建议从 `.env` 移除 |
| `LOGINOTE_SESSION_TTL_DAYS` | 否 | `30` | 正整数；会话绝对过期天数（Q31） |
| `LOGINOTE_ACTIVATION_TTL_HOURS` | 否 | `168` | 正整数；一次性激活码有效期（7 天，Q31） |

## 2. 数据库

| 变量 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|
| `POSTGRES_DB` | 是 | `loginote` | Compose `db` 初始化库名；独立于社区库 |
| `POSTGRES_USER` | 是 | `loginote` | 非超级用户角色名 |
| `POSTGRES_PASSWORD` | 是 | — | 强随机密码；仅 db 与内部拼装的 `DATABASE_URL` 使用 |
| `DATABASE_URL` | 内部 | — | 由 Compose 在 api/worker/migrate 容器内组装（`postgres://$POSTGRES_USER:$POSTGRES_PASSWORD@db:5432/$POSTGRES_DB`）；**不写入 `.env` 重复维护** |

其他内部常量：`api` 内部端口默认 3000（由 Compose 固定/内部网络访问），`migrate` 使用同一镜像的迁移入口。

## 3. 上传与容量

| 变量 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|
| `LOGINOTE_MAX_UPLOAD_BYTES` | 否 | `209715200`（200 MiB） | 正整数；网关请求体上限与 API 校验必须一致；超限 413 |
| `LOGINOTE_WORKSPACE_QUOTA_BYTES` | 否 | `5368709120`（5 GiB） | 非负整数；`0` 表示不限；按工作区统计原件/附件总量 |

## 4. 模型供应商

| 变量 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|
| `LLM_PROVIDERS` | 否 | — | 逗号分隔的供应商 id 列表；为空/缺失 → AI 不可用但笔记可用 |
| `LLM_DEFAULT_PROVIDER` | 否 | 第一个供应商 | 必须在 `LLM_PROVIDERS` 中 |
| `LLM_<ID>_TYPE` | 是（每供应商） | — | `openai-compatible` \| `anthropic` \| `gemini` \| `ollama`（Q19 全部支持） |
| `LLM_<ID>_NAME` | 否 | `<ID>` | 界面显示名 |
| `LLM_<ID>_BASE_URL` | 是（除可默认的 ollama） | — | 合法 URL；服务端访问（容器网络可达）；不返回给浏览器 |
| `LLM_<ID>_API_KEY` | 按类型 | — | 模型 Key；`ollama` 可为空；只存服务端，不进入 DB/日志/前端 |
| `LLM_<ID>_MODELS` | 是 | — | 逗号分隔模型白名单 |
| `LLM_<ID>_DEFAULT_MODEL` | 否 | 第一个模型 | 必须在 `MODELS` 中 |
| `LLM_<ID>_VISION_MODELS` | 否 | — | 逗号分隔视觉模型白名单（子集校验） |
| `LLM_WORKFLOW_BINDINGS_JSON` | 否 | `{}` | JSON 对象：`{"workflowId":"providerId"}` 或 `{"workflowId":{"provider":"providerId","model":"modelId"}}`；校验 workflow 与白名单；未绑定的 workflow 回落 `LLM_DEFAULT_PROVIDER`/默认模型 |
| `LLM_USER_MONTHLY_TOKEN_QUOTA` | 否 | `2000000` | 非负整数；每用户自然月 token 配额；`0` = 不限；超限 429 `quota_exceeded`（Q20） |
| `LLM_USER_MAX_CONCURRENT_STREAMS` | 否 | `2` | 正整数；每用户并发模型流上限 |
| `LLM_USER_REQUESTS_PER_MINUTE` | 否 | `20` | 正整数；每用户模型请求速率上限 |

**校验时机**：api/worker 启动时校验格式与互引用；AI 配置缺失或无效时只禁用 AI 能力并在 `/llm/config` 返回 `available:false` 与 `missingReason`，不阻塞启动和笔记使用（模型配置格式错误时记录明确警告；数据库/公共地址/会话秘密错误则拒绝启动）。

## 5. 秘密与轮换规则

- `.env` 文件权限由运维限制（建议 `chmod 600`），不入库、不进镜像、不进备份归档。
- 轮换模型 Key：修改 `.env` → `docker compose up -d api worker`（无需数据库迁移）；旧 Key 立即失效。
- 轮换 `LOGINOTE_SESSION_SECRET`：重启 api 后所有现有会话失效（用户需重新登录）；数据库密码轮换需同步更新 `.env` 与 PG 角色。
- 迁移桌面用户的模型 Key：**不导入** `llm.json` 中的 Key，只把供应商/模型名写入迁移报告，由运维填写 `.env` 并建议轮换（data-mapping.md）。
- 禁止把任何秘密放进 `VITE_*` 变量、构建 `ARG`/`ENV`、前端源码或镜像层；CI 对 Web 产物与镜像层做 Key 模式扫描（Q21）。

## 6. `deploy/.env.example` 示意（阶段 1）

```dotenv
# 公共地址；HTTPS 时启用 __Host- 前缀 Secure Cookie
LOGINOTE_PUBLIC_URL=http://localhost:8080

# 数据库（核心库与社区库分离）
POSTGRES_DB=loginote
POSTGRES_USER=loginote
POSTGRES_PASSWORD=CHANGE_ME

# 应用秘密：至少 32 字节随机值（例：openssl rand -base64 32）
LOGINOTE_SESSION_SECRET=CHANGE_ME_BASE64
# 可选：空库首次启动创建管理员（创建后请从 .env 移除）
LOGINOTE_BOOTSTRAP_ADMIN_EMAIL=
LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD=

# 上传/容量（可选）
# LOGINOTE_MAX_UPLOAD_BYTES=209715200
# LOGINOTE_WORKSPACE_QUOTA_BYTES=5368709120

# 模型供应商（仅服务端读取）
LLM_PROVIDERS=deepseek
LLM_DEFAULT_PROVIDER=deepseek
LLM_DEEPSEEK_TYPE=openai-compatible
LLM_DEEPSEEK_NAME=DeepSeek
LLM_DEEPSEEK_BASE_URL=https://api.deepseek.com
LLM_DEEPSEEK_API_KEY=CHANGE_ME
LLM_DEEPSEEK_MODELS=deepseek-chat,deepseek-reasoner
LLM_DEEPSEEK_DEFAULT_MODEL=deepseek-chat
# LLM_DEEPSEEK_VISION_MODELS=
# LLM_WORKFLOW_BINDINGS_JSON={"plan-generation":"deepseek"}
# LLM_USER_MONTHLY_TOKEN_QUOTA=2000000
```
