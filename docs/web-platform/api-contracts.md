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

实现补充（阶段 2）：
- 登录/激活/管理写接口统一校验 `Origin`（等于 `LOGINOTE_PUBLIC_URL` 的 origin），已认证变更校验 `X-CSRF-Token`；`POST /api/v1/admin/users`、`/activation-code`、`/disable`、`/enable`、`PATCH /api/v1/admin/users/:id` 均要求 `Idempotency-Key`（同一 key 重放原响应，包括创建时返回的激活码）。
- 账号状态：`pending`（待激活）→ `active`（已激活）→ `disabled`（停用，立即撤销全部会话与未使用激活码）。`enable` 对有密码的账号恢复为 `active`，否则 `pending`。
- 含激活码的幂等重放（`POST /api/v1/admin/users`、`/activation-code`）：激活码仍有效时重放原响应（含同一激活码）；一旦激活码被使用、撤销或过期，重放返回 `activationCode: null, activationCodeUnavailable: true`（同时数据库中的旧明文被清除），不会生成新账号/新码。`idempotency_results` 记录保留 24 小时后在下一次幂等写入时机会式清理。
- 重新生成激活码（`/activation-code`）同时撤销旧码与全部会话并将账号置为 `pending`（用于重置密码）；对已停用账号返回 `409 invalid_account_state`（不会静默解除停用，需先启用）；停用/降级/重置最后一个启用管理员返回 `400 last_admin_protected`。同一邮箱并发创建只有一个成功，其余返回 `409 email_exists`（不返回 500）。
- 管理写接口（创建/重新生成/停用/启用/修改）按操作者限流（60 次/分钟），超限 `429 rate_limited`（带 `Retry-After`）。
- 创建重复邮箱（大小写不敏感）返回 `409 email_exists`。`GET /api/v1/admin/users` 返回 `{ users: [{ id, email, displayName, role, status, createdAt }] }`，绝不包含密码哈希或激活码。
- 登录失败/待激活账号统一 `401 authentication_failed`；停用账号登录 `403 account_disabled`。登录/激活按 IP 与账号邮箱限流，超限 `429 rate_limited`（带 `Retry-After` 与 `retryAfterSeconds`）；账号桶以 `sha256(lower(email))` 为键（不存明文邮箱，也不受邮箱长度影响）。
- 客户端 IP 取自 Fastify `trustProxy`：默认只信任 `LOGINOTE_TRUSTED_PROXY_CIDRS`（默认 `loopback,linklocal,uniquelocal`，覆盖 Caddy 内部网络）转发的 `X-Forwarded-For`；非受信直连对端伪造的 `X-Forwarded-For` 被忽略。可设为 `none` 禁用代理信任或指定 CIDR 列表。
- 会话 token 以 `HMAC-SHA256(LOGINOTE_SESSION_SECRET, "loginote-web-session:v1:" + token)` 存于 `sessions.token_hash`；轮换 `LOGINOTE_SESSION_SECRET` 后全部现有会话立即失效。激活码仍为 32 随机字节的 SHA-256 哈希（一次性随机值，无低熵风险）。
- `PUT /api/v1/user-state/:kind` 请求体为 `{ value, expectedVersion }`（严格字段）：`expectedVersion: null` 仅创建（无行时 version=1，已有行 409）；整数必须等于当前版本（+1），否则 `409 version_conflict`，`details` 同时含 `kind`、`currentVersion`、`expectedVersion` 与 `conflicts:[{ id, expectedVersion, currentVersion }]`；`settings` 写入时剥离 `localOnly/enableEncryption/encryptionPassword/cloudSyncEnabled`，读取也永不返回。未知 kind 返回 404。`profile` 形状为 `{ profile: object|null, conceptAliasMap: Record<string,string> }`，`knowledge_lifecycle` 为 `{ version: 1, entries: [] }`。

## 3. 工作区与 user-state 聚合（阶段 1–5）

- v1 每用户恰有一个私有工作区（`workspaces(id, owner_user_id, name, created_at, updated_at)`）；不建 `workspace_members`，无共享/协作。
- 请求中的用户/工作区始终由会话解析，不接受客户端传 `ownerId/accountId/workspaceId`。

