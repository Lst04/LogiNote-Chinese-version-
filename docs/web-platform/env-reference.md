# 环境变量参考（阶段 0–10）

> 状态：阶段 0 契约设计，阶段 1–10 已实现（账号/工作区、笔记、模型治理与 AI workflow、资料库上传与后台解析、检索与向量索引、教材与渐进课程生成物、学习闭环与认知确认写入、桌面导入/归档、运维 doctor/drill）。示例文件位于 `deploy/.env.example`，根目录 `.env.example` 保留给桌面/社区发布变量（ADR-0009 / Q23）。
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
| `LOGINOTE_IMPORT_MAX_BYTES` | 否 | `52428800` | 正整数 ≤50 MiB；笔记 JSON 导入 preview/restore 的请求体上限（调低可用于测试/更严格限制） |
| `LOGINOTE_GATEWAY_MAX_BODY_BYTES` | 否 | `210763776`（200 MiB + 1 MiB） | 网关 `request_body max_size`（字节）；需 ≥ `LOGINOTE_MAX_UPLOAD_BYTES` + 1 MiB 以容纳 multipart 表单开销；仅 gateway 读取。可用 `node scripts/check-gateway-limits.mjs` 在一次性 Compose 栈上复现边界 |
| `LOGINOTE_TRUSTED_PROXY_CIDRS` | 否 | `loopback,linklocal,uniquelocal` | 受信反向代理来源（proxy-addr 名称或合法 IP/CIDR 逗号列表）；仅这些来源的 `X-Forwarded-For` 用于决定客户端 IP 与限流桶（默认覆盖 Caddy 内部网络）；`none` 或空表示不信任任何代理 |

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
| `LOGINOTE_MAX_UPLOAD_BYTES` | 否 | `209715200`（200 MiB） | 正整数；单文件上传字节上限（API 流式精确计数，超限 413 并清理临时文件）；网关总请求体上限另见 `LOGINOTE_GATEWAY_MAX_BODY_BYTES`（+1 MiB multipart 开销） |
| `LOGINOTE_WORKSPACE_QUOTA_BYTES` | 否 | `5368709120`（5 GiB） | 非负整数；`0` 表示不限；按工作区统计原件/附件总量 |

## 3.1 资料解析（Worker）

