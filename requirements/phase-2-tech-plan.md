# 《账号、一次性激活、会话与私有工作区》Phase 2 技术方案

## 1. 阶段目标

在 Phase 1 平台基座上交付本地账号体系与私有工作区：空库按 `.env` 初始化管理员，管理员通过一次性激活码开通成员；用户完成激活、登录、退出与会话恢复；每个账号恰有一个私有工作区；`settings`、`profile`、`knowledge_lifecycle` 三类 user-state 聚合按版本落库；Web 端完成登录/激活/账号管理界面与设置页清理（移除本地目录、加密、云同步与模型供应商编辑），桌面构建保持原行为。服务对象是自托管实例管理员与团队成员。完成后系统具备真实多用户身份与可被后续笔记、模型阶段复用的权限边界，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- 初始化管理员（`.env` 配对变量 + 空库条件）、账号管理（创建 pending 账号、生成一次性激活码、重新生成、停用/启用、修改显示名/角色）。
- 本地登录、激活、退出、会话查询；scrypt 密码哈希；会话 Cookie、CSRF token、Origin 校验、登录/激活限流、绝对过期、停用即撤销全部会话。
- 私有工作区自动创建与唯一归属；管理员不提供读取他人学习内容的接口。
- `GET/PUT /api/v1/user-state/:kind` 开放 `settings`、`profile`、`knowledge_lifecycle`；版本条件更新与 409；`settings` 剥离/忽略 `localOnly`、`enableEncryption`、`encryptionPassword`、`cloudSyncEnabled`。
- 共享基础设施：`idempotency_results`、`rate_limits`、`audit_logs` 表与幂等/限流工具。
- Web 前端：会话引导、登录页、激活页、管理员账号面板；`settings/profile/knowledge_lifecycle` 接入服务端聚合，禁用 localStorage 数据权威；Web 设置页清理目录操作、加密/云同步字段与模型供应商编辑入口，文案改为“自托管服务端存储”。
- 管理员操作审计日志与跨用户越权集成测试。

### 本阶段不实现

- 笔记读写/冲突/导入导出（Phase 3）；`llm_preference` 与模型配置只读页（Phase 4）；`resource_state` 及学习类 kind（Phase 5–8）。
- 邮件找回、MFA、公开注册、工作区成员共享、删除账号（PRD 明确不做/后置）。
- 桌面端设置页与桌面账号行为不做任何改动（Electron 构建继续本地免登录）。

### 前置依赖

- Phase 1 的 `apps/web-api`、`packages/core`、迁移/响应/错误框架、Compose 与 Web 宿主构建。
- 参考 `apps/community-api` 的 scrypt、Cookie/CSRF/Origin、幂等与限流实现。
- 待确认：是否需要多个管理员；建议允许创建多个 `admin` 角色账号，但禁止停用/降级最后一个启用管理员；不提供内容读取接口。

## 3. 架构方案

### 后端

- 在 `apps/web-api/src/` 新增 `auth/`、`admin/`、`workspaces/`、`userState/` 模块及对应路由。`security.ts`/`crypto.ts` 复用 `node:crypto` scrypt（N=32768,r=8,p=3，64 字节密钥）、`SHA-256` 令牌哈希、恒定时间比较；激活码 32 随机字节、仅存哈希、一次性、默认 168 小时过期。
- 初始化管理员放在 `migrate` 入口内（持有迁移 advisory lock 时执行）：仅当 `users` 为空且 `LOGINOTE_BOOTSTRAP_ADMIN_EMAIL`/`PASSWORD` 同时存在时创建管理员及其工作区；仅设置其一时记录配置错误并使 migrate 启动失败；已有用户时忽略变量并打印不含密码的警告。无任何默认账号/密码。
- 会话解析中间件：读取 Cookie → 查 `sessions`（hash 匹配、未撤销、未过期、用户为 active）→ 构造 `{ userId, workspaceId, role, csrfToken }`；所有业务 handler 只从该上下文取租户，绝不接受客户端 `ownerId/accountId/workspaceId`。
- `RateLimiter` 复用 `operations.ts` 的 `rate_limits` upsert 语义；`runIdempotent` 复用规范 JSON 指纹与事务内结果重放语义，键包含 `user_id`、操作名、`Idempotency-Key`。
- `userState` 服务按 `(user_id, workspace_id, kind)` 读写单行 JSONB，`kind` 白名单由 `packages/core` 导出并按阶段扩展；本阶段仅允许 `settings`、`profile`、`knowledge_lifecycle`，其余返回 404。
- 管理员接口单独鉴权（`role === 'admin'`），所有 `/admin/*` 写入记 `audit_logs`（操作者、动作、目标账号、结果、时间），不记录密码/激活码明文。