版本化 JSONB 聚合端点（阶段 1 开放 `settings`、`profile`、`knowledge_lifecycle`；后续阶段按能力开放 `style_*`、`wordcloud`、`resource_state`）：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/user-state/:kind` | 返回 `{ kind, value, version }`；不存在时返回默认值与 `version: 0` |
| `PUT /api/v1/user-state/:kind` | `{ value, expectedVersion }`（`expectedVersion: null` 表示仅创建）；返回 `{ version }`；冲突 `409 version_conflict` |

- `settings` 读取时剥离 `localOnly`、`enableEncryption`、`encryptionPassword`、`cloudSyncEnabled`；写入时服务端拒绝或忽略这些字段（Q27）。
- `llm_preference`（白名单内默认模型选择）在阶段 2 开放；不保存供应商/Key。阶段 4：写入（PUT）要求 AI 当前已配置，否则 `503 llm_not_configured`；GET 始终返回默认 `{provider:null,model:null}` version 0。
- `resource_state`（桌面 `resource-state.json`：`{version:1, feedback:{}, health:{}, discoveryPreferences:{}}`）在阶段 5 开放；默认值 `{}`（version 0），校验允许空对象或桌面结构（`version` 若存在须为 1，`feedback/health/discoveryPreferences` 若存在须为对象），其他形态 `422 validation_failed`。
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
- 实现补充（阶段 3）：
  - `baseVersions` 必须覆盖本次 delta 涉及的全部 id（`upserts`/`removed`/`derivedLinks`/`knowledgeMerges` 的 source 与 target），缺失返回 `422 validation_failed`（`details.issues[].path = 'baseVersions'`）。`null` 期望不存在；整数必须等于当前 `notes.version`；不匹配/大小写冲突时整个事务回滚并返回 `409 version_conflict`，`details.conflicts = [{ id, expectedVersion, currentVersion }]`，可选 `details.reason`：`baseline_mismatch`、`id_case_conflict`、`note_deleted`（软删除的 tombstone 仍视为存在，delta 不会静默复活；`derivedLinks` 基线不符为 `derived_links_baseline`；并发字段修改为 `field_conflict`）。
  - 字段语义：`upserts[].before` 为该笔记上次确认基线；服务端只应用 `before → after` 之间变化的字段，未知旧字段保留在 `legacy` 并在读取时恢复；`links/backlinks` 为派生字段（由服务端按标题/别名重算，不递增版本）。
  - 软删除后 `removed` 返回新版本；`derivedLinks` 只允许对未删除笔记使用并校验 `expectedTitle`/`expectedUpdatedAt`；`knowledgeMerges` 必须对应本次 `removed` 的知识笔记 source 与 `upserts` 的知识笔记 target（同桌面校验），并在同一事务更新 `user_settings` 的 `knowledge_lifecycle`（`nextKnowledgeLifecycle` 语义）。
  - `POST /api/v1/notes/personal-state`：`patches[].fields` 仅允许 `USER_STATE_FIELDS` 与 `argumentFlowStructures`（其他字段 `422 validation_failed`）；值为 `null` 表示删除该字段；`expectedVersion` 可省略（同一事务锁定读取当前版本）或指定（不符 `409 version_conflict`）；响应 `{ versions: [{ noteId, version }] }`；每次成功写入在同一事务递增 `notes.version` 并同步 `note_user_states.version`。
  - `POST /api/v1/notes/reading-positions`：`updates = [{ noteId, state: { revisionId, lastReadAt, blockAnchor?, scrollTop? } }]`，仅允许 `project` 笔记且 `textbook.revisionId` 一致（否则 `409 version_conflict`；非项目笔记 `422`）；同一修订中 `lastReadAt` 更旧的更新被忽略（版本不变）；响应 `{ versions: [{ noteId, version }] }`。
  - 导入：`POST /api/v1/notes/import/preview` 与 `/restore` 需要已认证 + Origin + CSRF（restore 另需 `Idempotency-Key`），请求体上限默认 50 MiB（`LOGINOTE_IMPORT_MAX_BYTES` 可调低，超限 `413 payload_too_large`）。`preview` 返回 `{ total, added, existing }`（与工作区全部行比较，含已软删除 tombstone）。`restore` 的 `mode='missing'` 跳过已存在 id（含 tombstone）；`mode='replace'` 仅替换/复活备份中出现的已有 id 并递增版本，且当提供 `expected` 时以其为预览基线（忽略 `links/backlinks/version` 的规范修订）比对当前状态，不一致返回 `409 import_baseline_changed`；循环父链 `422`；大小写 id 冲突 `409 version_conflict`（`details.reason='id_case_conflict'`）；响应 `{ added, replaced, skipped }`。
  - 笔记写接口按用户限流（delta 240/分、personal-state 与 reading-positions 300/分、import 30/分），超限 `429 rate_limited`。
  - 字段校验（Web API 严格模式）：delta 的 `note`/`before`/`removed.before` 校验 `noteBackupValidation` 对齐的字段形状（`noteType`、可解析时间、`tags/aliases/links/backlinks` 文字数组、`dueDates` 项字段、`textbook`/`resources`/`referenceSources`/`argumentDocs` 等）以及 `argumentDocs[].flowStructure`、`argumentFlowStructures`（`readFlowStructure`）与个人字段类型（`pinned/isFavorite` 布尔、`color` 字符串、`questions/learningReviewRecords` 对象数组、`textbookReadingState` 修订结构、`learningContentMigration` 对象等），失败返回 `422 validation_failed`（`details.issues[].path`）；`personal-state` 与 `import/restore` 同步校验个人字段。JSON 嵌套深度上限 64 层（超限 `422 validation_failed`）。`GET /notes` 对历史/损坏的 `argumentFlowStructures` 做防御性跳过，不会因单条坏数据返回 500。
  - `personal-state` 清除最后一个个人字段时删除 `note_user_states` 行并递增 `notes.version`；随后可基于新版本重新写入个人状态。
  - 导入 `restore` 在同一事务内先按 `lockNoteIds` 顺序获取全部涉及笔记的 advisory lock（与 delta/personal-state 一致），再重新读取基线并校验；与并发 delta 写互斥，竞争失败方返回 `409`（或 `missing` 模式跳过已存在 id）；`23505` 唯一冲突映射为 `409 version_conflict`。
  - Web 客户端在 notes/user-state 请求收到 `401 authentication_required`、`403 csrf_invalid` 或 `403 account_disabled` 时清除内存 CSRF 并返回登录页显示会话失效提示；广播 `changed` 时若当前编辑有未保存草稿，不静默暂停/丢弃：保留草稿，下一次自动/手动保存触发 409 冲突对话框；切换笔记前弹出“保存并切换/放弃修改并切换/取消”。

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
- **实现补充（阶段 4）**：
  - SSE 事件：`event: stream\ndata: {"streamId":"…"}` → 若干 `event: chunk\ndata: <StreamChunk>`（`type: content|diagnostics|activity|response`；`response` 带服务端解析后的 `result`，客户端不应解析/执行原始工具参数）→ `event: end\ndata: {"usage":{"inputTokens","outputTokens","estimated","calls"}}` 或 `event: error\ndata: {code,message,retryable,retryAfterSeconds?}`。注释心跳 `: ping` 每 15s。响应头 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`、`X-Request-Id`。
  - 计费：每次上游调用写一条 `llm_usage`（`status` reserved→succeeded/failed/cancelled，`call_index` 0..n，共享同一 `request_id`），月度配额按 UTC 自然月汇总 `input_tokens+output_tokens`（含进行中 reserved 行）；`LLM_USER_MONTHLY_TOKEN_QUOTA=0` 表示不限。`quota_exceeded` 的 `retryAfterSeconds` 指向下月 1 日 UTC。
  - 并发流上限（`LLM_USER_MAX_CONCURRENT_STREAMS`，v1 单 API 实例内存计数；在任何 await 之前同步预占槽位，失败/取消/断开时释放，无 check-then-create 竞态）与请求速率（`LLM_USER_REQUESTS_PER_MINUTE`，复用限流表）超限均返回 `429 rate_limited`（带 `Retry-After`）；并发超限消息注明“同时进行的模型请求过多”。
  - 幂等：`Idempotency-Key` 必填；服务端在任何上游调用/计费之前，用数据库事务 + 每 key `pg_advisory_xact_lock` 原子预占 `(user_id, key)`（`idempotency_results.result = {pending:true, requestId}`），因此同 key 并发请求只会有一个真正执行，跨 API 实例同样成立。完成后写入存储事件；同 key 同请求体在完成后以 SSE 形式重放存储的事件（`streamId` 为原值），不再次调用模型/计费/占额；进行中重复返回 `409 idempotency_conflict`（`retryable`，附说明）；同 key 不同请求体返回 `409 idempotency_conflict`。失败/取消/断开时清除 pending 记录，允许同一请求重试；存活中的流每隔约 60 秒刷新 pending 记录的 `updated_at`（与配额预占一起 touch），因此只有所有者崩溃/失联的遗留记录才会超过 TTL 被回收：TTL 取 10 分钟与“流总超时+60 秒”的较大值（`LLM_STREAM_TOTAL_TIMEOUT_MS=0` 时为 10 分钟，因存活流持续刷新、且空闲超时仍会中止停滞上游，不会误回收活跃流），不会永久锁键。
  - 重放可用性：完成结果重放前检查当前 AI 配置；若 `available:false`（模型被移除/配置无效），返回 JSON `503 llm_not_configured`（在写 SSE 头之前），不重放旧结果；配置恢复后同一 key 可再次重放。已从迁移清单移除的 workflow 若存在该 key+请求体的已完成记录，同样返回 503 `llm_not_configured` 而不重放；无已完成记录的未知 workflow 仍返回 404。
  - 配额：月度配额在每次 workflow 启动前于数据库内以每用户 advisory lock 预检并预占（`llm_quota_reservations`，估算 = 提示词字符数/4 + 输出 token 预算，且不超过当月剩余额度），并发边界请求不能共同越过上限；超额 `429 quota_exceeded`（`Retry-After` 指向下月 1 日 UTC）。配额 `0` 表示不限、不预占。结算时记录 token 不超过本次预占额度（边界小额度下超出部分截断并标记 `estimated:true`），保证并发边界下当月已记录总量不越限；预占在完成/失败/取消/断开时释放（存活流定期刷新 `updated_at`，崩溃遗留预占按 TTL 回收；TTL = max(60 分钟, 流总超时+60 秒)，总超时为 0 时 60 分钟）；重放不预占、不新增 `llm_usage`。`llm_usage` 仍是每次上游调用一行（`status` reserved→succeeded/failed/cancelled，`call_index` 0..n，共享同一 `request_id`），月度用量按 UTC 自然月汇总 `input_tokens+output_tokens`。
  - 上游超时：`LLM_STREAM_FIRST_BYTE_TIMEOUT_MS`（默认 60000，覆盖响应头与首块数据；非 2xx 错误体读取也受同样的超时约束并归类为超时）、`LLM_STREAM_IDLE_TIMEOUT_MS`（默认 120000，块间空闲）、`LLM_STREAM_TOTAL_TIMEOUT_MS`（默认 900000，`0`=关闭整体上限）；任一超时中止上游连接，SSE 收到 `error`（`code:"llm_upstream_error"`，安全消息提示“响应超时”，retryable），当前 `llm_usage` 记为 `failed`、`error_code='timeout'`，并释放并发槽位与幂等 pending 记录。
  - 请求体上限：`POST /api/v1/ai/workflows/:workflowId/stream` 单独放宽到 1 MiB（计划输入 schema 允许 40×8000 字符 messages、60000 字符 existingDraft 等），超限 `413 payload_too_large`；其余 JSON API 仍为 256 KiB。
  - 工作流输入：`plan-generation` 接受类型化领域字段（`subject/expectation/startingLevel/pace/startDate/targetDate/deadlineMode/dailyStudyMinutes/weeklyBudgetMinutes/preferredSessionMinutes/activeWeekdays/preferredTimeOfDay/reviewCadence/autoAdjustPolicy/constraintNotes/messages/reply/existingDraft/personalCapacity`，严格拒绝未知字段）；`study-task-generation` 仅接受 `{noteId,title?,content?,ancestorTitles?}`，服务端按 `noteId` 从当前会话工作区读取已保存笔记（跨用户/已删除 `404 not_found`），客户端 `title/content` 仅提示、不覆盖服务端内容。服务端按 `LLM_WORKFLOW_BINDINGS_JSON` 显式绑定 → 用户 `llm_preference`（仅未显式绑定的工作流）→ 默认供应商/默认模型解析；截断恢复最多 3 次上游调用（同 `request_id` 不同 `call_index`），兼容回退最多一次。
  - `GET /api/v1/llm/config` 仅返回 `{available,defaultProvider,providers:[{id,name,models,defaultModel,visionModels}],workflows,defaultModelWhitelist,missingReason}`，绝不含 `apiKey`/`baseUrl`/原始 env；AI 不可用时 `available:false` + 安全 `missingReason`（不阻塞启动与笔记）。配置校验额外拒绝：两个供应商 id 仅相差 `-`/`_`（共享 `LLM_<ID>_*` 前缀）、API Key 为 `CHANGE_ME`/`REPLACE_ME` 或以它们开头且紧跟 `_`/`-` 的示例占位值（如 `CHANGE_ME_API_KEY`、`REPLACE_ME-KEY`）。`llm_preference` 的 `value` 为 `{provider:string|null, model:string|null}`，默认 `{provider:null,model:null}` version 0；仅白名单内 provider/model 可写（`422 validation_failed`），无需 provider 绑定即可选择；AI 未配置时该 kind 的 PUT 返回 `503 llm_not_configured`（GET 仍返回默认值 version 0，未知 kind 仍 404）。
  - Jobs（预留）：`GET /api/v1/jobs/:id` 与 `POST /api/v1/jobs/:id/cancel` 仅所有者（其他用户/非法 id 均为 `404 job_not_found`）；pg-boss 状态映射 `created/retry→queued`、`active→running`、`completed→succeeded`、`failed→failed`、`cancelled→cancelled`；运行中取消写入协作 `cancelRequested` 标记并返回 `{status:"cancel_requested"}`，排队中取消直接 `{status:"cancelled"}`，已结束任务返回 `409`；Job 元数据存于 pg-boss job `data`（`userId/workspaceId/kind/progress/resultRef/error`），schema 为 `pgboss`，由 migrate/worker 初始化。