| 变量 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|
| `LOGINOTE_PYTHON_BIN` | 否 | `python3` | Worker 解析 PDF 使用的 Python 可执行文件（Worker 镜像 venv 已安装 `python/requirements.txt`：PyMuPDF/pdfplumber/sympy）；仅在受限子进程中调用，不继承应用秘密 |
| `LOGINOTE_PARSE_TIMEOUT_MS` | 否 | `120000` | 正整数 ≤1,800,000；单次 PDF 抽取子进程超时；超时/取消时终止整个进程组，SSE/任务错误映射为 `parse_timeout` |
| `LOGINOTE_PARSE_CONCURRENCY` | 否 | `1` | 1–8 的整数；单个 Worker 进程并发解析数；子进程另有 ulimit 内存/CPU、输出大小上限与临时工作目录隔离 |
| `LOGINOTE_PDF_MEMORY_LIMIT_MB` | 否 | `512` | 64–4096 的整数；PDF 解析子进程 `ulimit -v` 软内存上限（best effort）；超限时安全失败为 `parse_failed` |
| `LOGINOTE_PYTHON_SCRIPT` | 否 | 自动解析 | `python/pdf_extract.py` 的可选绝对路径覆盖；默认按 dev（仓库 `python/`）、`dist/src`（仓库 `apps/web-api/dist`）与容器（`/app/python/`）布局自动选择已存在的路径 |
| `LOGINOTE_MODELS_DIR` | 否 | `/data/models` | Worker 嵌入模型目录（`models` 卷）；必须预置 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`（`config.json` + tokenizer 文件 + `onnx/*.onnx` 权重），**绝不自动下载**。Worker 启动时预加载并校验（缺失/损坏 → 日志 `embeddingAvailable:false`），索引 Job 失败、检索返回 `503 index_model_unavailable` |
| `LOGINOTE_EMBEDDER` | 否 | `onnx` | `onnx`（生产：Worker 加载 ONNX 计算查询/文档向量；API 通过 `embed.query` 队列委托 Worker，镜像不含 ONNX 与模型卷）、`worker`（同 `onnx` 但显式声明委托，用于架构测试）、`fake`（**仅测试/CI**：确定性 384 维哈希嵌入，API 进程内直算，无需模型文件；显式启用，绝不自动回退） |
| `LOGINOTE_EMBED_BATCH_SIZE` | 否 | `8` | 1–64；每批嵌入的 chunk 数（内存/CPU 控制） |
| `LOGINOTE_EMBED_QUERY_TIMEOUT_MS` | 否 | `10000` | 正整数 ≤60000；API 等待 Worker `embed.query` 查询向量化结果的超时；超时返回 `503 index_model_unavailable` |

## 4. 模型供应商

| 变量 | 必填 | 默认 | 校验 / 说明 |
|---|---|---|---|
| `LLM_PROVIDERS` | 否 | — | 逗号分隔的供应商 id 列表；为空/缺失 → AI 不可用但笔记可用。id 仅允许小写字母、数字、`-`、`_`；**不能同时出现仅相差 `-`/`_` 的 id**（如 `openai-v1` 与 `openai_v1` 会映射到同一 `LLM_OPENAI_V1_*` 前缀，判定为配置无效） |
| `LLM_DEFAULT_PROVIDER` | 否 | 第一个供应商 | 必须在 `LLM_PROVIDERS` 中 |
| `LLM_<ID>_TYPE` | 是（每供应商） | — | `openai-compatible` \| `anthropic` \| `gemini` \| `ollama`（Q19 全部支持） |
| `LLM_<ID>_NAME` | 否 | `<ID>` | 界面显示名 |
| `LLM_<ID>_BASE_URL` | 是（除可默认的 ollama） | — | 合法 URL；服务端访问（容器网络可达）；不返回给浏览器 |
| `LLM_<ID>_API_KEY` | 按类型 | — | 模型 Key；`ollama` 可为空；只存服务端，不进入 DB/日志/前端。占位值 `CHANGE_ME` / `REPLACE_ME`，或以它们开头且紧跟 `_` 或 `-` 的值（如 `CHANGE_ME_API_KEY`、`REPLACE_ME-WITH-REAL-KEY`）视为未配置（AI 不可用）；`CHANGE_MEX` 等不匹配 |
| `LLM_<ID>_MODELS` | 是 | — | 逗号分隔模型白名单 |
| `LLM_<ID>_DEFAULT_MODEL` | 否 | 第一个模型 | 必须在 `MODELS` 中 |
| `LLM_<ID>_VISION_MODELS` | 否 | — | 逗号分隔视觉模型白名单（子集校验） |
| `LLM_WORKFLOW_BINDINGS_JSON` | 否 | `{}` | JSON 对象：`{"workflowId":"providerId"}` 或 `{"workflowId":{"provider":"providerId","model":"modelId"}}`；校验 workflow 与白名单；已迁移 workflow id：`plan-generation`、`study-task-generation`、`textbook-blueprint`、`textbook-chapter`、`textbook-quality`、`progressive-plan`、`progressive-page`、`quick-check-generate`、`quick-check-evaluate`、`review-tutor`、`review-scoring`；未显式绑定的 workflow 优先使用用户 `llm_preference`（仅白名单内模型），否则回落 `LLM_DEFAULT_PROVIDER`/默认模型。教材/渐进/学习 workflow 的每次模型调用按其 workflow id 解析并记录到 `llm_usage.workflow_id` |
| `LLM_USER_MONTHLY_TOKEN_QUOTA` | 否 | `2000000` | 非负整数；每用户自然月 token 配额；`0` = 不限；超限 429 `quota_exceeded`（Q20）。并发请求在启动前于数据库内以每用户 advisory lock 预占额度，边界并发不会突破上限；教材/渐进 Job 创建前同样预检（超限 429 + `Retry-After`），Job 内每次模型调用前按调用预检并按剩余额度封顶计费，中途耗尽时任务以 `quota_exceeded` 终止且不再调用模型 |
| `LLM_USER_MAX_CONCURRENT_STREAMS` | 否 | `2` | 正整数；每用户并发模型流上限 |
| `LLM_USER_REQUESTS_PER_MINUTE` | 否 | `20` | 正整数；每用户模型请求速率上限 |
| `LLM_STREAM_FIRST_BYTE_TIMEOUT_MS` | 否 | `60000` | 正整数；上游响应头 + 首个响应块的等待上限（从发起到收到首块数据）；超时中止上游并返回安全错误 |
| `LLM_STREAM_IDLE_TIMEOUT_MS` | 否 | `120000` | 正整数；上游流相邻数据块的最大空闲间隔；超时中止 |
| `LLM_STREAM_TOTAL_TIMEOUT_MS` | 否 | `900000` | 非负整数；单次上游调用的整体上限；`0` = 关闭整体上限（首字节/空闲超时仍生效） |

**校验时机**：api/worker 启动时校验格式与互引用；AI 配置缺失或无效时只禁用 AI 能力并在 `/llm/config` 返回 `available:false` 与 `missingReason`，不阻塞启动和笔记使用（模型配置格式错误时记录明确警告；数据库/公共地址/会话秘密错误则拒绝启动）。

## 5. 秘密与轮换规则

- `.env` 文件权限由运维限制（建议 `chmod 600`），不入库、不进镜像、不进备份归档。
- 轮换模型 Key：修改 `.env` → `docker compose up -d api worker`（无需数据库迁移）；旧 Key 立即失效。
- 轮换 `LOGINOTE_SESSION_SECRET`：重启 api 后所有现有会话失效（用户需重新登录）；数据库密码轮换需同步更新 `.env` 与 PG 角色。
- 迁移桌面用户的模型 Key：**不导入** `llm.json` 中的 Key，只把供应商/模型名写入迁移报告，由运维填写 `.env` 并建议轮换（data-mapping.md）。
- 禁止把任何秘密放进 `VITE_*` 变量、构建 `ARG`/`ENV`、前端源码或镜像层；CI 对 Web 产物与镜像层做 Key 模式扫描（Q21）。

## 6. `deploy/.env.example` 示意（阶段 1–10）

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
# 默认注释：未配置模型时 AI 功能禁用、笔记与账号功能不受影响；取消注释并填写真实 Key 后重启生效。
# 占位值 CHANGE_ME / REPLACE_ME 或以它们开头并紧跟 _/- 的值（如 CHANGE_ME_API_KEY、REPLACE_ME-KEY）视为未配置；供应商 id 不能仅相差 -/_。
# LLM_PROVIDERS=deepseek
# LLM_DEFAULT_PROVIDER=deepseek
# LLM_DEEPSEEK_TYPE=openai-compatible
# LLM_DEEPSEEK_NAME=DeepSeek
# LLM_DEEPSEEK_BASE_URL=https://api.deepseek.com
# LLM_DEEPSEEK_API_KEY=CHANGE_ME
# LLM_DEEPSEEK_MODELS=deepseek-chat,deepseek-reasoner
# LLM_DEEPSEEK_DEFAULT_MODEL=deepseek-chat
# LLM_DEEPSEEK_VISION_MODELS=
# LLM_WORKFLOW_BINDINGS_JSON={"plan-generation":"deepseek"}
# LLM_USER_MONTHLY_TOKEN_QUOTA=2000000
# 资料上传与解析（Worker）
# LOGINOTE_MAX_UPLOAD_BYTES=209715200
# LOGINOTE_WORKSPACE_QUOTA_BYTES=5368709120
# LOGINOTE_GATEWAY_MAX_BODY_BYTES=210763776
# LOGINOTE_PYTHON_BIN=python3
# LOGINOTE_PARSE_TIMEOUT_MS=120000
# LOGINOTE_PARSE_CONCURRENCY=1
# LOGINOTE_PDF_MEMORY_LIMIT_MB=512
# LOGINOTE_PYTHON_SCRIPT=/app/python/pdf_extract.py
# 检索嵌入：模型卷目录、嵌入器（onnx 生产 / fake 仅测试）、批量大小
# LOGINOTE_MODELS_DIR=/data/models
# LOGINOTE_EMBEDDER=onnx
# LOGINOTE_EMBED_BATCH_SIZE=8
# LLM_STREAM_FIRST_BYTE_TIMEOUT_MS=60000
# LLM_STREAM_IDLE_TIMEOUT_MS=120000
# LLM_STREAM_TOTAL_TIMEOUT_MS=900000
```

## Phase 9 导入/归档/GC CLI 说明（Phase 10 沿用）

- Phase 9 不新增环境变量：导入器与归档命令复用 `DATABASE_URL`、`LOGINOTE_FILES_DIR`、`LOGINOTE_PUBLIC_URL`、`LOGINOTE_SESSION_SECRET`、`LOGINOTE_PG_BIN`（备份/恢复）等既有变量，不读取 `LLM_*` 模型配置，也不从源目录读取 `.env`。
- 批大小、GC 宽限期、归档路径等均为 CLI 参数（`--batch-size`、`--older-than`、`--report`、`--output`），不写 `.env`；容器内执行时建议用 `docker compose run --rm --no-deps` 只读挂载源目录与报告/备份目录。

## Phase 10 doctor/drill/升级检查说明

- 不新增环境变量：`doctor`、`drill`、`node scripts/check-upgrade-safety.mjs` 复用 `DATABASE_URL`、`LOGINOTE_FILES_DIR`、`LOGINOTE_BACKUP_DIR`、`LOGINOTE_MODELS_DIR`、`LOGINOTE_PG_BIN`（备份/恢复）等既有变量。
- `drill` 额外读取 `LOGINOTE_DRILL_APP_DATABASE_URL`（或现有的 `TEST_DATABASE_URL`）作为应用角色连接串，并以 `--admin-database-url` 在隔离集群上创建/删除临时数据库；`--self-contained` 语义即“只给管理连接串 + 应用角色连接串，不触碰任何既有库”。演练报告路径用 `--report`，`doctor` 用 `--json`/`--report`；报告均为 0600。
- CI 的 drill 作业使用一次性 PostgreSQL service（合成夹具），不需要真实数据目录；本地/容器命令见 operations.md 与 deployment.md §4.1。

