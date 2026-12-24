# 自托管 Web 部署与运维（Phase 1–10）

> 适用版本：Phase 1–10：平台基座与部署骨架、本地账号/一次性激活/会话与私有工作区（Phase 2）、笔记工作台（整库读写、409 冲突、个人状态/阅读位置、笔记 JSON 导入导出，Phase 3）、服务端模型治理与 AI workflow 网关（4 种 apiType 供应商、只读 `/llm/config`、`plan-generation`/`study-task-generation` SSE 与取消、月度配额/并发/速率限制、幂等重放与上游超时，Phase 4）、资料库上传/存储与后台解析作业（Phase 5）、检索与向量索引（资料分块嵌入、笔记索引、混合检索与阅读定位，Phase 6）、教材与渐进课程生成（服务端后台 Job、检查点恢复、生成物版本化与只读预览/导出，Phase 7）、学习闭环（简测/复习评分、追加事件与 DSR、认知预览→确认写入、画像/掌握度读模型与浏览器报告导出，Phase 8）、桌面目录导入器/工作区归档/Blob GC 与导入后校验（Phase 9，运维 CLI，不经浏览器）、运维检查/演练/升级回滚与切换 runbook（Phase 10；正式生产切换与人工签收仍由运维按文档执行）。
> 相关文档：[env-reference.md](./env-reference.md)、[api-contracts.md](./api-contracts.md)、[threat-model.md](./threat-model.md)、[spikes/README.md](./spikes/README.md)、[阶段 1 技术方案](../../requirements/phase-1-tech-plan.md)、[阶段 2 技术方案](../../requirements/phase-2-tech-plan.md)、[阶段 3 技术方案](../../requirements/phase-3-tech-plan.md)、[阶段 4 技术方案](../../requirements/phase-4-tech-plan.md)、[阶段 5 技术方案](../../requirements/phase-5-tech-plan.md)。

## 1. 架构与网络边界

```text
浏览器 ──► gateway (Caddy, 宿主 8080:80)
              ├─ 静态资源 /srv/web (dist-web 单入口)
              ├─ /healthz, /readyz ─┐
              └─ /api/* ───────────┴─► api (Fastify, 内部 :3000) ─► db (PostgreSQL 18 + pgvector)
                                          ▲
                                          │ 共享 files 卷
                                        worker (Node 22 + Python 3, 内部无端口)
```

- **仅 gateway 暴露宿主端口**（默认 `8080:80`，可由 `LOGINOTE_HTTP_PORT` 调整）；`api`、`worker`、`db` 只在 `internal` 桥接网络内，不映射宿主端口。
- **五服务拓扑**：`db` → `migrate`（一次性，成功后退出 0）→ `api` 与 `worker` 并行启动 → `gateway`。`api` 与 `worker` 共享 `files` 卷；`api` 流式上传写入内容寻址 Blob，`worker` 消费 `document.parse` 并写回解析产物（大产物亦存入 `files` 卷）。
- **容器全部非 root**：`api`/`migrate`/`worker` 以 `node`（uid 1000）运行；`gateway` 以 `caddy`（uid 10001，带 `cap_net_bind_service` 绑定 80）；`db` 以镜像自带的 `postgres`（uid 999）运行。
- **秘密注入**：仅 `api`/`worker`/`migrate` 通过 `env_file` 读取 `deploy/.env`；`db` 只通过 Compose 插值拿 `POSTGRES_*`（用于创建角色）；`gateway` 只拿非敏感的 `LOGINOTE_MAX_UPLOAD_BYTES` 与内部上游地址 `LOGINOTE_API_UPSTREAM`。`DATABASE_URL` 由 Compose 在容器内组装，不写入 `.env`。
- **镜像构建不使用 `.env`**：根 `.dockerignore` 排除 `.env*`、`node_modules`、`dist*` 与本地数据；`.env` 不进入任何镜像层。

## 2. 首次部署

前置：Linux x86_64 宿主机、Docker Engine 24+ 与 Docker Compose v2+。

```bash
cd deploy
cp .env.example .env
chmod 600 .env
# 修改以下两项：
#   POSTGRES_PASSWORD=<强随机口令，建议仅用 URL 安全字符：A-Z a-z 0-9 _ - >
#   LOGINOTE_SESSION_SECRET=$(openssl rand -base64 32)
docker compose -f compose.yaml up -d --build
docker compose -f compose.yaml ps
```

启动后：

- Web 宿主状态页：`http://<host>:8080/`
- 存活检查：`GET http://<host>:8080/healthz` → `200 {"ok":true,"value":{"status":"alive"},"requestId":"…"}`
- 就绪检查：`GET http://<host>:8080/readyz` → `200 {"ok":true,"value":{"status":"ready","migrationVersion":"001_baseline.sql","storage":"writable"},"requestId":"…"}`；数据库不可达、迁移版本不符或 `files` 卷不可写时返回 `503`（错误包不泄露路径/堆栈）。
- 未定义路由（含 `/api/v1/*` 未实现端点）：`404` 统一错误包 `{"ok":false,"error":{"code":"not_found",…}}`。

> 部署前必须由运维替换 `deploy/.env.example` 中的占位值：`LOGINOTE_SESSION_SECRET=CHANGE_ME_BASE64` 会被启动校验直接拒绝（启动失败退出非 0）；`POSTGRES_PASSWORD=CHANGE_ME` 不会被程序自动校验，必须由运维改为强随机口令（建议仅用 URL 安全字符 `A-Z a-z 0-9 _ -`，因为 Compose 会把它拼入 `DATABASE_URL`）。