### 前端

- 在 `src/host/` 增加 `auth` 与 `userState` 适配接口；Web 实现调用 `/api/v1/auth/*`、`/api/v1/user-state/*`，CSRF token 仅保存在内存，`fetch` 带 `credentials: 'include'`、变更请求带 `X-CSRF-Token` 与 `Idempotency-Key`。
- 新增 Web 认证组件：`SignInView`、`ActivateView`（激活码 + 设置密码 12–128 字符确认）、`AdminUsersPanel`（创建账号后一次性显示激活码与过期时间、重新生成、停用/启用、改显示名/角色）。Web 启动先请求 `GET /api/v1/auth/session`：guest 显示登录/激活界面，authenticated 进入应用壳；401 统一跳回登录，停用账号显示不可用提示。Electron 宿主跳过认证门禁。
- `settings`、`profile`、`knowledge_lifecycle` 的读写通过 `userState` 适配器落到服务端 `GET/PUT`；`useAppSettings`、profile 存储保持现有调用接口，Web 目标不再把 localStorage 当权威缓存（仅允许内存态或非数据缓存），Electron 继续原逻辑。Hydration 失败显示明确错误并可重试，不静默覆盖。
- 清理 `SettingsModal.tsx` 的 Web 分支：隐藏“打开数据目录/修改路径/扫描恢复/重置”、资源浏览器认证容器、自动更新入口；隐藏模型供应商编辑与 Key/baseURL 输入（Phase 4 接入只读白名单与默认模型选择前不显示 AI 配置区）；隐藏 `localOnly`/`enableEncryption`/`encryptionPassword`/`cloudSyncEnabled` 控件；说明文案更新为自托管服务端存储及调用云端模型的数据流向。桌面分支保持原 DOM/行为。
- 能力白名单加入 `auth`、`settings`、`profile`、`knowledge_lifecycle`；其余能力仍隐藏。

### 数据库

新增迁移 `002_accounts.sql`：

