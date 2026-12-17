# Web API / DTO / 错误与并发约定（阶段 0）

> 状态：阶段 0 契约设计。适用于 `apps/web-api`（Fastify + Zod + `pg` 原生 SQL）与前端 `src/host/web` 适配层。
> 相关决策：ADR-0002（workflow 网关 + 服务端 Job）、ADR-0007（整库读 + 增量写 + 409）、ADR-0008（user-state 三类落库）、ADR-0006（模型治理）。
> 约定沿用 `apps/community-api`（`src/http.ts`、`src/errors.ts`）的响应包、错误码、安全头与幂等模式。

## 1. 通用约定

### 1.1 基础路径与网关

- API 统一前缀：`/api/v1`（由 Caddy 反代到 `api` 内部端口）。
- 健康检查（不在 `/api/v1`、不要求登录）：`GET /healthz`（存活）、`GET /readyz`（检查数据库连接/迁移版本/存储可写）。
- 所有响应带 `X-Request-Id`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Vary: Origin`。
- 请求/响应类型与校验 schema 放 `packages/core`，前端与 API 共用（Zod）。

### 1.2 响应包与错误

成功：`{ "ok": true, "value": <payload>, "requestId": "<uuid>" }`
失败：`{ "ok": false, "error": { "code": "<code>", "message": "<中文可读>", "retryable": false, "retryAfterSeconds"?: n, "details"?: {...} }, "requestId": "<uuid>" }`

- `code` 为稳定机器码（见 §7）；`message` 面向用户，不泄露内部路径/堆栈/其他账号内容。
- 未认证统一 `401 authentication_required`，不暴露用户是否存在；越权统一 `403 forbidden` 或 `404 not_found`（资源不存在与无权访问同形，避免枚举）。
- 校验失败统一 `400 invalid_request` / `422 validation_failed`，`details.issues` 可带字段路径。

### 1.3 认证、Cookie、CSRF 与 Origin

- 会话 Cookie：
  - `LOGINOTE_PUBLIC_URL` 为 `https:` → `__Host-loginote_session`，`HttpOnly; SameSite=Lax; Path=/; Secure`。
  - 明文 HTTP（localhost/内网）→ `loginote_session`，`HttpOnly; SameSite=Lax; Path=/`（不设 `Secure`）。
- 会话 token 只存 `SHA-256(token)` 于 `sessions.token_hash`；登录/激活时轮换；`sessions.csrf_token` 每会话一个。
- 所有非 `GET/HEAD/OPTIONS` 请求必须带 `Origin` 且在允许来源内（`LOGINOTE_PUBLIC_URL` 的 origin）；已认证的变更请求还必须带 `X-CSRF-Token`（来自会话 DTO）。
- 需要幂等的变更请求必须带 `Idempotency-Key`（见 §1.4）；缺失返回 `400 idempotency_required`。
- 会话默认 30 天绝对过期（可由环境变量调整）；管理员停用账号立即撤销该用户全部会话。
- 密码：12–128 字符，`node:crypto` scrypt（与 `apps/community-api/src/security.ts` 相同 OWASP 32MiB 配置）；登录失败返回统一 `401 authentication_failed`。
- 登录/激活/敏感写接口复用速率限制器（按 IP/账号维度）。

### 1.4 幂等

- 请求头：`Idempotency-Key`（客户端生成的 UUID/随机串，长度 8–128）。
- 服务端按 `(user_id, operation, idempotency_key)` 保存最近结果（建议保留 ≥24h，按 `Idempotency-Key` 的唯一约束在事务中落库）。
- 同 key + 同请求体 → 返回首次结果（相同状态码/`value`）；同 key + 不同请求体 → `409 idempotency_conflict`。
- 适用：笔记 delta 写、导入/恢复、激活码生成、workflow 启动（防重复计费）、后续 Job 创建。

### 1.5 版本与并发

- 服务端管理的版本列 `version`（整数，初始 1，每次成功写入 +1）。
- 所有条件更新必须带 `expectedVersion`（或映射字段 `baseVersions`）；不匹配返回 `409 version_conflict`，`error.details.conflicts = [{ id, expectedVersion, currentVersion }]`。
- 不自动合并，不静默覆盖（ADR-0007）；前端弹窗提示重新加载或另存副本。
- 多标签同浏览器用 BroadcastChannel 通知；跨设备靠窗口聚焦/可见刷新；v1 不做变更推送 SSE。

### 1.6 SSE（模型流 / Job 进度）

- 响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`；网关对 SSE 路径关闭缓冲（Caddy `flush_interval -1`，阶段 0 已验证）。
- 事件格式：`event: <name>\ndata: <JSON>\n\n`；注释心跳 `: ping\n\n` 每 15s。
- 模型流事件沿用现有 `StreamChunk` 语义：`chunk`（`type: 'content' | 'diagnostics' | 'activity' | 'response'`）、`end`、`error`；首个事件 `stream` 返回 `{ streamId }`。
- 浏览器取消：`POST /api/v1/ai/streams/:streamId/cancel`（或断开连接）；服务端在下一个检查点停止上游调用，不继续计费。