### 5.3 服务端 Job（长任务/状态变更，阶段 2 起预留）

长任务（教材、渐进学习、资料解析/索引、计划生成 Job 化时）通过业务端点创建 Job（`Idempotency-Key`）：

- `GET /api/v1/jobs/:id` → `{ id, kind, status: 'queued'|'running'|'succeeded'|'failed'|'cancelled', progress, error?, resultRef?, createdAt, updatedAt }`
- `POST /api/v1/jobs/:id/cancel`（幂等）→ 取消请求；Worker 在检查点停止后续模型调用。
- 进度 SSE（阶段 3+）：`GET /api/v1/jobs/:id/events`（GET + 会话 Cookie；或复用 workflow SSE 约定）。
- Job 带幂等键、租约/心跳、重试上限；同一业务幂等键不重复计费。

## 6. 后续阶段端点形状

- **检索与向量索引（阶段 6 已实现，见 §6.2）**：`POST /api/v1/rag/search`、`GET /api/v1/documents/:id/structure`、`GET /api/v1/documents/:id/chunks/:chunkId`、`POST /api/v1/documents/:id/reindex`、`GET /api/v1/documents/:id/index-status`、`POST /api/v1/notes/reindex`；`document.index`/`note.index` Worker 作业。
- **教材与渐进课程（阶段 7 已实现，见 §6.3）**：`POST/GET /api/v1/textbook/jobs`、`POST /api/v1/textbook/jobs/:id/stop`、`POST /api/v1/progressive/courses`、`GET /api/v1/progressive/courses/:projectNoteId`、`GET /api/v1/generated-artifacts`、`GET /api/v1/generated-artifacts/:id`；`textbook.generate`/`progressive.generate` Worker 作业。
- **资料库（阶段 5 已实现，见 §6.1）**：`POST /api/v1/documents`（流式 multipart 上传）、`GET /api/v1/documents`、`GET /api/v1/documents/:id`、`GET /api/v1/documents/:id/content`（鉴权下载/预览，替代 `loginote-document://`）、`PATCH /api/v1/documents/:id`（分类/标题/项目绑定）、`DELETE /api/v1/documents/:id`、`POST /api/v1/documents/:id/parse`（重试解析）。**尚未实现（阶段 6）**：`POST /api/v1/documents/:id/reindex`、`POST /api/v1/rag/search` 及资料分块/向量检索。
- 认知/复习（阶段 8 已实现，见 §6.4）：`/api/v1/cognition`、`/api/v1/cognition/preview`、`/api/v1/cognition/confirm`、`/api/v1/review/records`、`/api/v1/learning/episodes`、`/api/v1/learning/events`、`/api/v1/profile/read-model`、`/api/v1/mastery/read-model`、`/api/v1/mastery/timeline`。
- Agent（阶段 6）：服务端会话/工具/审批/预算，不复用浏览器工具循环。

### 6.1 阶段 5 实现补充（资料库上传、文件存储与后台解析）

- **上传** `POST /api/v1/documents`（`multipart/form-data`；需会话 + Origin + CSRF + `Idempotency-Key`；按用户限流 30 次/分钟）。幂等重放返回**当前**资料/任务状态：重读资料 DTO（状态、分类、绑定、版本）与最新解析任务；若资料已软删除返回 `410 gone`、已清除返回 `404 not_found`，绝不返回过期 201 或复活已删除资料，也不会创建新的文件/资料/任务：
  - 字段：`metadata`（可选 JSON 字符串，严格字段 `{title?, category?, projectNoteIds?, fileType?}`，未知字段/类型不符 `422 validation_failed`；`metadata` 不是 JSON `422 validation_failed`）与 `file`（单个文件流字段）。缺少文件 `422 validation_failed`；非 multipart `415 unsupported_media_type`。
  - API 流式读取并精确统计文件字节数，超过 `LOGINOTE_MAX_UPLOAD_BYTES`（默认 200 MiB）立即中止并清理临时文件返回 `413 payload_too_large`；网关总请求体上限为 `LOGINOTE_GATEWAY_MAX_BODY_BYTES`（默认 200 MiB + 1 MiB multipart 开销）。
  - 类型白名单（只接受可解析类型，服务端由扩展名 + magic bytes 判定，不信任客户端 MIME/Content-Type）：TXT、Markdown（`.md`/`.markdown`）、PDF（`%PDF-`）、DOCX/PPTX（ZIP 魔数，上传后解析阶段再做 OOXML 安全检查）。伪造/不支持类型（如 HTML/SVG/JS/EXE、文本伪装 PDF、二进制伪装 TXT）返回 `415 unsupported_media_type`。文件名去除路径/控制字符并限长（basename，≤255）。
  - 工作区存储配额 `LOGINOTE_WORKSPACE_QUOTA_BYTES`（默认 5 GiB，`0` 不限）：每用户 advisory lock 内统计未删除 `files` 字节数；同工作区同 SHA-256 复用同一 `files` 行（不重复计费/存储）；超限 `413 payload_too_large`（`details: {limit, used, size}`），并发上传不会突破配额。
  - 内容寻址存储：`files.storage_key = sha256/<前2位>/<sha256>`；临时文件写入 + fsync + 原子 rename + 哈希校验；不立即物理删除（软删除，物理 GC 留待阶段 9）；不暴露存储路径/`storage_key`。
  - 幂等：`(user_id, Idempotency-Key)` 原子预占（payload 指纹 = metadata + 文件 SHA-256/大小/文件名/类型）；同 key 同请求重放 `201 {document, job}`（不重复创建文件/资料/Job）；同 key 不同请求 `409 idempotency_conflict`；进行中并发重复 `409 idempotency_conflict`（`retryable`）。重复上传同一文件但不同幂等键会生成新的 document id 并复用同一 `files` 行。
  - 成功响应 `201 { value: { document: DocumentDto, job: JobView } }`；新资料 `id` 为服务端生成的 UUID，初始状态 `queued`，并入队 `document.parse` Job。