- `users(id uuid pk, email text not null, email_normalized text generated/unique lower, display_name text, role text check in ('admin','member'), status text check in ('pending','active','disabled'), password_hash text null, created_at, updated_at, activated_at, disabled_at)`；唯一索引 `lower(email)`。
- `activation_codes(id uuid pk, user_id uuid fk, code_hash text unique not null, expires_at timestamptz not null, used_at timestamptz, revoked_at timestamptz, created_at)`；索引 `(user_id, revoked_at)`。重新生成激活码时撤销旧未使用码；默认同时撤销该用户全部会话并将状态置为 `pending`（用于重置密码）。
- `sessions(id uuid pk, user_id uuid fk, token_hash text unique not null, csrf_token text not null, created_at, expires_at timestamptz not null, revoked_at timestamptz, last_seen_at)`；索引 `(user_id)`。
- `workspaces(id uuid pk, owner_user_id uuid unique not null fk, name text not null default '知识库', created_at, updated_at)`；创建账号（pending）时同步创建私有工作区。
- `user_settings(user_id uuid, workspace_id uuid, kind text, value jsonb not null, version integer not null default 1, updated_at, primary key (user_id, workspace_id, kind))`。
- 平台表：`idempotency_results(user_id, idempotency_key, operation, payload_hash, result jsonb, created_at, primary key (user_id, idempotency_key))`、`rate_limits(bucket text pk, used integer, reset_at timestamptz)`、`audit_logs(id, actor_user_id, action, target_user_id, metadata jsonb, created_at)`。
- 兼容策略：历史桌面账号/设置不存在，无需迁移；Web 端读取 `settings` 时服务端剥离受限字段，写入时剥离后存储，返回中不含敏感字段。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| POST | `/api/v1/auth/sign-in` | 登录 | `{email,password}`；需 Origin；限流 | 设置会话 Cookie，返回 `{user,workspace,csrfToken,expiresAt}` | 匿名 | 401 `authentication_failed`、403 `account_disabled`、429 `rate_limited` |
| POST | `/api/v1/auth/activate` | 激活并设置密码 | `{code,password}`；密码 12–128；需 Origin；限流 | 激活账号、设置密码、登录并返回会话 DTO | 匿名 | 400 `activation_invalid`、422 `validation_failed`、429 |
| POST | `/api/v1/auth/sign-out` | 退出 | 需 CSRF/Origin | 撤销当前会话并清 Cookie | 已认证 | 401 |
| GET | `/api/v1/auth/session` | 会话查询 | 可选 Cookie | `{kind:'authenticated',user,workspace,csrfToken,expiresAt}` 或 `{kind:'guest'}` | 可选 | — |
| GET | `/api/v1/admin/users` | 账号列表 | 无 | 账号摘要（id/email/displayName/role/status/createdAt） | admin | 401/403 |
| POST | `/api/v1/admin/users` | 创建账号 | `Idempotency-Key`；`{email,displayName,role?}` | `{user,activationCode,expiresAt}`（激活码仅返回一次） | admin | 409 邮箱已存在、429、400 |
| POST | `/api/v1/admin/users/:id/activation-code` | 重新生成激活码 | `Idempotency-Key`；需 CSRF | `{activationCode,expiresAt}`；撤销旧码与会话 | admin | 404 `not_found`、409 |
| POST | `/api/v1/admin/users/:id/disable` / `enable` | 停用/启用 | `Idempotency-Key`；需 CSRF | 更新后的账号摘要；停用撤销全部会话 | admin | 404、400（最后管理员保护） |
| PATCH | `/api/v1/admin/users/:id` | 修改显示名/角色 | `Idempotency-Key`；`{displayName?,role?}` | 更新后的账号摘要 | admin | 404、400（最后管理员保护） |
| GET | `/api/v1/user-state/:kind` | 读取聚合 | kind ∈ `settings/profile/knowledge_lifecycle` | `{kind,value,version}`；不存在返回默认值与 `version:0` | 已认证（本人工作区） | 404 未知 kind |
| PUT | `/api/v1/user-state/:kind` | 版本条件写聚合 | `{value,expectedVersion}`；`null` 仅创建 | `{version}` | 已认证（本人工作区） | 409 `version_conflict`（含 currentVersion）、422 |

### 权限