## 2. 认证与账号（阶段 1）

| 方法与路径 | 认证 | 说明 |
|---|---|---|
| `POST /api/v1/auth/sign-in` | 匿名（需 Origin） | `{ email, password }` → 设置 Cookie，返回会话 DTO；失败 `401 authentication_failed` |
| `POST /api/v1/auth/sign-out` | 会话 + CSRF | 撤销当前会话，清 Cookie |
| `POST /api/v1/auth/activate` | 匿名（需 Origin + 速率限制） | `{ code, password }` → 激活账号/设置密码并登录；一次性激活码 |
| `GET /api/v1/auth/session` | 可选 | 返回 `{ kind: 'authenticated', user: { id, email, displayName, role }, workspace: { id, name }, csrfToken, expiresAt }` 或 `{ kind: 'guest' }` |

**初始化**：空库启动时，若 `LOGINOTE_BOOTSTRAP_ADMIN_EMAIL` / `LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD` 存在，创建管理员及其私有工作区；已有用户后忽略并打印警告。无默认密码、无公开注册。

**管理员接口**（`role = admin`，只管理系统与账号，不提供读取他人学习内容的接口）：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/admin/users` | 账号列表（id、email、displayName、role、status、createdAt） |
| `POST /api/v1/admin/users` | 创建账号（pending），返回一次性激活码 `{ user, activationCode, expiresAt }`（仅返回一次） |
| `POST /api/v1/admin/users/:id/activation-code` | 重新生成激活码（撤销旧码） |
| `POST /api/v1/admin/users/:id/disable` / `enable` | 停用/启用；停用撤销全部会话 |
| `PATCH /api/v1/admin/users/:id` | 修改显示名/角色（不可读取学习内容） |

激活码：32 随机字节，只存哈希，一次性，默认 7 天过期（`LOGINOTE_ACTIVATION_TTL_HOURS`，默认 168）。

## 3. 工作区与 user-state 聚合（阶段 1–5）

- v1 每用户恰有一个私有工作区（`workspaces(id, owner_user_id, name, created_at, updated_at)`）；不建 `workspace_members`，无共享/协作。
- 请求中的用户/工作区始终由会话解析，不接受客户端传 `ownerId/accountId/workspaceId`。

版本化 JSONB 聚合端点（阶段 1 开放 `settings`、`profile`、`knowledge_lifecycle`；后续阶段按能力开放 `style_*`、`wordcloud`、`resource_state`）：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/user-state/:kind` | 返回 `{ kind, value, version }`；不存在时返回默认值与 `version: 0` |
| `PUT /api/v1/user-state/:kind` | `{ value, expectedVersion }`（`expectedVersion: null` 表示仅创建）；返回 `{ version }`；冲突 `409 version_conflict` |

- `settings` 读取时剥离 `localOnly`、`enableEncryption`、`encryptionPassword`、`cloudSyncEnabled`；写入时服务端拒绝或忽略这些字段（Q27）。
- `llm_preference`（白名单内默认模型选择）在阶段 2 开放；不保存供应商/Key。
- 追加型记录（`learning_episodes`、`review_records`、流统计事件、Agent 审计）在阶段 3+ 提供 append 端点，要求客户端稳定事件 id 做幂等。

## 4. 笔记（阶段 1，ADR-0007）

### 4.1 DTO

`NoteDto = NoteItem（保留现有字段名与旧 id） + { version: number }`。`GET /api/v1/notes` 返回当前用户工作区中所有未删除笔记，并合并当前用户的 `note_user_states`（`pinned`、收藏、DSR 状态、问题、复述等个人字段，语义同桌面 `mergeNote`）。

```json
{ "notes": [ { "...NoteItem": "…", "version": 3 } ], "knowledgeLifecycle": { } }
```