- **DocumentDto**：`{ id, title, originalFilename, fileType, mimeType, size, category, status, error, version, createdAt, updatedAt, bindings: noteId[], parseJobId, parseJobStatus, parseJobProgress }`。`status ∈ uploaded|queued|parsing|parsed|failed|cancelled`；`bindings` 仅允许同工作区未删除的项目笔记（`note_type='project'`），否则 `422 validation_failed`。绝不包含 `storage_key`、文件路径或 `file_id`。
- **列表** `GET /api/v1/documents`：可选白名单查询参数 `category`、`projectNoteId`、`status`（未知/非法参数 `400 invalid_request`）；只返回未删除资料，按创建时间倒序，响应 `{documents: DocumentDto[]}`（含最新解析 Job 状态/进度）。
- **详情** `GET /api/v1/documents/:id`：返回 `DocumentDto`；跨工作区或已软删除 `404 not_found`（不枚举）。
- **内容** `GET /api/v1/documents/:id/content`：仅接受可选 `download=1`（其他参数 `400 invalid_request`）；按资料关联的 SHA-256 从 BlobStore 流式返回原件，**服务时重新计算 SHA-256**：仅当完整内容与内容地址一致才完整交付；不一致时中止连接（客户端看到截断/失败的传输，绝不会收到完整损坏内容），服务端仅记录安全事件码 `storage_integrity_failed`（不含路径/哈希/内容）。响应头：白名单 `Content-Type`（由服务端 `file_type` 决定，绝不内联 HTML/SVG/脚本）、`Content-Disposition: inline|attachment; filename="ascii"; filename*=UTF-8''…`、`Content-Length`、`Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff`。跨工作区 `404 not_found`；已软删除 `410 gone`。不支持 Range。
- **更新** `PATCH /api/v1/documents/:id`（Origin + CSRF；严格 body `{title?, category?, projectNoteIds?}`，至少一个字段）：事务内锁资料行、校验绑定笔记属于同工作区且为未删除项目笔记（否则 `422 validation_failed`）、替换绑定集合并递增 `version`；返回更新后的 `DocumentDto`；未知字段 `400 invalid_request`；跨工作区/已删除 `404 not_found`。
- **删除** `DELETE /api/v1/documents/:id`（Origin + CSRF；幂等）：软删除 `documents.deleted_at`、移除 `document_note_bindings`、将关联未完成任务协作取消（运行中 `/jobs/:id` 显示 `cancelled` 或稍后取消）；返回 `{deleted:true}`；重复删除仍 `200 {deleted:true}`；跨工作区 `404 not_found`。`files` 与 Blob 保留（阶段 9 GC），删除后内容 `410 gone`。
- **重试解析** `POST /api/v1/documents/:id/parse`（Origin + CSRF + `Idempotency-Key`；按用户限流 30 次/分钟）：为已有资料创建新的 `document.parse` Job（`200 { document: DocumentDto, job: JobView|null }`，资料状态回 `queued`）；已有排队/运行中解析任务时 `409 document_parse_active`；跨工作区/已删除 `404 not_found`；同一幂等键重放不重复创建 Job。
- **解析与产物**：Worker 消费 pg-boss `document.parse` 队列（retryLimit=2，最多 3 次尝试，retryDelay 1s，租约 `max(300s, 2×解析超时+60s)`）。流程：命中已完成产物（同一 `(workspace_id, kind='structured_document', document_id, source_version=file sha256)`）时直接标记 `parsed`，重试/重启不重复解析；**产物权威规则**：已完成产物是结构化结果的权威来源，原件 Blob 仅在首次解析时需要（原件丢失/损坏不影响已完成产物的复用，因此重试接口不会重新解析已完成资料）。但若外置产物（`blob_sha256`）本身缺失/损坏，则资料置 `failed`（「已有解析结果已损坏，请删除后重新上传。」）而非静默成功。首次解析时 Blob 校验失败（404/哈希不符）→ 资料 `failed`，任务错误为「资料原件不存在，请重新上传。」/超时等明确安全提示（非泛化失败）→ 校验 Blob 哈希 → 解析（TXT/MD 直读；DOCX/PPTX 经中央目录安全校验后解压；PDF 通过受限子进程 `python/pdf_extract.py`）→ 写入 `generated_artifacts`（`schema_version=1`；payload JSONB ≤256 KiB，更大则写入 BlobStore 并以 `blob_sha256` 引用、`payload=NULL`）→ 更新资料 `status='parsed'` 与 Job 进度 0→10→25→75→90→100（进度单调不减，重试/低值更新不会回退）。排队中取消立即将 Job 与资料置 `cancelled`；运行中取消（`cancelRequested`）在检查点或子进程终止时生效，资料置 `cancelled`；失败安全提示固定为「资料解析失败，请稍后重试。」或「资料解析超时，请稍后重试。」（不泄露 stderr/路径/堆栈），重试耗尽后资料置 `failed`、Job `failed`。
- **PDF 子进程隔离**：`child_process.spawn` 经 `/bin/sh` 设置 `ulimit -v`（默认 512 MiB，`LOGINOTE_PDF_MEMORY_LIMIT_MB` 可调 64–4096；超限时映射为安全的 `parse_failed`）与 `ulimit -t`，清理后的最小环境变量（仅 PATH/LANG/PYTHONIOENCODING/HOME/TMPDIR 等，无 DATABASE_URL/LLM Key/会话密钥），独立临时 cwd，stdout ≤32 MiB、stderr 丢弃，超时/取消以进程组 `SIGKILL` 终止；并发由 `LOGINOTE_PARSE_CONCURRENCY` 控制（默认 1–2 建议）；网络隔离由部署层（容器网络策略/无外网出口）负责。
- **Job 进度 SSE** `GET /api/v1/jobs/:id/events`（会话 Cookie 认证；仅 Job 所有者，其他用户/未知 id 在写 SSE 头之前返回 `404 job_not_found`）：响应头同 §1.6；立即发送当前 `event: progress`（`{jobId, id, kind, status, progress, error?, resultRef?, createdAt, updatedAt}`），状态变化时继续发送 `progress`，终态发送 `end`（`succeeded`/`cancelled`）或 `error`（`failed`，含安全 `error` 文案）后关闭；心跳 `: ping` 每 15s；客户端断开只关闭事件流，不取消后台任务。服务端每 ~500ms 轮询 pg-boss 状态。
- **`GET /api/v1/jobs/:id`** 包含 `progress`（0–100）、`status` 映射、`resultRef`（成功解析为 `artifact:<artifactId>`）与安全 `error`；`document.parse` 的 Job data 保存 `{userId, workspaceId, kind, documentId, fileId, progress, cancelRequested, error?, resultRef?, updatedAt?}`。
- **`resource_state`** 见 §3。