- 权限点：`member` 仅访问自己的会话与工作区 user-state；`admin` 额外可访问 `/admin/*`，但所有业务 API 仍只操作自身工作区，管理员角色不带来读取他人学习数据的路径。
- 后端在路由入口统一解析会话、校验 Origin（所有非 GET/HEAD/OPTIONS）与已认证变更的 CSRF；`userState` 写入的 `user_id/workspace_id` 只从会话取，不接受客户端传入；会话 DTO 只返回本人工作区。
- 越权与枚举：非管理员访问 `/admin/*` 返回 403 `forbidden`；访问不存在/非本人的 user-state 仅通过 kind 白名单控制；所有跨用户测试覆盖列表、按 id 操作、停用文档等。管理员接口响应不包含学习内容。
- 前端仅对 `role === 'admin'` 显示账号管理入口；guest 不渲染业务视图；被停用后任何请求返回 401/403 时清理内存会话并回到登录页。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 安全 | `apps/community-api/src/security.ts:1-33` | scrypt 32MiB 配置、`opaqueToken`、`tokenHash`、`passwordWithinBounds`、`constantTimeEqual` | 按相同参数迁入/复用到 web-api 认证模块 |
| 幂等/限流 | `apps/community-api/src/operations.ts:35,49` | `runIdempotent`、`RateLimiter`（`idempotency_results`/`rate_limits`） | 复用模式并改为 `user_id` 维度 |
| 会话/HTTP | `apps/community-api/src/http.ts:70-120` | `sessionDto`、Cookie 设置、Origin/CSRF 校验、安全响应头 | 沿用语义实现 `__Host-`/非 Secure 双 Cookie 名与每会话 CSRF |
| 数据库 | `apps/community-api/migrations/001_auth.sql`、`003_operations.sql` | 账号/会话/幂等/限流表结构参考 | 按本方案 `002_accounts.sql` 重新建模，独立 `loginote` 库 |
| 类型/序列化 | `src/services/userStateService.ts:178-201` | `serializeProfileState`、`serializeSettingsState`、反序列化校验 | 保持字段名；服务端聚合读取/写入复用校验规则 |
| 类型 | `src/types.ts:793-802` | `VaultSettings` 的 `localOnly/enableEncryption/encryptionPassword/cloudSyncEnabled` | Web 服务端剥离/忽略，前端隐藏控件 |
| 前端存储 | `src/services/electronUserState.ts:17-34,179-210` | localStorage 缓存 + user-state 权威；`isElectron` | Web 目标改为 `userState` 适配器，不从 localStorage 取权威 |
| 前端设置 | `src/components/SettingsModal.tsx:526,551,600` | 数据目录区、路径显示、`LlmSettingsPanel` 渲染 | Web 分支隐藏目录/模型编辑/加密字段；桌面分支保持 |
| 前端设置 | `src/components/useAppSettings.ts:64`、`src/services/ui/settingsPersistence.ts`、`settingsHydration.ts` | 设置读取/保存/水合状态机 | 复用状态机并把读写函数切到宿主适配器 |
| 前端启动 | `src/App.tsx:722`、`src/components/useVaultStartup.ts` | 启动时 `hydrateFromUserState` 与 LLM 加载 | 加入会话门禁与 Web user-state hydration 顺序 |
| 桌面 IPC | `src/electron/main.ts:2208-2244` | `user-state:load/save-profile/settings/llm` | 作为桌面兼容参考；Web 以 HTTP 端点替换 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 编写 `002_accounts.sql` 迁移与数据访问层 | `apps/web-api/migrations/002_accounts.sql`、`src/auth/repository.ts`、`src/userState/repository.ts` | 迁移幂等；唯一约束/外键/索引符合设计；集成测试通过 |
| 2 | 实现密码/令牌 scrypt 安全工具与限流/幂等工具 | `src/auth/security.ts`、`src/platform/operations.ts` | 复用 community-api 参数；限流可触发 429；幂等重放同结果、不同体 409 |
| 3 | 实现 migrate 管理员初始化与账号/激活服务 | `src/migrate.ts`、`src/auth/service.ts`、`src/admin/service.ts` | 空库创建管理员及工作区；缺一变量失败；已有用户忽略并警告；激活码一次性/过期/撤销正确 |
| 4 | 实现会话解析、Cookie/CSRF/Origin 中间件与认证路由 | `src/http/session.ts`、`src/routes/auth.ts` | 登录/激活/退出/会话 DTO 符合契约；停用立即失效；统一 401 不泄露账号存在性 |
| 5 | 实现管理员路由与审计日志 | `src/routes/admin.ts`、`src/audit.ts` | 仅 admin 可访问；不返回学习内容；最后管理员保护；审计不含密码/激活码 |
| 6 | 实现 `user-state` 版本聚合接口与 kind 白名单 | `src/routes/userState.ts`、`packages/core/src/userStateKinds.ts` | GET/PUT 语义、409、settings 字段剥离、未知 kind 404 经测试 |
| 7 | 实现 `src/host/web` 认证与 user-state 客户端及内存 CSRF 处理 | `src/host/types.ts`、`src/host/web/{http,auth,userState}.ts` | 401/403/409 错误映射为可识别错误类型；不把 token 写 localStorage |
| 8 | 实现登录/激活/管理员界面与会话门禁 | `src/components/web/*`、`src/App.tsx`、`src/host/capabilities.ts` | Web guest 仅见登录/激活；admin 见账号面板；激活码仅显示一次；桌面界面不变 |
| 9 | Web 设置页清理与 user-state 接入 | `src/components/SettingsModal.tsx`、`src/components/useAppSettings.ts`、profile 存储服务 | Web 隐藏目录/加密/云同步/供应商编辑；settings/profile/knowledge_lifecycle 读写落服务端；文案更新 |
| 10 | 越权、限流、并发与浏览器 E2E 测试 | `apps/web-api/tests/`、`apps/web-e2e/` | 跨用户访问被拒；双窗口 PUT 409；E2E 走通管理员建号→激活→登录→设置保存→退出 |