### 4.2 读取

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/notes` | 整库读取（v1 不分页；保留旧 id；每篇带 `version`；合并个人状态） |
| `GET /api/v1/notes/knowledge-lifecycle` | 知识生命周期状态（等价桌面 `vault:knowledge-lifecycle`，也可随整库读取返回） |

### 4.3 增量写（兼容 `VaultNotesDelta`）

`POST /api/v1/notes/delta`（`Idempotency-Key` 必填；需 CSRF/Origin）

请求在现有 `VaultNotesDelta` 形态上补充基版本：

```json
{
  "baseVersions": { "note-id-1": 3, "note-id-2": null },
  "upserts": [ { "note": { "…NoteItem": "…" }, "before": { "…NoteItem": "…" } } ],
  "removed": [ { "id": "note-id-2", "before": { "…NoteItem": "…" } } ],
  "derivedLinks": [ { "id": "note-id-3", "links": [], "expectedUpdatedAt": "…", "expectedTitle": "…" } ],
  "knowledgeMerges": [ { "sourceId": "s", "targetId": "t" } ]
}
```

- `baseVersions` 必须覆盖本次所有涉及的笔记 id（含 `derivedLinks`/`removed`/`knowledgeMerges`）；`null` 表示期望不存在（创建）。
- 服务端在一个事务内校验全部 `baseVersions`：任何一个不匹配则整体不写入，返回 `409 version_conflict` 与冲突列表。
- 成功：写入 `notes` + `note_user_states`（按 `splitSharableFields`/`splitUserStateFields` 拆分），递增版本；`removed` 软删除（`deleted_at`）；返回 `{ applied: { upserts: [{ id, version }], removed: [...], derivedLinks: [...] } }`。
- 请求大小/条数上限沿用桌面校验（`upserts.length + removed.length + derivedLinks.length ≤ 20000`，单篇字段校验同 `validateVaultNotesDelta`）。

### 4.4 个人状态补丁/阅读位置

| 方法与路径 | 说明 |
|---|---|
| `POST /api/v1/notes/personal-state` | 批量补丁当前用户的 `note_user_states`：`{ patches: [{ noteId, fields, expectedVersion? }] }`（`expectedVersion` 缺省时按当前版本条件更新）；返回新版本；冲突 409 |
| `POST /api/v1/notes/reading-positions` | 批量更新教材阅读位置（`TextbookReadingUpdate[]`），语义与 `vault:save-reading-positions` 一致，写入 `note_user_states` |

### 4.5 笔记 JSON 导入 / 导出（Q30）

- 导出：前端可从已加载的整库生成与桌面相同的 JSON（或提供 `GET /api/v1/notes/export`）；格式兼容 `NoteBackupPanel` 导出的 `NoteItem[]`。
- 校验与预览复用 `packages/core` 的 `parseNoteJsonBackup` / `noteBackupPreview`（≤50MB，1–10,000 篇，重复 id 拒绝）。

| 方法与路径 | 说明 |
|---|---|
| `POST /api/v1/notes/import/preview` | body 为备份 JSON（`Content-Type: application/json`，≤50MB）；返回 `{ total, added, existing, invalid? }`（基于当前工作区 id 比较） |
| `POST /api/v1/notes/import/restore` | `Idempotency-Key` 必填；`{ notes: NoteItem[], mode: 'missing' \| 'replace', expected?: NoteItem[] }`；事务内执行：拆分可分享/个人字段、保留旧 id、未知字段入 `legacy`、`replace` 仅覆盖同 id 笔记并递增版本；返回 `{ added, replaced, skipped }` |

## 5. 模型配置与 AI workflow（阶段 2）

### 5.1 模型元数据（无敏感信息）

`GET /api/v1/llm/config` → 仅返回非敏感元数据：

```json
{
  "available": true,
  "defaultProvider": "deepseek",
  "providers": [ { "id": "deepseek", "name": "DeepSeek", "models": ["deepseek-chat"], "defaultModel": "deepseek-chat", "visionModels": [] } ],
  "workflows": [ { "id": "plan-generation", "provider": "deepseek", "model": "deepseek-chat" } ],
  "defaultModelWhitelist": [ { "provider": "deepseek", "model": "deepseek-chat" } ],
  "missingReason": null
}
```

- **绝不返回** API Key、baseURL 或供应商原始配置；配置缺失时 `available: false` + `missingReason`，AI 功能禁用但笔记可用。
- 用户默认模型偏好通过 `PUT /api/v1/user-state/llm_preference` 保存在白名单内。

### 5.2 workflow 调用（同步交互式）

`POST /api/v1/ai/workflows/:workflowId/stream`（`Idempotency-Key` 必填；需 CSRF/Origin；返回 SSE）

- 请求体为该 workflow 的类型化领域输入（由 `packages/core` 的 workflow 输入 schema 校验），**不接受** `systemPrompt`、`provider`、`baseURL`、`apiKey`、`model`（模型由服务端按绑定/白名单决定）。未知字段返回 `400 invalid_request`。
- 阶段 2 仅开放已迁移 workflow（计划生成 `plan-generation`、学习任务生成 `study-task-generation`）；其余 workflowId 返回 `404 not_found`（Web UI 同时隐藏入口）。
- 服务端负责：读上下文/记忆、渲染提示词模板、选择供应商与模型、预算/输出上限、配额与 `llm_usage` 记录、上游错误映射。
- 首个 SSE 事件 `stream` 带 `streamId`；后续 `chunk`/`end`/`error`；取消：`POST /api/v1/ai/streams/:streamId/cancel`。
- 超配额：`429 quota_exceeded`（`Retry-After`），限流：`429 rate_limited`；未配置模型：`503 llm_not_configured`。

### 5.3 服务端 Job（长任务/状态变更，阶段 2 起预留）

长任务（教材、渐进学习、资料解析/索引、计划生成 Job 化时）通过业务端点创建 Job（`Idempotency-Key`）：

- `GET /api/v1/jobs/:id` → `{ id, kind, status: 'queued'|'running'|'succeeded'|'failed'|'cancelled', progress, error?, resultRef?, createdAt, updatedAt }`
- `POST /api/v1/jobs/:id/cancel`（幂等）→ 取消请求；Worker 在检查点停止后续模型调用。
- 进度 SSE（阶段 3+）：`GET /api/v1/jobs/:id/events`（GET + 会话 Cookie；或复用 workflow SSE 约定）。
- Job 带幂等键、租约/心跳、重试上限；同一业务幂等键不重复计费。

## 6. 阶段 3+ 预留端点形状（示意，未实现）

- 资料库：`POST /api/v1/documents`（上传，流式 ≤200MiB）、`GET /api/v1/documents`、`GET /api/v1/documents/:id`、`GET /api/v1/documents/:id/content`（鉴权下载/预览，替代 `loginote-document://`）、`PATCH /api/v1/documents/:id`（分类/绑定）、`DELETE /api/v1/documents/:id`、`POST /api/v1/documents/:id/reindex`、`POST /api/v1/rag/search`。
- 教材/渐进学习：业务端点创建 Job，结果读 `generated_artifacts`。
- 认知/复习：`/api/v1/cognition/*`（预览→确认写入由服务端校验）、`/api/v1/review/*`（append-only 事件 + 幂等）。
- Agent（阶段 6）：服务端会话/工具/审批/预算，不复用浏览器工具循环。