### 6.2 阶段 6 实现补充（检索与向量索引）

- **检索** `POST /api/v1/rag/search`（Origin + CSRF；按用户限流 60 次/分钟）。**查询向量由 Worker 生成**：`LOGINOTE_EMBEDDER=fake`（仅测试/CI）时 API 进程内确定性嵌入；生产默认（`onnx`/`worker`）API 通过内部请求/响应队列 `embed.query`（pg-boss，结果存 `pgboss.job.output`，默认超时 10s，运行完即删除临时 Job 行）向 Worker 请求向量，API 镜像不包含 ONNX 依赖与模型卷；Worker 超时/不可用/嵌入异常一律映射为 `503 index_model_unavailable`（绝不 500）。body 严格 `{query (1–2000), scope:'documents'|'notes'|'all' (默认 documents), documentIds?, noteIds?, limit? (1–20, 默认 5)}`。范围 id 必须属于当前工作区（否则 `422 validation_failed`）；`scope=documents` 不接受 `noteIds`、`scope=notes` 不接受 `documentIds`（`400 invalid_request`）。
  - 响应 `{results: [{kind:'document'|'note', documentId?/noteId?, chunkId, chunkIndex, title, text, snippet, snippetHitStart?, score, semanticScore, keywordScore, sectionPath, locator, sourceVersion}], total, embeddingModel, embeddingVersion}`。
  - 混合检索：查询用与 chunk 相同的嵌入模型/版本（由 Worker 生成）向量化，pgvector cosine 距离（`<=>`）语义分 + `pg_trgm` 关键词相似度按加权和融合（语义 0.75 / 关键词 0.25）；仅匹配当前 `embedding_model/embedding_version` 的 chunk（旧模型向量需重建后才参与）；片段由共享 snippet 逻辑裁剪并给出命中位置；`locator` 含文本字符区间、块 id 与原始 `sourceLocator`（pdf/docx/pptx）。
  - 嵌入模型未预置时 `503 index_model_unavailable`（安全提示）；索引为空返回空结果（非错误）；管理员与成员同样按工作区过滤，越权范围 id 不枚举。日志只记录请求元数据，绝不含 query 原文或片段正文。
- **结构化内容** `GET /api/v1/documents/:id/structure`（会话；工作区校验）：返回 `{documentId, sourceVersion, schemaVersion, structure:{docId, normalizedText, blocks:[{id,textStart,textEnd,kind,sectionPath,locator}], preprocessing?}}`；外置产物（blob）透明读取；资料未解析或产物缺失 `409 index_not_ready`；跨工作区/已删除 `404 not_found`；不含存储路径。
- **片段读取** `GET /api/v1/documents/:id/chunks/:chunkId`（会话；工作区校验）：返回 `{chunk:{chunkId, documentId, chunkIndex, text, sectionPath, locator, sourceVersion}}`；非 UUID/不存在/跨工作区 `404 not_found`。
- **重建索引** `POST /api/v1/documents/:id/reindex`（Origin + CSRF + `Idempotency-Key`；限流 30 次/分钟）：body 严格 `{force?: boolean}`。**幂等**：同一 key + 相同 body 在完成后重放已存储的 `202 {job, jobId}`（不重复创建 Job），同 key 不同 body `409 idempotency_conflict`；进行中 Job 检查与创建在同一事务的**每资料 advisory lock** 内执行，不同 key 的并发请求串行化：一个创建 Job，其余 `409 document_index_active`。模型未预置/Worker 不可用 `503 index_model_unavailable`；成功 `202 {job, jobId}`（`document.index`，队列重试/租约按解析超时配置）；跨工作区/已删除 `404 not_found`。非 force 且同源版本已索引时 worker 直接跳过；force 删除旧 chunk 后重建（事务）。
- **索引状态** `GET /api/v1/documents/:id/index-status`（会话；工作区校验）：返回 `{status:'not_indexed'|'indexing'|'indexed'|'failed'|'stale', sourceVersion, chunkCount, embeddingModel, embeddingVersion, indexedAt, currentModel, currentVersion, jobId, jobStatus, jobProgress, error?}`；`stale` 表示存在旧模型/版本 chunk，需要重建；跨工作区/已删除 `404 not_found`。
- **笔记重建** `POST /api/v1/notes/reindex`（Origin + CSRF + `Idempotency-Key`；限流）：body `{noteIds?: string[], all?: boolean}`（二选一）。**幂等**：同 key 相同 body 重放存储结果、不同 body `409`。`all=true` 覆盖工作区全部未删除笔记（**含项目笔记**），不静默截断：每次响应最多排队 `20` 个 Job 并显式返回 `{jobIds, queued, total, remaining, truncated}`，后续用新幂等键继续（或同 key 重放首批）；范围 id 必须属于当前工作区（`422`）；模型未预置 `503`。笔记 delta 保存提交后按变更 id 异步入队 `note.index`（失败不影响保存）；删除笔记/知识合并由 worker 清理 `note_chunks`。
- **笔记源版本**：`note.index` 的 `source_version` 为服务端内容哈希（`sha256(title+content+noteType+links)`），不依赖客户端 `updatedAt`；内容变化即使时间戳相同也会替换旧 chunk，相同内容才跳过。
- **索引作业**：Worker 消费 pg-boss `document.index` / `note.index`（retryLimit=2、retryDelay 1s）。`document.parse` 成功后自动链式入队 `document.index`（模型可用时）。源版本 = 文档文件 SHA-256 / 笔记服务端内容哈希 `sha256(title+content+noteType+links)`（不依赖客户端 `updatedAt`）；同版本已索引直接跳过；版本变化先删除旧 chunk 再事务写入新 chunk；每批嵌入前检查取消标记；取消/失败按 Phase 5 语义（安全错误文案，重试上限后失败）；进度单调（0–100）。嵌入模型/版本/维度写入每行 chunk（`EMBEDDING_MODEL`/`EMBEDDING_VERSION`/`EMBEDDING_DIM=384`，见 `packages/core/src/retrieval/model.ts`）。

### 6.3 阶段 7 实现补充（教材与渐进课程、生成物、只读预览）

- **生成物读取**（会话；工作区校验；仅开放 Phase 7 生成物 kind，`structured_document` 与内部检查点 kind 对客户端隐藏）：
  - `GET /api/v1/generated-artifacts?noteId=&kind=`：白名单参数（未知/非法 `400 invalid_request`；kind 仅 `textbook|textbook_chapter|progressive_course|progressive_page`）；响应 `{artifacts:[ArtifactDto]}`。
  - `GET /api/v1/generated-artifacts/:id`：`{artifact: ArtifactDto}`；跨工作区/不存在/非客户端 kind `404 not_found`。
  - `ArtifactDto = {id, kind, schemaVersion, noteId, documentId, sourceVersion, createdAt, updatedAt, externalized, payload}`；payload ≤256 KiB 存 JSONB，超过写入 BlobStore 并以 `blob_sha256` 引用（读取透明返回，不暴露路径/存储键）。