## 6. 验收标准与风险

### 验收标准

- [ ] `users/activation_codes/sessions/workspaces/user_settings/idempotency_results/rate_limits/audit_logs` 表结构与约束符合设计，迁移可重复执行。
- [ ] 空库管理员初始化、激活码一次性/7 天过期/撤销、密码长度与 scrypt 哈希、会话 30 天绝对过期与停用即撤销均通过集成测试。
- [ ] 登录失败统一 `401 authentication_failed`；非 GET 校验 Origin，已认证变更校验 CSRF；登录/激活/管理写接口限流生效。
- [ ] `user-state` 三个 kind 的 GET/PUT、不存在默认值、`expectedVersion` 冲突 409、`settings` 受限字段剥离均符合契约。
- [ ] 页面可完成管理员创建账号、激活码显示一次、成员激活登录退出；Web 设置页不再出现本地目录、加密/云同步与供应商 Key 编辑。
- [ ] 权限控制符合预期：member 不能访问 `/admin/*`；admin 无法读取他人笔记/设置；跨用户与匿名请求均被拒绝且不枚举资源。
- [ ] 未提前实现 Phase 3+ 的笔记、模型、资料、学习接口；Electron 认证与桌面设置行为未改变。
- [ ] 自动化集成测试、越权测试与至少一条浏览器 E2E 通过；Web 构建无 Key 泄漏。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 管理员重置密码时旧会话与旧密码的语义 | 旧密码仍可登录或会话未失效 | 重新生成激活码同时撤销全部会话、状态置 `pending`，激活后恢复 `active` |
| 最新管理员被停用/降级导致系统锁死 | 无人能管理账号 | 服务端拒绝停用/降级最后一个 active admin；测试覆盖 |
| `settings` 旧客户端字段被拒绝导致保存失败 | 前端无法保存设置 | 写入时剥离受限字段而非报错；响应永不返回这些字段 |
| localStorage 仍被其他模块间接读写 | Web 数据分叉回本地 | Web 目标启动与持久化统一走宿主适配器；CI 静态检查禁止 Web 构建引入数据回退模块 |
| 会话 Cookie 在 HTTP 内网与 HTTPS 反代下的属性差异 | 登录失败或 Cookie 不安全 | 严格按 `LOGINOTE_PUBLIC_URL` 协议决定 Cookie 名与 `Secure`；增加对应配置测试 |