> **构建说明**：`api` 与 `migrate` 共用 `apps/web-api/Dockerfile`；`migrate` 保留 `env_file: .env` 是有意为之（Phase 2 起需要读取 `LOGINOTE_BOOTSTRAP_ADMIN_*` 等数据库引导变量，并沿用同一镜像入口执行迁移/备份/恢复）。`migrate` 入口（含 backup/restore 子命令）实际只读取 `DATABASE_URL`、`LOGINOTE_FILES_DIR`、`LOGINOTE_BACKUP_DIR`、`LOGINOTE_RESTORE_*`、`LOGINOTE_PG_BIN` 与引导变量，不解析 `LLM_*` 模型配置，也不会将其写入日志或备份归档；`env_file` 仅用于与 `api` 共享同一份 `.env`，如需进一步最小化可改用单独的引导 `.env`。`docker compose -f compose.yaml build` 会构建 `db`、`api`（同时供 `migrate` 使用）、`worker` 与 `gateway` 四个镜像；也可只构建单个服务，如 `docker compose -f compose.yaml build api`。

### 首次启动：初始化管理员与成员开通

1. 在 `deploy/.env` 中同时设置（空库首次 `migrate` 时生效）：
   ```dotenv
   LOGINOTE_BOOTSTRAP_ADMIN_EMAIL=admin@example.com
   LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD=<至少 12 字符的强密码>
   ```
   两项必须成对设置，否则 `migrate` 以安全配置错误退出非 0；密码长度须为 12–128 字符。系统没有任何默认账号或公开注册入口。
2. `docker compose -f compose.yaml up -d --build`：`migrate` 在迁移 advisory lock 内创建管理员（`role=admin`、`status=active`、scrypt 密码哈希）及其私有工作区「知识库」，并输出 `bootstrap_admin_created`（不含密码）。数据库中已有用户时忽略这两个变量并输出 `bootstrap_admin_ignored` 警告，不会重复创建。创建完成后建议从 `.env` 移除这两项并重启 `api`/`worker`（`docker compose -f compose.yaml up -d api worker`）。
3. 管理员打开 `http://<host>:8080/` 登录 →「账号管理」创建成员账号（`pending`），页面**一次性**显示激活码与过期时间（默认 7 天，`LOGINOTE_ACTIVATION_TTL_HOURS`，仅存哈希，刷新/关闭后无法再次查看）。每个账号自动拥有独立私有工作区「知识库」。
4. 成员在登录页切换到「激活账号」，输入激活码并设置密码（12–128 字符）后自动登录。激活码一次性：并发激活只有一个成功，过期/已用/被撤销均返回统一 `activation_invalid`。
5. 重置密码：管理员在「账号管理」点击「重新生成激活码」——撤销旧码与该账号全部会话并把账号置为 `pending`，新激活码交付成员重新设置密码后恢复 `active`（已停用账号需先「启用」再重置，否则返回 `409 invalid_account_state`）。停用账号会立即撤销全部会话与未使用激活码，成员登录返回 `account_disabled`；启用后已有密码的账号恢复 `active`。已有账号时 `.env` 中的引导变量（即使不完整或格式错误）会被忽略并记录安全警告，不会阻塞迁移。
6. 最后管理员保护：不能停用、降级或重置最后一个启用的管理员账号（返回 `400 last_admin_protected`）；如需更换管理员，先提升另一账号为管理员。
7. 管理操作写入 `audit_logs`（操作者、动作、目标账号、时间与不含秘密的元数据），不记录密码或激活码。登录/激活按 IP 与账号限流（默认 15 分钟窗口；管理写接口 60 次/分钟；超限返回 `429 rate_limited` 与 `Retry-After`）。客户端 IP 通过 Fastify `trustProxy` 从受信代理（默认 `LOGINOTE_TRUSTED_PROXY_CIDRS=loopback,linklocal,uniquelocal`，覆盖 Caddy 内部网络）的 `X-Forwarded-For` 解析，不同客户端各自计数；非受信直连对端伪造的 `X-Forwarded-For` 会被忽略。会话默认 30 天绝对过期（`LOGINOTE_SESSION_TTL_DAYS`），HTTPS 下 Cookie 名为 `__Host-loginote_session` 且 `Secure`，HTTP 下为 `loginote_session`。会话 token 以 `LOGINOTE_SESSION_SECRET` 做 HMAC-SHA256 存储，轮换该秘密后现有会话立即失效（需重新登录）。
8. 成员在 Web 端可保存「设置」「学习画像」「知识点整理」三个版本化 user-state 聚合到服务端（`GET/PUT /api/v1/user-state/:kind`，冲突返回 409 并提示重新加载）；Web 不显示本地目录、加密/云同步开关或模型供应商 Key 编辑。浏览器仅在内存中持有 CSRF token，不使用 localStorage/IndexedDB 作为数据权威。

### 数据库角色与扩展

`db` 服务以镜像管理员角色 `postgres` 初始化空库（`deploy/db/init` 已打包进 `deploy/db/Dockerfile`，不使用 bind mount）：

1. `01-extensions.sql`：以 `postgres` 安装 `vector` 与 `pg_trgm`。
2. `02-app-role.sh`：按 `POSTGRES_USER`/`POSTGRES_PASSWORD` 创建**非超级用户**应用角色，令其拥有数据库与 `public` schema（可执行 DDL 迁移，但**不能** `CREATE EXTENSION`），并清除 `postgres` 的密码使其只能经容器本地 socket 访问。
3. `migrate` 以应用角色执行 `schema_migrations(name, checksum, applied_at)` + `pg_advisory_xact_lock` 的版本化 SQL 迁移；校验和不匹配会拒绝执行并退出非 0。Phase 1 的 `001_baseline.sql` 只校验扩展存在，不创建业务表。

需要管理员维护时：

```bash
docker compose -f compose.yaml exec db psql -U postgres -d loginote
```

`POSTGRES_USER` 不能设为 `postgres`（初始化脚本会拒绝，避免应用角色成为超级用户）。