- **教材任务**：
  - `POST /api/v1/textbook/jobs`（Origin + CSRF + `Idempotency-Key`；限流 10 次/分钟）：严格 `{projectNoteId, sourceDocumentIds?(≤8), goal?, chapterCount? 1–6}`（未知字段 400；`mode` 字段已移除，不再接受）；项目笔记必须属于工作区（404）；来源资料必须未删除且属于工作区（422）；AI 未配置 `503 llm_not_configured`；**月度配额预检**：当前月用量 + 已持有预留 ≥ `LLM_USER_MONTHLY_TOKEN_QUOTA` 时返回 `429 quota_exceeded`（带 `Retry-After`，不创建 Job；配额 0 = 不限，按用户隔离）。**幂等**：按 `(user_id, Idempotency-Key)` 与请求指纹（operation `textbook.jobs.create`，指纹含 projectNoteId/排序后的 sourceDocumentIds/goal/chapterCount）以事务 + advisory lock 落库；缺失/无效 key `400 idempotency_required`；同 key 同 body 重放已存储结果（保持首次响应码 `202` 或单飞复用时的 `200`；`job` 快照会刷新为当前状态，`reused` 保持首次值，不新建 Job）；同 key 不同 body 或不同操作 `409 idempotency_conflict`；跨用户同 key 相互独立。同一项目已有排队/运行中的教材任务时（同一 `(workspace, note, kind)` advisory lock 串行化单飞检查）**复用**并返回 `200 {job, reused:true, artifactReady, hasPendingReference}`；否则入队 `textbook.generate` 返回 `202 {job, reused:false, artifactReady, hasPendingReference}`（`artifactReady` 表示项目笔记已有 `data.textbook` 引用；`hasPendingReference` 表示最新 `textbook` artifact 尚未写入笔记——见 `writeBackPending`）。
  - `GET /api/v1/textbook/jobs?projectNoteId=`：返回该笔记最近 20 个教材任务 `{jobs:[{jobId,kind,status,progress,updatedAt,cancelRequested?,error?,errorCode?,writeBackPending?,resultRef?}], artifactReady, hasPendingReference, writeBackPending}`；`status` 映射 `queued|running|succeeded|failed|cancelled`；运行中已请求停止时带 `cancelRequested:true`（队列 `running` 与停止标记同时存在，直到 worker 检查点终止后变为 `cancelled`）；失败任务带安全 `error` 与非可重试分类 `errorCode`（如 `quota_exceeded`/`invalid_input`/`model_not_configured`）；成功但笔记版本在生成期间变化的教材任务带 `writeBackPending:true`，`hasPendingReference` 表示最新生成物引用尚未写入笔记；未知项目 404。
  - `POST /api/v1/textbook/jobs/:id/stop`：业务停止别名（需 CSRF；`{}` 严格 body）；复用 Phase 4 协作取消：排队中立即返回 `{status:"cancelled"}`（Job 状态即 `cancelled`），运行中返回 `{status:"cancel_requested"}` 并在下一检查点（含中止当前上游调用）停止，终态（`cancelled`/`succeeded`/`failed`）返回 `409`；跨用户/未知 `404 job_not_found`。停止后不再发起模型调用，已完成章节 artifact 保留；`GET /api/v1/jobs/:id` 在 worker 终止后显示 `cancelled`。 检查点取消以类型化取消码分类（不消耗重试、不写错误文案），Job 终态为 `cancelled` 且 `error` 为空。
  - Worker `textbook.generate`：蓝图（typed `textbook-blueprint` 模板，**蓝图检查点**以内部 `textbook_plan` artifact 按 blueprintHash 保存，重跑/重启不再重复调用蓝图）→ 逐章（`textbook-chapter`，每章一次模型调用并写入 `textbook_chapter` artifact，检查点按输入哈希跳过已完成章节）→ 质量复核（`textbook-quality`，非阻断；失败仅记录；`quota_exceeded`/取消仍终止）。每次调用**按工作流 id 解析路由**（`resolveWorkflowRoute`：显式 `LLM_WORKFLOW_BINDINGS_JSON` 绑定 → 项目笔记所属用户的 `llm_preference`（仅未显式绑定的 workflow）→ 默认供应商/模型），并按实际 workflow id（`textbook-blueprint`/`textbook-chapter`/`textbook-quality`/`progressive-plan`/`progressive-page`）写 `llm_usage`（同 Job `request_id`，`call_index` 单调）。**配额**：每次模型调用前在同一每用户 advisory lock 下做月度配额预检并持有本次调用的预留（配额 0 不限），结算时按剩余额度封顶记录 token，调用结束/失败/取消释放预留；中途耗尽时任务以 `failed` + `errorCode:"quota_exceeded"` 终止（不重试、不再调用模型）。**类型化输入**：蓝图/章节/质量/渐进规划/渐进页面调用前用共享 Zod schema（`packages/core/src/workflows/textbookSchemas.ts` 镜像）校验，失败为终止型 `invalid_input`（不重试、安全提示「生成输入无效…」）。完成后 `textbook` artifact（`status:"published"`，含章节 artifact 引用、来源指针、质量结果与 `writeBackPending`/`hasPendingReference`）；**笔记回写**：写入桌面兼容的 `TextbookManifest` 形状（`schemaVersion:1, textbookId, projectNoteId, rootProjectId, revisionId, regionId, createdAt, updatedAt, generationJobId, chapters:[{id,title}], sources:[{sourceId,kind:"document",id,title,version}]`），仅当笔记版本在生成期间未变化时事务内写入 `notes.data.textbook` 并递增版本（`notes/validation.ts` 与 `packages/core` 备份校验均接受该形状，之后 delta 编辑保存阅读位置均正常）；若用户已编辑（版本变化），不覆盖笔记，artifact payload 与 Job 标记 `writeBackPending:true` 并保留可合并引用。内部检查点 `textbook_plan` 不向客户端 API 暴露。
  - Worker 运行中使用每用户模型偏好/默认供应商；不接受客户端 `systemPrompt/provider/model/apiKey/baseURL`。
- **渐进课程**：
  - `POST /api/v1/progressive/courses`（Origin + CSRF + `Idempotency-Key`；限流 10 次/分钟）：`{projectNoteId, sourceDocumentIds?, goal?, pageCount? 1–4, resume?}`；配额预检同教材（配额耗尽 `429 quota_exceeded` + `Retry-After`）；幂等语义同教材（operation `progressive.courses.create`，指纹含 projectNoteId/排序后的 sourceDocumentIds/goal/pageCount/resume；缺失 key `400 idempotency_required`、同 key 同 body 重放首次响应（`202`/`200`）、不同 body/操作 `409 idempotency_conflict`、跨用户独立），单飞复用同项目进行中任务（`200 reused`），否则 `202`。
  - `GET /api/v1/progressive/courses/:projectNoteId`：`{projectNoteId, courseArtifactId, courseSourceVersion, pageCount, pageArtifactIds, course, pages, progress, job}`；`course/pages` 为 ArtifactDto；**仅返回当前最新 `progressive_course` artifact 所引用的页面**（旧目标/旧版本产生的 `progressive_page` 仍按版本保留在库中但不混入当前课程视图）；`progress` 读取 `note_user_states.data.progressiveProgress`（私有字段，不进入可分享字段/导出备份）；未知项目 404。
  - Worker `progressive.generate`：规划主线（4 页以内；`progressive-plan` workflow，主线另存内部 `progressive_plan` 检查点）→ 逐页生成 `progressive_page`（checkpoint 幂等，`progressive-page` workflow，同样按工作流路由/配额/类型化 schema 校验）→ `progressive_course`（`status:"published"`，`source_version` 含页面 artifact 集合哈希，因此续跑补齐页面或重新生成会形成新的课程版本，最新版本为当前课程）；取消/配额/校验失败语义同教材（取消分类为 `cancelled` 无错误文案；配额耗尽终止且不重试）。`resume:true` 时优先读取同课程哈希的 `progressive_plan` 检查点（不重新规划），跳过已有 `progressive_page` artifact，仅生成缺失页面并汇总最终课程（内部检查点 kind 不向客户端暴露）。阅读进度由客户端通过 `POST /notes/personal-state` 保存 `progressiveProgress`（`USER_STATE_FIELDS` 已含该私有字段），形状校验 `{version:1, pageId, completedPageIds:string[], updatedAt:ISO时间}`，非法形状 `422 validation_failed`，刷新后从服务端恢复。