## 7. 错误码表

| code | HTTP | 含义 |
|---|---|---|
| `authentication_required` | 401 | 未登录/会话失效 |
| `authentication_failed` | 401 | 登录失败（不区分账号不存在/密码错误） |
| `origin_forbidden` | 403 | Origin 不在允许列表 |
| `csrf_invalid` | 403 | CSRF token 缺失/不匹配 |
| `forbidden` | 403 | 无权限（角色/工作区） |
| `not_found` | 404 | 资源不存在或无权访问（不枚举） |
| `invalid_request` | 400 | 请求格式/字段错误（含未知字段） |
| `validation_failed` | 422 | 业务校验失败（`details.issues`） |
| `invalid_json` | 400 | JSON 解析失败 |
| `payload_too_large` | 413 | 超过上传/请求大小限制 |
| `unsupported_media_type` | 415 | Content-Type 不支持 |
| `idempotency_required` | 400 | 缺少 `Idempotency-Key` |
| `idempotency_conflict` | 409 | 同 key 不同请求体 |
| `version_conflict` | 409 | 版本不匹配（`details.conflicts`） |
| `activation_invalid` | 400 | 激活码无效/过期/已使用 |
| `account_disabled` | 403 | 账号已停用 |
| `rate_limited` | 429 | 触发速率限制（`retryAfterSeconds`） |
| `quota_exceeded` | 429 | 模型用量配额超限（`retryAfterSeconds`） |
| `llm_not_configured` | 503 | 服务端未配置模型/AI 不可用 |
| `llm_upstream_error` | 502 | 模型供应商错误（安全映射，不泄露 Key/内部响应） |
| `job_not_found` | 404 | Job 不存在/无权 |
| `internal_error` | 500 | 未预期错误（不泄露内部细节） |

## 8. 安全与日志

- 日志只记 `requestId`、方法、路由模板、状态、耗时、错误码、用户/工作区 id 的不可逆短哈希（按需）；**不记录**正文、完整提示词、模型输出、密码、Key、激活码。
- 错误响应不包含堆栈、SQL、文件路径、上游原始响应或是否存在的其他用户资源。
- 所有列表/上传/导入有大小/条数上限；JSON 请求默认 ≤256KB（导入预览/恢复例外：≤50MB，流式读取并校验 Content-Length）。