## 3. 环境变量

完整变量表见 [env-reference.md](./env-reference.md)，示例见 `deploy/.env.example`。Phase 1 启动校验的变量：

| 变量 | 必填 | 默认 | 校验 |
|---|---|---|---|
| `LOGINOTE_PUBLIC_URL` | 是（示例有默认） | `http://localhost:8080` | 合法 `http`/`https` URL，不含凭据/路径/查询；`https:` 决定 Cookie 是否 `Secure` |
| `LOGINOTE_SESSION_SECRET` | 是 | — | 至少 32 字节，支持 base64/base64url/hex；拒绝 `CHANGE_ME*` 与过短值 |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | 是 | `loginote` / `loginote` / — | Compose 插值；密码请用 URL 安全字符 |
| `LOGINOTE_MAX_UPLOAD_BYTES` | 否 | `209715200` (200 MiB) | 正整数；Caddy `request_body max_size` 与 API 共用 |
| `LOGINOTE_WORKSPACE_QUOTA_BYTES` | 否 | `5368709120` (5 GiB) | 非负整数，`0` 表示不限 |
| `LOGINOTE_SESSION_TTL_DAYS` | 否 | `30` | 正整数 |
| `LOGINOTE_ACTIVATION_TTL_HOURS` | 否 | `168` | 正整数 |
| `LOGINOTE_HTTP_PORT` | 否 | `8080` | 仅 Compose：gateway 宿主端口 |
| `LLM_*` | 否 | — | Phase 4 启用；仅服务端读取，禁止 `VITE_` 前缀 |

非法配置会令 `api`/`worker`/`migrate` 启动即失败退出非 0，并输出不含秘密值的 JSON 错误行。

轮换：修改 `deploy/.env` 后 `docker compose -f compose.yaml up -d api worker`（模型 Key 轮换无需迁移）；轮换 `LOGINOTE_SESSION_SECRET` 会使现有会话失效（Phase 2 起）。

## 4. 网关与 HTTPS