- **待合并引用（writeBackPending / 显式合并）**：教材生成期间项目笔记被用户修改时，不覆盖笔记；`textbook` artifact payload 与 Job 标记 `writeBackPending:true`/`hasPendingReference:true`。`POST /api/v1/generated-artifacts/:id/merge-reference`（Origin+CSRF；限流 10 次/分钟 → 429 `rate_limited`；严格 body `{expectedVersion?}`；仅本人工作区且 kind=`textbook`；带 `expectedVersion` 时版本不匹配返回 `409 version_conflict`）把桌面兼容的 `TextbookManifest` 写入当前笔记并递增版本（保留用户正文编辑）；若笔记 `data.textbook.generationJobId`/`textbookId` 已等于该 artifact 的 `generationJobId`，按幂等 no-op 返回 `{merged:true,noop:true}` 且**不再递增版本**。成功后清除 artifact（含外置 BlobStore payload）与 Job 的 pending 标记（外置 >256 KiB 的 payload 会重写 blob 并更新 `blob_sha256`，DTO 仍反映 `writeBackPending`/`hasPendingReference`）；跨用户/未知 `404 not_found`。Web 教材页在检测到待合并引用时显示提示与「合并生成物引用」按钮（`data-testid="web-textbook-pending-reference"` / `web-textbook-merge-reference`）。写回/合并会递增笔记版本，客户端基线因此产生差异属于预期交互（Web 笔记页通过 409 提示或重载合并）。
- **Mermaid**：不提供任何服务端渲染端点；Web 前端在浏览器内渲染（`WebMermaidDiagram` 动态 `import('mermaid')`，`securityLevel:'strict'`、`startOnLoad:false`、`suppressErrorRendering:true`，复用 `validateMermaid`/`textbookMermaidTheme`/`sanitizeMermaidSvg`/`alignMermaidMindmapLabels`/`boundedMermaidReadingWidth`，渲染串行队列 + 15s 超时，SVG 经 `DOMParser` 安全清洗后内联；桌面 `mermaid-renderer.html`/IPC 入口不进入 Web 构建，也不使用 iframe）。章节/页面文本中的 ```mermaid 围栏由 `splitMermaidFences` 拆出并渲染为 `[data-testid="web-mermaid-diagram"]`（就绪后 `data-status="ready"` 且内含 `<svg>`）；校验/渲染失败仅显示 `[data-testid="web-mermaid-fallback"]` 中的源码文本，不影响章节阅读。
- **导出**：无服务端导出接口；Web 前端从 artifact 读取后以 Blob 下载生成 Markdown（`.md`，教材/章节/课程/页面：标题、目标、各节标题与正文并保留 ```代码围栏）与 JSON（`.json`，`payload` 原文）。
- **`mode` 字段**：教材创建接受字段中已移除 `mode`（`basic|standard`）；如需精简/完整模式差异留待后续阶段，传未知字段仍按严格 schema `400 invalid_request`。
- **隐藏能力**：联网证据读取/网页补缺、交互图、H5P/S2、渐进复盘 AI 分析等未迁移入口在 Web 端不渲染；仅开放教材/渐进生成、只读预览与 Markdown/JSON 导出。

### 6.4 阶段 8 实现补充（学习闭环、追加事件、认知确认写入、读模型）

- **迁移**：`009_learning.sql`（规划稿中的 `008_learning.sql` 因 008 已被阶段 7 使用而顺延）：`learning_episodes`、`learning_events`、`review_records`（仅追加，应用层不更新/删除；主键 `(workspace_id,id)`，带 workspace/user/occurred_at 索引）、`cognition_items`/`cognition_relations`（`revision` 乐观版本 + `deleted_at` 软删除，source/target 索引）、`user_settings` 开放 `style_raw`/`style_snapshot`/`style_trend`/`wordcloud` kind。所有查询按会话工作区过滤。
- **追加事件**：
  - `POST /api/v1/learning/episodes`（Origin+CSRF；限流 60/min；`{events:[{id,type,occurredAt,payload}]}`，单批 ≤200 且单条 payload ≤64 KiB、对象且深度 ≤16）→ 事务内逐条 `INSERT … ON CONFLICT DO NOTHING`，`{accepted:[id],duplicated:[id]}`；同 id 重复/并发提交只接受一次；跨用户不可见。
  - `POST /api/v1/learning/events`：同一语义（`{events:[{id,kind,occurredAt,payload}]}`）；`GET /learning/events?kind=&since=&limit=` 返回本人事件。
  - `GET /api/v1/learning/episodes?since=&limit=` 返回本人学习事件。
- **复习记录 + DSR**：`POST /api/v1/review/records`（Origin+CSRF；限流 60/min；`{records:[{id,noteId,occurredAt,kind,payload}]}`，note 必须为本人工作区未删除笔记，否则 `404 not_found` 且不写入）；事务内先锁笔记、校验、批量幂等插入，仅对**新接受**的记录按 `payload.rating`（again/hard/good/easy）与 `payload.overallScore/avgScore` 应用 DSR 纯函数（`packages/core/src/learning/scheduler.ts` 镜像）：更新 `note_user_states.data.dsrState` 并递增 `notes.version`；重复 id 不重复排期；响应 `{accepted,duplicated,noteStates:[{noteId,version}]}`。无 rating 的记录（项目整体复述等）只刷新最近复习时间与连续计数。
- **时区**：`settings.timezone`（IANA 校验；缺失按 UTC；Web 设置首次加载写回浏览器时区）；读模型的 `asOfDate` 按该时区计算（`YYYY-MM-DD`），本地“今天”窗口（profile 读模型统计）用 `date_trunc('day', … AT TIME ZONE tz)`；DST/负偏移由 IANA 规则决定。
- **认知**：`GET /api/v1/cognition` → `{items, relations, revisions, version}`（仅未删除行，含 revision）。`POST /api/v1/cognition/preview`（CSRF）`{changes:[upsert_item|delete_item|upsert_relation|delete_relation]}`：严格形状校验（未知字段 400、无效 422），只返回 `{items,relations,changes,candidateDigest,revisions}`，**不写库**。`POST /api/v1/cognition/confirm`（CSRF + `Idempotency-Key`）：事务内重读基线，`expectedRevisions` 与 `candidateDigest` 任一不匹配 → `409 version_conflict`（`details.conflicts` 含 id/expectedRevision/currentRevision）；匹配则逐项写入（新行 revision=1；既有行在行锁内 `revision+1`；软删除后重建的行基于库中残留 revision 继续递增，不会回到 1）；删除置 `deleted_at` 并递增 revision。**并发确认**：confirm 在事务内先取每工作区 advisory lock 并 `SELECT … FOR UPDATE` 锁定受影响/预期的行，再重读基线校验 `expectedRevisions` 与 `candidateDigest`；不同幂等键并发提交同一基线时只有一方成功，其余 `409 version_conflict`（`details.conflicts` 含 currentRevision）。同 key 重放返回存储结果且不重复递增；跨工作区 id 视为不存在/冲突（不枚举）。
- **读模型**：`GET /api/v1/profile/read-model` → `{profile, profileVersion, derived(projectCount/knowledgeCount/reviewedKnowledge/cognitionItemCount/reviewsToday/episodesToday), evidenceSummary, timezone, asOfDate}`；`GET /api/v1/mastery/read-model?noteId=` → `{timeline, notesMastery[], summary{bands,dueToday}, timezone, asOfDate}`，`timeline` 优先读 `generated_artifacts` kind `mastery_timeline` 最新产物，缺失时返回 `{version:1,weeks:[],derived:true}`；未知/越权 noteId `404`。`PUT /api/v1/mastery/timeline`（CSRF）写入内容寻址的 `mastery_timeline` artifact（新内容=新版本，旧版本保留）。
- **报告导出**：无服务端端点；Web 从读模型/认知数据生成 JSON/Blob 下载（`analysis:export` 在 Web 改为浏览器下载，不再调用系统保存对话框）。
- **学习 workflows**（复用 Phase 4 网关/配额/SSE/幂等）：白名单新增 `quick-check-generate`、`quick-check-evaluate`、`review-tutor`、`review-scoring`（`KNOWN_WORKFLOWS` 与 `MIGRATED_WORKFLOW_IDS` 同步；LLM config 只读元数据可列出）。输入 schema 位于 `packages/core/src/workflows/learningSchemas.ts`（Web API 镜像），提示词 `learningPrompts.ts`；服务端在写 SSE 前严格校验输入（未知 systemPrompt/provider/model/apiKey 字段 `422`），生成/评价/评分有一次有界修复循环，最终结果以 `response` chunk + `end`（含 usage）返回；每次调用按 workflow id 路由并记录 `llm_usage.workflow_id`。
- **前端/能力**：Web 能力开放 `quick-check`、`review`、`cognition`、`read-models`、`report-export`；`学习` 标签页提供简测、复习对话/评分、认知预览→确认、画像/掌握度与报告导出；预览/未确认不调用 confirm、不写事件；409 时提示重新预览并自动重新生成预览；未迁移 `flow-analysis` 等入口仍隐藏。

### 6.6 阶段 10 实现补充（运维验证，不新增浏览器 API）

- 阶段 10 **不新增任何业务 API**：仅新增运维 CLI `doctor`（`/api` 之外，容器内 `docker compose run --rm api node dist/src/cli/doctor.js`）与 `drill`（`drill.js`），以及脚本 `scripts/check-upgrade-safety.mjs`、`check-log-safety.mjs`、`check-capabilities.mjs`。浏览器侧继续复用既有端点做上线冒烟：`GET /healthz`、`GET /readyz`（迁移版本/存储可写，503 不泄露细节）与各阶段契约 API。
- 上线验收以 E2E（登录/激活→笔记冲突与导入导出→workflow→资料解析检索→教材/渐进→学习闭环→导出）与越权矩阵（`tests/phase10-authz-matrix.test.ts`）为准；未认证统一 401，跨用户读取/写入统一 403/404 且不枚举。
- 真实生产切换/签收不在 API 范围；运维 runbook 与签收模板见 `cutover-runbook.md`、`drill-report-template.md`。

### 6.5 阶段 9 实现补充（运维 CLI，不经浏览器）

- 阶段 9 **不新增浏览器 API**：桌面目录导入、工作区归档导出/恢复与 Blob GC 全部由运维 CLI 执行（`apps/web-api/src/cli/import.ts`、`verify.ts`、`workspaceArchive.ts`、`gc.ts`），在容器内 `docker compose run --rm` 运行；命令、参数、退出码（0/2/1）、报告结构与安全跳过见 `migration-dry-run.md` §7 与 `deployment.md` §4.1。
- 导入后校验与归档恢复的权限边界：`--user`/`--workspace` 必须匹配工作区所有者（跨账号返回 `forbidden`，CLI 退出 1）；归档恢复目标非空需显式 `--mode replace --yes`；`import_runs` 以 `(workspace_id, source_fingerprint, mode)` 幂等，`--force` 显式重跑。
- 浏览器侧可见的导入结果仍走既有端点：`GET /api/v1/notes`（含 `legacy`/个人状态合并）、`GET /api/v1/documents`（导入资料解析后可检索）、`GET /api/v1/generated-artifacts?kind=textbook`（Phase 7 客户端 kind，导入的已发布教材按 `textbook`/`textbook_chapter` 返回，**不再使用**不可读的内部 kind）、`GET /api/v1/progressive/courses/:projectNoteId`（导入课程返回 `pages`/`pageArtifactIds`/`pageCount`）、`GET /api/v1/cognition`（不含 `withdrawn` 记录）、`/learning/*`、`/profile/read-model`、`/mastery/read-model`。已发布桌面教材还会写入 `notes.data.textbook`（桌面兼容清单），Web 教材视图据此列出；进行中任务没有自动续跑入口。
- 导入器的敏感文件（`llm.json` 等、Chromium `Cookies`/`Local Storage`/`IndexedDB` 等）不进入任何 API/DTO；`/llm/config` 只反映服务端 `.env` 配置，与源桌面 Key 无关。
- 导入资料：有桌面 `rag-index/structured-<id>.json` 时按 document sha256 预置 `structured_document`（资料立即 `parsed`），否则导入后入队 `document.parse` → `document.index`；`POST /api/v1/rag/search` 可检索导入内容（与上传资料一致）。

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
| `idempotency_conflict` | 409 | 同 key 不同请求体或相同请求正在处理中 |
| `version_conflict` | 409 | 版本不匹配（`details.conflicts`） |
| `activation_invalid` | 400 | 激活码无效/过期/已使用 |
| `account_disabled` | 403 | 账号已停用 |
| `rate_limited` | 429 | 触发速率限制（`retryAfterSeconds`） |
| `quota_exceeded` | 429 | 模型用量配额超限（`retryAfterSeconds`） |
| `llm_not_configured` | 503 | 服务端未配置模型/AI 不可用 |
| `llm_upstream_error` | 502 | 模型供应商错误（安全映射，不泄露 Key/内部响应） |
| `gone` | 410 | 资源已软删除（资料内容下载） |
| `document_parse_active` | 409 | 该资料已有解析任务进行中（重试解析接口） |
| `document_index_active` | 409 | 该资料已有索引任务进行中（重建索引接口） |
| `index_model_unavailable` | 503 | 嵌入模型未预置（检索/重建返回安全提示） |
| `index_not_ready` | 409 | 资料尚未解析完成或结构化产物不可用（结构接口） |
| `job_not_found` | 404 | Job 不存在/无权 |
| `email_exists` | 409 | 创建账号时邮箱已存在（大小写不敏感） |
| `last_admin_protected` | 400 | 不能停用、降级或重置最后一个启用的管理员账号 |
| `invalid_account_state` | 409 | 账号当前状态不允许该操作（如对已停用账号重新生成激活码，需先启用） |
| `import_baseline_changed` | 409 | 笔记导入恢复时 `expected` 预览基线已变化（`details.reason = 'baseline_changed'`） |
| `service_unavailable` | 503 | 服务暂不可用/未就绪（如 `/readyz` 依赖不可用；`retryable: true`，带 `Retry-After`） |
| `internal_error` | 500 | 未预期错误（不泄露内部细节） |

## 8. 安全与日志

- 日志只记 `requestId`、方法、路由模板、状态、耗时、错误码、用户/工作区 id 的不可逆短哈希（按需）；**不记录**正文、完整提示词、模型输出、密码、Key、激活码。
- 错误响应不包含堆栈、SQL、文件路径、上游原始响应或是否存在的其他用户资源。
- 所有列表/上传/导入有大小/条数上限；JSON 请求默认 ≤256KB（导入预览/恢复例外：≤50MB，流式读取并校验 Content-Length；`POST /api/v1/ai/workflows/:workflowId/stream` 例外：≤1MB，以容纳 schema 允许的计划草稿/对话历史；`POST /api/v1/documents` 为流式 multipart，单文件精确上限 `LOGINOTE_MAX_UPLOAD_BYTES`，网关总请求体上限 `LOGINOTE_GATEWAY_MAX_BODY_BYTES` 多预留 1 MiB）。
- 上传文件按扩展名 + magic bytes 白名单校验，文档原件只经鉴权内容接口返回并带 `nosniff`/`private, no-store`/白名单 `Content-Type`，不暴露存储路径；解析在 Worker 受限子进程/安全解压中执行。