- `deploy/caddy/Caddyfile`：`/srv/web` 静态资源（除 `/api`、`/api/*`、`/healthz`、`/readyz` 外的路径 SPA fallback 到 `index.html`，因此 `/api` 与 `/api/*` 永远不会回退到页面）；`/healthz`、`/readyz` 反代到 `api:3000`；`/api` 与 `/api/*` 反代，其中 `/api/v1/ai/*` 与 `/api/v1/jobs/*/events` 使用 `flush_interval -1` 关闭缓冲以支持 SSE（阶段 0 Spike 已验证）。`request_body { max_size {$LOGINOTE_MAX_UPLOAD_BYTES:209715200} }` 与 API 上限一致。
- 默认模式暴露明文 HTTP 8080，适配 localhost/内网/已有反向代理。
- **可选自动 HTTPS**：参考 `deploy/caddy/Caddyfile.https.example`（域名 + 80/443 + ACME）。复制为 `deploy/caddy/Caddyfile` 并将 compose 的 gateway `ports` 改为 `"80:80"`、`"443:443"`，同时把 `LOGINOTE_PUBLIC_URL` 设为 `https://<域名>`。
- 网关镜像（`deploy/gateway.Dockerfile`）多阶段构建 `dist-web` 并运行 `scripts/check-web-bundle.mjs` 静态扫描（禁止 Electron API、IndexedDB/localStorage 回退、桌面入口与 Key 模式）。
- 网关上传上限复现脚本：`node scripts/check-gateway-limits.mjs` 会构建并启动一次性 Compose 栈（`LOGINOTE_MAX_UPLOAD_BYTES=10240`、网关 +1 MiB、`LOGINOTE_EMBEDDER=fake`、临时端口），通过真实 Caddy 验证「恰好上限 201 / 超 1 字节 API 413 / 超网关上限 Caddy 413」后 `down -v` 清理。需要 Docker 与镜像构建权限，耗时数分钟；CI 可选在 docker-in-docker 作业中运行（默认单元测试不包含）。
- 资料上传：`gateway` 的 `request_body max_size` 读取 `LOGINOTE_GATEWAY_MAX_BODY_BYTES`（默认 `210763776` = 200 MiB + 1 MiB multipart 开销）；API 按 `LOGINOTE_MAX_UPLOAD_BYTES` 精确限制单文件字节数（流式计数，超限 413 并清理临时文件）。调大上传上限时需同时调大这两个值（网关值 ≥ 上传值 + 1048576）；工作区总量由 `LOGINOTE_WORKSPACE_QUOTA_BYTES` 控制（默认 5 GiB，0 不限）。
- 教材/渐进生成（Phase 7）：API 创建 `textbook.generate`/`progressive.generate` Job（同一项目单飞复用），Worker 多步流水线（蓝图→章节→质量；渐进为规划→逐页）逐章/逐页写入 `generated_artifacts`（`textbook`/`textbook_chapter`/`progressive_course`/`progressive_page`），检查点按输入哈希跳过已完成章节，重启/重试不重复生成；停止（`POST /textbook/jobs/:id/stop` 或 `/jobs/:id/cancel`）中止当前上游调用并在下一检查点停止；完成时若笔记版本未变化则回写 `notes.data.textbook`，否则保留生成物供客户端显式合并。生成物读取 `GET /generated-artifacts`（≥256 KiB 外置 Blob，读取透明）；Web 只读预览与 JSON 导出在前端完成，Mermaid 在浏览器渲染（无服务端渲染端点）。
- 检索嵌入（Phase 6）：`worker` 镜像包含可选依赖 `@xenova/transformers` + `onnxruntime-node`（`npm ci --include=optional`），`api` 镜像省略这些原生依赖与模型卷（`--omit=optional`）以保持精简。**架构**：生产环境 API 不加载 ONNX；`POST /rag/search` 通过内部请求/响应队列 `embed.query`（pg-boss，结果存 Job output，默认 10s 超时）请求 Worker 计算查询向量，超时/失败返回 `503 index_model_unavailable`（绝不 500）；`LOGINOTE_EMBEDDER=fake`（仅测试/CI）时 API 进程内直算。模型**必须**由运维预置到 `models` 卷的 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`（需 `config.json` + tokenizer + `onnx/*.onnx` 权重），Worker 启动预加载校验、绝不联网下载；缺失/损坏时 Worker 日志 `embeddingAvailable:false`、索引 Job 失败（安全提示）、搜索 `503`。`document.parse` 成功后自动入队 `document.index`；文档重建用 `POST /documents/:id/reindex`（幂等、并发安全），笔记用 `POST /notes/reindex`（`all=true` 覆盖项目与知识点笔记，分批返回 `remaining/truncated`）或由 delta 保存自动触发（源版本为服务端内容哈希）。
- 资料解析 Worker：`worker` 镜像基于 `node:22-bookworm-slim` 并包含 Python 3 + `python/requirements.txt`（PyMuPDF/pdfplumber/sympy）与 `python/pdf_extract.py`；PDF 抽取经受限子进程（最小环境变量、临时 cwd、ulimit 内存/CPU（默认 512 MiB，`LOGINOTE_PDF_MEMORY_LIMIT_MB`）、超时 `LOGINOTE_PARSE_TIMEOUT_MS`、取消/超时进程组 kill、stdout/stderr 上限、并发 `LOGINOTE_PARSE_CONCURRENCY`）。脚本路径按 dev/容器布局自动解析，可用 `LOGINOTE_PYTHON_SCRIPT` 覆盖。**产物权威**：已完成的结构化产物是解析结果的权威来源，原件 Blob 丢失不影响已完成资料的重试复用；若外置产物 Blob 损坏/缺失，资料标记为失败（需删除后重新上传）。内容下载在服务时重新校验 SHA-256，损坏 Blob 会中止传输并仅记录安全事件码。DOCX/PPTX 解压前校验 ZIP 中央目录（路径穿越/压缩炸弹/条目数/大小/加密）。Worker 以非 root `node` 用户运行，不接收 LLM Key 以外的额外秘密；出站网络隔离由部署网络策略保证。

## 4.1 桌面目录导入、工作区归档与维护命令（Phase 9，运维 CLI）

Phase 9 的所有命令都是**运维 CLI**（`apps/web-api/src/cli/*`），不在浏览器暴露管理接口；通过 `docker compose run --rm` 在 api/migrate 镜像内执行。镜像已包含编译后的 `dist/src/cli`（`import.js`、`verify.js`、`workspaceArchive.js`、`gc.js`）与 `dist/migrations`。这些命令只读取 `DATABASE_URL`、`LOGINOTE_FILES_DIR`、`LOGINOTE_PUBLIC_URL`、`LOGINOTE_SESSION_SECRET` 等既有变量，不解析 `LLM_*` 模型配置，也不输出任何 Key/路径/堆栈。

### 4.1.1 导入（`import`）

```bash
# 1) 只读挂载桌面数据副本，先 dry-run 输出报告（不写任何业务表）
docker compose -f compose.yaml run --rm --no-deps \
  -v /path/to/desktop-copy:/import:ro \
  -v "$PWD/reports:/reports" \
  api node dist/src/cli/import.js --source /import --user admin@example.com --dry-run --report /reports/dry-run.json

# 2) 正式导入（新工作区必须显式 --mode add；已有数据的工作区必须再传 --yes）
docker compose -f compose.yaml run --rm --no-deps \
  -v /path/to/desktop-copy:/import:ro \
  api node dist/src/cli/import.js --source /import --user admin@example.com --mode add --yes

# 3) 导入后校验（数量/正文哈希/父链/资料 SHA/生成物/敏感跳过/无 Key）
docker compose -f compose.yaml run --rm --no-deps \
  -v /path/to/desktop-copy:/import:ro \
  api node dist/src/cli/verify.js --source /import --user admin@example.com
```

- 参数：`--source <dir>`（只读副本，拒绝符号链接/`..`/越界；源文件全程不被修改）、`--user <email|id>`、`--workspace <uuid>`（须属于该账号）、`--dry-run`、`--report <path>`（不得写入源目录）、`--mode add|replace`、`--yes`、`--force`、`--batch-size 1–2000`（默认 250）。
- 退出码：`0` 成功/可导入无警告；`2` 有警告（未知字段、孤立 md、部分文件跳过、中断任务等）；`1` 不可导入或执行失败（缺 `vault/metadata.json`、源目录无效、权限错误、缺少 `--yes` 等）。正式导入成功固定返回 `0`，警告仍写入报告与 `import_runs.report`。
- **dry-run 不写任何业务表**，也不写 `import_runs`；报告字段含 `schemaVersion`、源指纹、`blocking`/`warnings`、`summary`（笔记/个人状态/user-state 文件/资料/rag/包/中断任务/敏感跳过/llm 供应商模型名）、`unknownFields`、`plannedRows`、`samples`、`reuse`。
- **幂等**：`import_runs` 以 `(workspace_id, source_fingerprint, mode)` 为键。同指纹同模式已有成功记录时，正式导入直接返回已有回执（不重复写业务表），`--force` 才重新执行；重跑 `add` 跳过已存在 id，`replace` 覆盖显式目标（笔记/资料/聚合/认知）并保留未知字段于 `legacy`。
- **敏感跳过**：`user-state/llm.json`（只报告供应商/模型名）、`community-*.json`、`resource-auth-containers.json`、`storage-config.json`、`vault-pending-snapshot.json`、`pending-note-index-cleanup.json`、`*.env`/凭据容器、Chromium `Cookies`/`Local Storage`/`IndexedDB`/`Cache`/`Code Cache`/`GPUCache`/`Session Storage`/`Service Worker` 等目录、`models/`、`python/`、`node_modules/`、日志/缓存/临时文件/向量索引文件。跳过匹配大小写不敏感；整目录前缀（含 Chromium 存储与运行环境目录）在遍历时直接剪枝（其中的符号链接被忽略、不跟随），这些内容不参与源指纹，排除在导入与报告中（不出现明文 Key）。
- **不执行任何源内 JS/Python**：场景包/H5P/交互图/包文件只按哈希保存为内容寻址 Blob 或 JSON artifact；进行中的教材/渐进任务导入为「已中断/待确认」，不自动续跑、不产生模型调用。
- **导入后重建**：正式导入提交后按幂等键（singletonKey `import:<id>`）入队作业：有桌面结构化产物的资料直接 `document.index`（按 document sha256 预置 `structured_document`，资料立即 `parsed`）；其余资料先 `document.parse`（成功后 worker 链式 `document.index`）；笔记 `note.index`。均由 worker 使用当前嵌入模型重建；导入事务本身不调用模型/解析。队列失败计数不阻塞导入（记录在 `import_runs.report.applied` 与 stdout）。
- **已发布桌面教材/课程**：已发布教材写成客户端可读的 `textbook` + `textbook_chapter` artifacts 并在笔记 `data.textbook` 写桌面兼容清单；渐进课程写入 `payload.pages[].artifactId`，`GET /progressive/courses/:projectNoteId` 返回页面。进行中任务仅有中断证据 artifact。产物 id 是带工作区盐与内容哈希的确定性 uuid（跨用户导入同一副本、同用户 replace 变更内容均不冲突）。
- **失败处理**：分批事务（默认 250 行/批）；某批失败只回滚该批，`import_runs` 记为 `failed` 并写入安全错误文本，可从已写入的 id 继续重跑。

### 4.1.2 工作区归档（`export` / `restore`）

```bash
# 导出某用户工作区（写宿主机备份目录；归档不含 env/Key/用量计费行）
docker compose -f compose.yaml run --rm --no-deps \
  -v "$PWD/backups:/backups" \
  api node dist/src/cli/workspaceArchive.js export --user admin@example.com --output /backups/workspace-admin.tar.gz

# 恢复到空目标工作区（默认拒绝非空；--mode replace 需同时 --yes）
docker compose -f compose.yaml run --rm --no-deps \
  -v "$PWD/backups:/backups:ro" \
  api node dist/src/cli/workspaceArchive.js restore --archive /backups/workspace-admin.tar.gz --user member@example.com
```

- 归档为 `tar.gz`：`manifest.json`（格式/版本、应用版本、迁移名与校验和、各表行数与 sha256、Blob 清单、派生索引计数）+ `tables/<table>.json` + `blobs/<xx>/<sha256>`。
- 导出表清单：`notes`、`note_user_states`、`user_settings`、`files`、`documents`、`document_note_bindings`、`generated_artifacts`、`learning_episodes`、`learning_events`、`review_records`、`cognition_items`、`cognition_relations`、`import_runs`。**导出/恢复都不含** `.env`、模型 Key、`llm_usage`/配额等计费数据、`audit_logs`、会话/激活码。
- 恢复：先校验归档条目（拒绝 `..`/绝对路径/符号链接/设备文件）、manifest 格式与迁移兼容、每表行数与 sha256、每个 Blob 的大小/sha256，**全部通过后**在单个事务中写入（失败则目标工作区保持原状），所有权列（file `created_by`、聚合/事件 `user_id`）改写为目标账号。目标非空需显式 `--mode replace --yes`（只清空该工作区的上述表）。归档中的全局主键（`files.id`/`generated_artifacts.id`/`import_runs.id`）若与库内其他工作区冲突，会改用新 uuid（文件/生成物 id 与 document→file 引用保持一致）。
- 恢复后派生索引为空，需由 worker 的 `document.index`/`note.index`/`document.parse` 重新建立；归档 manifest 记录导出时的派生行数供核对。

### 4.1.3 Blob 回收（`gc`）

```bash
# 查看宽限期外、无任何引用的 Blob（不删除）
docker compose -f compose.yaml run --rm --no-deps api node dist/src/cli/gc.js --older-than 7d --dry-run
# 实际删除
docker compose -f compose.yaml run --rm --no-deps api node dist/src/cli/gc.js --older-than 7d
```

- 引用来源：`files.sha256`（**含已软删除行**，删除后仍受保留期保护）与 `generated_artifacts.blob_sha256`；导出归档写出后权限收紧为 `0600`（含用户数据）。只有既无引用、且 mtime 超过宽限期（`30d`/`12h`/`30m`/`90s`，默认 `7d`）的对象才会被删除；`--dry-run` 只列出待删清单。GC 不读用户内容、不打印路径。

### 4.1.4 Phase 10 运维检查（`doctor` / `drill`）

```bash
# 上线前检查（只读；退出码非 0 表示不满足上线条件；--json/--report 输出机器可读报告 0600）
docker compose -f compose.yaml run --rm --no-deps \
  -e LOGINOTE_BACKUP_DIR=/backups -v "$PWD/backups:/backups:ro" \
  api node dist/src/cli/doctor.js --json

# 合成夹具隔离演练：dry-run→导入→校验→备份恢复→工作区归档恢复→检索抽样
docker compose -f compose.yaml run --rm --no-deps \
  -e LOGINOTE_DRILL_APP_DATABASE_URL=... \
  api node dist/src/cli/drill.js --admin-database-url <隔离集群管理串> --report /reports/drill.json
# Compose 生产没有 TCP 管理口令：预先建两个空库（见 operations.md），用外部空库模式
docker compose -f compose.yaml run --rm --no-deps -e LOGINOTE_PG_BIN=/usr/lib/postgresql/18/bin \
  -v "$PWD/reports:/reports" api node dist/src/cli/drill.js \
  --database-url postgres://loginote:<pw>@db:5432/drill_app \
  --restore-database-url postgres://loginote:<pw>@db:5432/drill_restore --report /reports/drill.json
```

`doctor` 检查数据库/迁移版本/待应用迁移、`files` 卷可写与剩余空间、备份目录、嵌入模型/worker_status、应用版本与 deploy 目录；`drill` 只在自己的临时数据库/目录中运行、结束后清理，绝不动生产库与源目录，报告不含 Key。运维手册见 [operations.md](./operations.md)。

### 4.1.5 本地等价命令

在 `apps/web-api` 下可用 npm 脚本运行同一入口（`--env-file-if-exists=.env`）：

```bash
npm run import -- --source /path/to/desktop-copy --user admin@example.com --dry-run
npm run verify-cli -- --source /path/to/desktop-copy --user admin@example.com
npm run export -- --user admin@example.com --output /tmp/workspace.tar.gz
npm run restore-workspace -- --archive /tmp/workspace.tar.gz --user admin@example.com
npm run gc -- --older-than 7d --dry-run
npm run doctor -- --json
npm run drill -- --admin-database-url <隔离集群管理串> --report /tmp/drill.json
npm run upgrade-check
```

## 5. 持久化卷

| 卷 | 挂载点 | 内容 |
|---|---|---|
| `pgdata` | `db:/var/lib/postgresql` | PostgreSQL 数据目录 |
| `files` | `api`/`migrate`/`worker:/data/files`、`backup` 同卷 | BlobStore 内容寻址文件（`sha256/<前两位>/<sha256>`）；导入 CLI 的临时 staging 也在此卷的 `tmp/` |
| `models` | `worker:/data/models` | 本地嵌入/语音模型（Phase 6 前由运维预置，不随仓库提供） |
| `caddy_data` | `gateway:/data` | Caddy 证书与状态 |
| `caddy_config` | `gateway:/config` | Caddy 配置缓存 |

> 警告：`docker compose down -v` 会删除以上全部卷（含数据库与用户文件），仅在确认要清空环境时使用；日常重启用 `docker compose -f compose.yaml restart` 或 `up -d`。

重建容器（`up -d --force-recreate`、升级镜像）不会删除命名卷中的数据。

## 6. 备份与恢复

`backup`/`restore` 由 API 镜像提供（`apps/web-api/src/backup.ts`），产出**单归档** `tar.gz`，包含：

- `manifest.json`：格式/版本（`loginote-web-backup` v1）、应用版本、已应用迁移名与校验和、数据库转储校验和、文件清单（路径/大小/sha256）。
- `database.dump`：`pg_dump --format=custom --no-owner --no-privileges`。
- `files/sha256/<xx>/<sha256>`：BlobStore 文件快照（仅 `sha256/` 内容寻址区；卷内 `.env`、临时文件等不会进入归档）。

**不包含** `.env`、模型 Key、会话密钥等任何环境变量（归档生成时仅连接数据库与读取文件清单）。

### 备份

```bash
cd deploy
mkdir -p backups
docker compose -f compose.yaml run --rm --no-deps \
  -v "$PWD/backups:/backups" migrate \
  node dist/src/backup.js backup /backups/loginote-$(date +%F-%H%M%S).tar.gz
```

建议在低写入窗口执行；归档写入宿主机备份目录，权限由运维控制（v1 不内置加密/定时，可用磁盘加密或 `age`/`restic` 外层保护）。cron 示例：

```cron
17 3 * * * cd /opt/loginote/deploy && docker compose -f compose.yaml run --rm --no-deps -v "$PWD/backups:/backups" migrate node dist/src/backup.js backup /backups/loginote-$(date +\%F).tar.gz >> backups/backup.log 2>&1
```

### 恢复到隔离环境（推荐演练流程）

恢复**拒绝**写入当前运行中的数据库或非空目标：需提供隔离的空库（已按 `db/init` 安装扩展、由应用角色拥有）与空文件目录。

`migrate` 服务默认以非 root 的 `node`（uid 1000）运行；在 Linux 上通过 `docker compose run --user "$(id -u):$(id -g)"` 以当前宿主用户身份运行恢复命令，这样绑定的宿主目录可写且恢复出的文件归属当前用户。`compose.yaml` 已为 `migrate` 服务设置 `extra_hosts: host.docker.internal:host-gateway`，因此 Linux 与 Docker Desktop 都可用 `host.docker.internal` 访问宿主上发布的隔离 PostgreSQL 端口。

```bash
# 1. 准备隔离空库（独立容器，发布到宿主 55440 端口；请使用随机口令）
docker run -d --name loginote-restore-pg \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=adminpw \
  -e POSTGRES_DB=loginote -e POSTGRES_APP_USER=loginote -e POSTGRES_APP_PASSWORD=apppw \
  -p 55440:5432 pgvector/pgvector:pg18
# 等待就绪（docker exec loginote-restore-pg pg_isready -h 127.0.0.1 -U postgres），
# 然后以管理员身份执行 deploy/db/init 的两个脚本创建扩展与受限应用角色：
docker exec -i loginote-restore-pg psql -v ON_ERROR_STOP=1 -U postgres -d loginote < db/init/01-extensions.sql
docker cp db/init/02-app-role.sh loginote-restore-pg:/tmp/02-app-role.sh
docker exec -e POSTGRES_KEEP_ADMIN_PASSWORD=1 loginote-restore-pg sh /tmp/02-app-role.sh

# 2. 创建一个空的宿主目录用于恢复文件，校验并恢复（在 api 镜像内执行）
mkdir -m 700 restore-files
docker compose -f compose.yaml run --rm --no-deps \
  --user "$(id -u):$(id -g)" \
  -e LOGINOTE_RESTORE_DATABASE_URL=postgres://loginote:\${POSTGRES_PASSWORD}@host.docker.internal:55440/loginote \
  -e LOGINOTE_RESTORE_FILES_DIR=/restore-files \
  -v "$PWD/backups:/backups:ro" \
  -v "$PWD/restore-files:/restore-files" \
  migrate node dist/src/backup.js restore /backups/loginote-2026-01-01.tar.gz

# 3. 演练结束后清理隔离环境
rm -rf restore-files && docker rm -f loginote-restore-pg
```

> 注意：隔离库发布到宿主 `55440` 端口（默认所有网卡），请仅在可信网络/演练期间使用并随后删除容器；若宿主有防火墙，限制该端口来源。恢复目标必须是空库与空目录；恢复后的文件位于 `restore-files/sha256/` 下，可复制到 `files` 卷用于新实例。

恢复流程：校验 tar 条目路径（拒绝 `..`/绝对路径/符号链接/非普通文件）→ 校验 `manifest.json` → 校验 `database.dump` sha256 → 校验归档迁移与当前程序迁移名/校验和一致 → 校验每个文件大小/sha256 与内容寻址一致 → 确认目标库仅含允许的扩展（`vector`、`pg_trgm`）且无其他对象 → `pg_restore --single-transaction --exit-on-error`（跳过目标已存在的扩展定义）→ 复制文件到目标目录。`LOGINOTE_RESTORE_DATABASE_URL` 与当前 `DATABASE_URL` 指向同一实例时拒绝执行。非空文件目录返回 `409`。

`pg_dump`/`pg_restore` 来自 API 镜像内的 PostgreSQL 18 客户端（`Dockerfile` 从 PGDG 安装）；本地命令行测试可用 `LOGINOTE_PG_BIN` 指定工具目录。

## 7. 本地开发与测试

```bash
# packages/core 单测与类型检查
cd packages/core && npm ci && npm run check && npm test

# apps/web-api 类型检查 + 使用一次性 PostgreSQL 18 容器运行集成测试
cd apps/web-api && npm ci && npm run check && npm run test:pg
# 已有测试库时：TEST_DATABASE_URL=... TEST_ADMIN_DATABASE_URL=... LOGINOTE_TEST_REQUIRE_DB=1 npm test

# Web 宿主构建（仅主入口，输出 dist-web）与静态扫描 / Key 模式扫描
node scripts/build-web.mjs
node scripts/check-web-bundle.mjs
node scripts/check-secrets.mjs dist-web
# CI 还会扫描变更与镜像内容，例如：
# node scripts/check-secrets.mjs --diff origin/main...HEAD
# node scripts/check-secrets.mjs --forbid-env-files /path/to/extracted-image
# 也可用环境变量选择目标：LOGINOTE_HOST_TARGET=web node scripts/build-vite.mjs
# 本地开发：LOGINOTE_HOST_TARGET=web node node_modules/vite/bin/vite.js --mode web

# 桌面构建回归（默认配置不变，输出 5 个 HTML 入口到 dist/）
node scripts/build-vite.mjs

# Web E2E 冒烟（系统 Chrome 或 CHROME_PATH）
cd apps/web-e2e && npm ci && npm run test:with-stack   # 需先构建 dist-web 与 apps/web-api/dist
```

Phase 10 发布/运维检查脚本（本地与 CI）：

```bash
node scripts/check-upgrade-safety.mjs        # 迁移只追加 + 历史 checksum 未变（deploy/migrations-manifest.json）
node scripts/check-log-safety.mjs --generate # 日志安全扫描器自检；--dir <workdir> 抽样 E2E 日志
node scripts/check-capabilities.mjs          # Web 能力白名单 + dist-web 无高级能力入口
node scripts/check-secrets.mjs --archive <backup.tar.gz>  # 备份/工作区归档不含 .env/凭据/Key
```

`scripts/test-with-pg.sh` 会启动临时 `pgvector/pgvector:pg18` 容器、执行 `deploy/db/init` 的两个脚本，并从镜像提取匹配的 PostgreSQL 18 `pg_dump`/`pg_restore` 供 backup/restore 测试使用；测试结束自动清理容器与临时目录。`tests/phase9-import.test.ts` 在同一套件内以合成脱敏夹具覆盖 dry-run（不写业务表/源目录不变）、正式导入（笔记/个人状态/资料/生成物/学习与认知映射、幂等/`--force`/拒绝与 `replace`）、敏感跳过与无 Key 泄露、校验工具（含篡改正文失败）、归档导出/恢复（隔离库、哈希/版本/修订保留、非空拒绝、损坏/穿越归档拒绝、跨账号拒绝）、GC（宽限期/引用/`--dry-run`）与符号链接拒绝。

## 8. 升级、回滚与排障

- **升级**：拉取新镜像/代码 → `docker compose -f compose.yaml up -d --build`；`migrate` 自动以事务 + advisory lock 应用新迁移，`api`/`worker` 等待其成功退出后启动。迁移遵循“先扩展、后收缩”，避免破坏回滚。
- **回滚**：将镜像 tag 恢复到上一版本并 `up -d`（不自动回退数据库迁移；需要回退数据时用升级前备份恢复到隔离库并核对）。`/readyz` 在迁移版本与代码不匹配时返回 503，可防止半升级状态对外服务。
- **排障**：
  - `docker compose -f compose.yaml logs migrate`：查看迁移是否因校验和/权限失败。
  - `GET /readyz` 的 `error.details.failed` 列出 `database`、`migrations`、`storage` 中失败项。
  - `api`/`worker` 日志为 JSON 行，仅含 `requestId`、方法、路由模板、状态、耗时、错误码与事件名，不记录请求体/密钥/SQL。
  - 修改 `.env` 后需 `docker compose -f compose.yaml up -d api worker` 使新配置生效。

## 9. 已知限制（Phase 1–10）

- 已交付（阶段 2–8）：本地账号/一次性激活/会话、管理员账号管理、私有工作区、`settings`/`profile`/`knowledge_lifecycle` 聚合、Web 登录/激活/设置界面、笔记工作台（`/api/v1/notes*` 整库读取与个人状态合并、`POST /notes/delta` 带 `baseVersions` 事务与 409 冲突、个人状态/阅读位置补丁、笔记 JSON 导出与导入预览/事务恢复；Web 端 409 冲突对话框（重新加载/另存副本/保留草稿）、`BroadcastChannel('loginote-vault')` 同浏览器标签刷新与聚焦重拉），以及服务端模型治理（`.env` 4 种 apiType 供应商与 workflow 绑定、`/api/v1/llm/config` 只读元数据、`plan-generation`/`study-task-generation` SSE 网关与取消、`llm_usage` 用量与月度配额/并发/速率限制、`llm_preference` 默认模型偏好、pg-boss Job 查询/取消预留端点、Web 只读模型设置与计划生成/学习任务生成界面），以及资料库（`files`/`documents`/`document_note_bindings`/`generated_artifacts` 迁移、流式 multipart 上传与工作区配额、SHA-256 内容寻址 BlobStore、MIME/magic/文件名校验、列表/详情/分类/项目绑定/软删除、鉴权内容下载、pg-boss `document.parse` Worker 与受限 PDF 子进程、DOCX/PPTX ZIP 安全校验、结构化文档产物（>256 KiB 外置 Blob）、Job 进度 SSE、`POST /documents/:id/parse` 重试、Web 资料工作台与 `resource_state` user-state kind）。资料分块/向量检索/引用重排已交付（Phase 6）；教材/渐进课程已交付（Phase 7）；学习闭环（简测/复习/认知确认/读模型/报告导出，迁移 009）已交付（Phase 8）。桌面目录导入、工作区归档与 Blob GC 已交付（Phase 9，运维 CLI，见 §4.1）；正式切换、用户/运维签收与升级回滚演练属 Phase 10。未迁移能力在 Web 构建中隐藏（`src/host/capabilities.ts` 白名单）。
- **模型配置**：所有 `LLM_*` 变量仅在服务端读取；API Key/baseURL 绝不返回浏览器或写入日志。缺失或无效配置只会让 AI 不可用（`/llm/config` 返回 `available:false` 与 `missingReason`），不阻塞启动和笔记。`deploy/.env.example` 中模型块默认注释，填写真实 Key 后重启 `api`/`worker` 生效；`CHANGE_ME`/`REPLACE_ME` 或以它们开头且紧跟 `_`/`-` 的占位 Key 视为未配置，供应商 id 不能仅相差 `-`/`_`（会映射到同一 env 前缀）。`LLM_WORKFLOW_BINDINGS_JSON` 支持 `{"plan-generation":"providerId"}` 与 `{"plan-generation":{"provider":"id","model":"modelId"}}`（已迁移 workflow：`plan-generation`、`study-task-generation`、`textbook-blueprint`、`textbook-chapter`、`textbook-quality`、`progressive-plan`、`progressive-page`、`quick-check-generate`、`quick-check-evaluate`、`review-tutor`、`review-scoring`）；未显式绑定的工作流可使用用户的 `llm_preference`（仅白名单内模型）或默认供应商/模型（教材/渐进 Job 同样按 workflow id 解析并记录 `llm_usage.workflow_id`）。配额 `LLM_USER_MONTHLY_TOKEN_QUOTA`（0=不限；并发启动前在数据库内预占额度，边界并发不会越限；教材/渐进 Job 创建前预检并返回 429 `quota_exceeded`，Job 内每次模型调用按调用预检/封顶/释放，中途耗尽任务终止不重试）、并发 `LLM_USER_MAX_CONCURRENT_STREAMS`、速率 `LLM_USER_REQUESTS_PER_MINUTE`、上游超时 `LLM_STREAM_FIRST_BYTE_TIMEOUT_MS`/`LLM_STREAM_IDLE_TIMEOUT_MS`/`LLM_STREAM_TOTAL_TIMEOUT_MS` 均可调；workflow SSE 幂等由数据库原子预占（并发同 key 仅一次上游调用），失败/取消后自动释放可重试。`models` 卷本阶段不使用，Phase 6 前由运维预置。资料上传/解析相关变量：`LOGINOTE_MAX_UPLOAD_BYTES`、`LOGINOTE_GATEWAY_MAX_BODY_BYTES`、`LOGINOTE_WORKSPACE_QUOTA_BYTES`、`LOGINOTE_PYTHON_BIN`、`LOGINOTE_PARSE_TIMEOUT_MS`、`LOGINOTE_PARSE_CONCURRENCY`；`deploy/.env.example` 中模型块默认注释，资料上传仍可用（解析不依赖 LLM）。
- Web 宿主在线优先：无 IndexedDB/localStorage 数据回退；服务器不可达时仅显示错误页。
- 备份不内置定时/加密；恢复需人工准备隔离环境并切换服务。
- 镜像仅包含生产依赖与编译后的 `dist/src`（不含测试文件、源代码映射与测试夹具），`build` 使用 `apps/web-api/tsconfig.build.json`。
- `models` 卷为空；Phase 6 前需由运维预置嵌入模型。
- Worker 消费 `document.parse`（Phase 5）；其他长任务队列在后续阶段接入。
- 仅支持 Linux amd64 单机；不承诺 arm64 或 Docker Desktop 生产使用。
