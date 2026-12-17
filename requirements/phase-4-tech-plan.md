# 《模型配置、AI workflow 网关与用量配额》Phase 4 技术方案

## 1. 阶段目标

让服务端统一持有模型供应商与 API Key，并向浏览器暴露受控 AI 工作流能力：`.env` 配置校验与 4 种 `apiType` 适配、无敏感信息的 `/llm/config`、仅开放 `plan-generation` 与 `study-task-generation` 的 workflow SSE 网关与取消、每用户并发/速率/月度 token 配额、`llm_usage` 记录与预留 Job 查询/取消接口；Web 设置页改为只读白名单并选择默认模型偏好，未迁移 AI 入口隐藏。完成后首个可部署里程碑满足“Key 不进入浏览器”，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- `${LLM_*}` 环境配置解析与启动校验：`LLM_PROVIDERS`、默认供应商、每家 `TYPE/NAME/BASE_URL/API_KEY/MODELS/DEFAULT_MODEL/VISION_MODELS`、`LLM_WORKFLOW_BINDINGS_JSON`、配额/并发/速率变量；缺失或无效仅禁用 AI 并返回 `missingReason`，不阻塞启动与笔记使用；Key/baseURL 绝不返回前端或写入日志。
- 4 种 `apiType`（`openai-compatible`、`anthropic`、`gemini`、`ollama`）的服务端同步/流式适配与安全错误映射。
- `GET /api/v1/llm/config` 只读元数据；`user-state` 开放 `llm_preference` kind（白名单内默认模型）。
- `POST /api/v1/ai/workflows/:workflowId/stream`（SSE：首事件 `stream`，随后 `chunk` 沿用 `StreamChunk` 语义、`end`、`error`，15s 心跳）；`POST /api/v1/ai/streams/:streamId/cancel`；`Idempotency-Key` 去重与不重复计费。
- 工作流迁移：`plan-generation`（含 PlanBuilder 当前上下文输入与输出预算/截断恢复逻辑迁至服务端）与 `study-task-generation`；其余 workflowId 返回 404 且 Web UI 隐藏入口；不提供通用 `llm:request` 代理。
- `llm_usage` 表、月度 token 配额（默认 2,000,000，0 不限）、并发流上限（默认 2）、每分钟请求上限（默认 20），超限 `429 quota_exceeded`/`rate_limited` 带 `Retry-After`。
- 基于 pg-boss 的 JobService 与 `GET /api/v1/jobs/:id`、`POST /api/v1/jobs/:id/cancel` 预留端点（供 Phase 5+ 业务使用）。
- 前端 Web 模型设置（只读供应商/模型白名单 + 默认模型偏好）；Web AI 客户端（POST SSE）替换 `callLLM`/`callLLMStream` 的 Web 路径；PlanBuilder/NoteEditor 计划与学习任务生成接入服务端；隐藏未迁移 AI 按钮。

### 本阶段不实现

- 其他 40 个 workflow（flow-analysis、review-tutor、review-scoring、knowledge-mastery-scoring、textbook-* 等）的迁移与入口（按阶段 7/8 或立项处理）。
- 价格表/计费/账单 UI；用户自带 Key；模型供应商在线编辑/探测（Web 端移除）。
- 资料上传/检索/长任务实现（Phase 5+）；完整迁移、切换（Phase 9–10）。

### 前置依赖

- Phase 1 配置/DB/HTTP 基础与 Compose；Phase 2 会话/幂等/限流；Phase 3 笔记与 user-state 读取（供工作流上下文）。
- 桌面现有提示词与注册表：`src/workflows/workflowRegistry.ts`、`planGenerationPrompt.ts`、`studyTaskPrompt.ts`、`src/services/planGenerationRunner.ts`；四种供应商适配参考 `src/services/llmService.ts`、`src/electron/apiHandlers.ts`。
- `docs/web-platform/env-reference.md` §4、`api-contracts.md` §5、`threat-model.md` T4/T6。
- 需确认：需求中的 `LLM_WORKFLOW_BINDINGS_JSON` 是否允许指定非默认模型；按 env-reference 支持 `{workflowId: providerId}` 与 `{workflowId:{provider,model}}` 两种形态并校验白名单。

## 3. 架构方案

### 后端

- `apps/web-api/src/llm/config.ts`：从环境变量读取并校验供应商与绑定；`available=false` 时记录 `missingReason`（不含 Key/baseURL）；任何日志、错误响应与 `/llm/config` 不得包含 Key、baseURL 或原始配置。
- `src/llm/providers/`：按 4 种 `apiType` 封装请求构造、流式响应解析（OpenAI 兼容 SSE、Anthropic SSE、Gemini 流式、Ollama NDJSON）、usage token 提取与错误分类；统一上游错误为 `llm_upstream_error 502`，安全映射消息不泄露上游原始响应。
- `src/workflows/`：`registry.ts` 定义服务端允许的 workflow（本阶段仅 `plan-generation`、`study-task-generation`）及输入 Zod schema（放 `packages/core/src/workflows/` 与前端共享）；`planGenerationRunner` 的截断重试/兼容回退逻辑移入服务端，客户端一次请求对应服务端受控多次上游调用；`study-task-generation` 由服务端按 `noteId`/草稿标题正文构建 prompt。
- Prompt 与领域输入：`plan-generation` 输入包含目标、期望成果、每日时长、周预算、起止/工作日/节奏/先修等当前 `PlanBuilder.tsx:815-850` 发送的领域字段（明确拒绝 `systemPrompt/provider/baseURL/apiKey/model`）；服务端从 `packages/core` 读取模板并拼接上下文/记忆；`study-task-generation` 输入 `{noteId,title?,content?,ancestorTitles?}`（长度校验），服务端从工作区读取已保存笔记并校验归属，禁止客户端覆盖 systemPrompt。
- SSE 与流管理：`src/ai/streams.ts` 维护内存中的活跃流注册表（streamId、userId、workspaceId、workflowId、AbortController、完成状态）；响应设置 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`；首事件 `stream` 返回 `{streamId}`；后续 `chunk` 透传/规范化 `StreamChunk`；`end` 含 usage；`error` 用统一错误码；心跳 15s。断开连接或 cancel 触发上游 Abort，检查点后停止调用。取消端点仅允许流所有者，跨用户 404。
- 幂等与计费：`Idempotency-Key` 必填；启动前以事务/幂等表锁检查 `(user_id, key)`，同 key 不同请求体返回 409 `idempotency_conflict`；首次请求完成时把最终内容/usage 结果写入 `idempotency_results`，相同请求重试直接重放存储结果（SSE 形式重放），不再次调用模型/计费；进行中重复请求返回 409/429（错误码使用 `idempotency_conflict` 并附说明）。`llm_usage` 每次上游调用写一条，预留行在启动时创建、完成/失败/取消时更新实际 token 与状态。
- 配额与限流：启动前检查当月 token 累计（含预留）是否超过 `LLM_USER_MONTHLY_TOKEN_QUOTA`，超限返回 429 `quota_exceeded` + `Retry-After` 到次月；并发流用内存计数（v1 单 API 实例）检查 `LLM_USER_MAX_CONCURRENT_STREAMS`；请求速率复用 Phase 2 `RateLimiter` 按用户限流 `LLM_USER_REQUESTS_PER_MINUTE`。
- JobService：封装 pg-boss 12.42.1 初始化（schema 如 `pgboss`，由 migrate/worker 启动时创建队列）；Job 元数据（`userId/workspaceId/kind/progress/resultRef`）存于 job data，状态由 pg-boss 状态映射为 `queued|running|succeeded|failed|cancelled`；`GET /jobs/:id` 按所有者校验，`POST /jobs/:id/cancel` 调用取消并设置协作取消标记；本阶段不注册具体业务消费者，仅提供集成测试用测试队列。

### 前端

- `src/host/web/llm.ts`：调用 `GET /api/v1/llm/config` 与 `user-state/llm_preference`；`src/host/web/aiClient.ts` 用 `fetch` 读取 SSE 流（POST 携带 `X-CSRF-Token`、`Idempotency-Key`），解析 `stream/chunk/end/error` 事件并复用现有 `StreamChunk` 回调接口；`AbortSignal` 触发调用 cancel 端点并关闭连接；错误码映射为中文提示（未配置、配额、限流、上游错误、取消）。
- 现有 `llmService.ts` 的 `callLLM`/流式调用在 Web 目标转发到宿主 `aiClient`；请求不再携带 provider/apiKey/baseURL；调用点只传 workflowId 与类型化输入。桌面 Electron 继续现有 IPC 与服务层。
- `PlanBuilder`：提交类型化计划输入到 `plan-generation`，移除 Web 端本地重试/截断恢复控制（由服务端执行）；展示服务端返回进度/流式内容与最终解析结果；取消按钮调用 abort/cancel。`NoteEditor` 的“生成学习任务”改为提交 `study-task-generation` 输入并解析服务端 `response`。
- 设置：`SettingsModal`/`LlmSettingsPanel` 在 Web 目标新增只读模式：展示可用状态与 `missingReason`、供应商/模型白名单（只读）、默认模型白名单下拉并保存到 `llm_preference`（409 提示刷新）；移除新增/编辑/删除供应商、API Key/baseURL 输入与工作流绑定编辑；桌面保持原组件与能力。
- 能力白名单仅开放 `ai:plan-generation`、`ai:study-task-generation`；其余 AI 入口（逻辑检查、心流分析、复习导师、评分、教材、概念补全、Agent 等）在 Web 构建隐藏，不显示假可用按钮。

### 数据库

新增迁移 `004_ai_usage.sql`：

- `llm_usage(id uuid pk, user_id uuid not null, workspace_id uuid not null, workflow_id text not null, provider_id text not null, model text not null, request_id uuid not null, call_index int not null default 0, idempotency_key text, input_tokens int not null default 0, output_tokens int not null default 0, status text not null check in ('reserved','succeeded','failed','cancelled'), latency_ms int, error_code text, created_at timestamptz not null default now(), completed_at timestamptz)`；索引 `(user_id, created_at)`、`(workspace_id, created_at)`、唯一 `(user_id, request_id, call_index)`。
- 配额按月汇总该用户 `input_tokens + output_tokens`；`user_settings` 新增 `llm_preference`（`{provider, model}`，JSONB + version）不需新表；Job 队列使用 pg-boss schema，不新建业务任务表。
- 兼容策略：桌面 `user-state/llm.json` 不被读取或导入；Web 不存储任何供应商 Key/baseURL。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| GET | `/api/v1/llm/config` | 模型只读元数据 | 无 | `{available,defaultProvider,providers:[{id,name,models,defaultModel,visionModels}],workflows,defaultModelWhitelist,missingReason}`；绝无 Key/baseURL | 已认证 | 401 |
| GET/PUT | `/api/v1/user-state/llm_preference` | 默认模型偏好 | PUT `{value:{provider,model},expectedVersion}`；校验白名单 | `{kind,value,version}` / `{version}` | 已认证（本人） | 409、422 非白名单 |
| POST | `/api/v1/ai/workflows/:workflowId/stream` | workflow SSE | `Idempotency-Key` 必填；需 CSRF/Origin；类型化输入 schema；仅 `plan-generation`/`study-task-generation`；未知字段拒绝 | SSE：`stream{streamId}`→`chunk`→`end{usage}`/`error`；心跳 15s | 已认证（本人工作区配额） | 400 未知字段/缺幂等、404 未迁移 workflow、409 幂等、429 配额/限流、502 上游、503 `llm_not_configured` |
| POST | `/api/v1/ai/streams/:streamId/cancel` | 取消流 | 需 CSRF/Origin；无/空 body | `{cancelled:true}` | 已认证（仅流所有者） | 404 `not_found` |
| GET | `/api/v1/jobs/:id` | Job 查询（预留） | 无 | `{id,kind,status,progress,error?,resultRef?,createdAt,updatedAt}` | 已认证（Job 所属用户/工作区） | 404 `job_not_found` |
| POST | `/api/v1/jobs/:id/cancel` | Job 取消（预留） | 幂等；需 CSRF | `{status:'cancel_requested'|'cancelled'}` | 已认证（所有者） | 404、409 不可取消状态 |

### 权限

- 所有 AI 端点要求有效会话并校验 Origin/CSRF；流必须属于当前用户，cancel 不可取消他人流（按 404 处理不枚举）。
- 服务端是模型/供应商/Key/提示词的唯一权威；不接受客户端 `provider/model(baseUrl/apiKey)/systemPrompt`，未知字段直接 400 `invalid_request`；请求日志不记录 prompt 与模型完整输出，只记录 usage 元数据与 requestId。
- 配额/限流按用户维度执行，管理员不绕过；上游错误安全映射，不暴露 Key/baseURL/上游原始响应。
- 前端根据 `/llm/config.available` 与能力白名单决定设置/入口显隐；不可用时显示明确说明而非失败按钮。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 工作流注册 | `src/workflows/workflowRegistry.ts:28-55` | `plan-generation`、`study-task-generation`、`textbook-*` 等模板定义 | 迁出这两个工作流的模板/默认参数到 `packages/core`；其余暂不开放 |
| 提示词 | `src/workflows/planGenerationPrompt.ts`、`studyTaskPrompt.ts` | 系统提示词 | 放共享核心供服务端渲染，浏览器不可传 |
| 计划生成 | `src/services/planGenerationRunner.ts:1-100` | 输出预算、截断恢复/兼容回退 | 纯逻辑迁移到服务端 workflow 执行器 |
| 计划 UI | `src/components/PlanBuilder.tsx:800-860` | `runPlanGeneration` 入参字段（目标/时长/预算/约束/草稿） | 提炼为类型化输入 schema，加入宿主 AI 客户端替换 |
| 学习任务 UI | `src/components/NoteEditor.tsx:446-470` | `callLLM({workflow:'study-task-generation', userInput})` | 改为类型化输入与 SSE 响应解析，服务端读取/校验笔记 |
| 供应商适配 | `src/services/llmService.ts:40-130`、`src/electron/apiHandlers.ts:28-130,190-230` | 4 种 apiType 的 URL/请求体/响应解析 | 作为服务端 `llm/providers` 适配的语义参考（含流式差异） |
| 路由选择 | `src/services/llmProviderSelection.ts`、`llmStorage.ts`、`llmModelSelection.ts` | 供应商选择、白名单偏好、模型校验 | 服务端按 `.env` 绑定/白名单复现并校验 `llm_preference` |
| 设置 UI | `src/components/LlmSettingsPanel.tsx:30-130`、`src/components/SettingsModal.tsx:600` | 供应商/绑定/Key 编辑面板 | Web 新增只读配置与默认模型选择，桌面保留原面板 |
| SSE/事件 | `docs/web-platform/api-contracts.md` §1.6、§5；`src/types.ts` `StreamChunk` | SSE 事件名、StreamChunk 语义 | 服务端事件与前端解析复用同一数据结构 |
| 队列 | `docs/web-platform/spikes/README.md`（pg-boss 12.42.1 验证） | `{ PgBoss }` 命名导出、PG18 可用 | JobService 使用 pg-boss，不引入 Redis/自建队列表 |
| 配置 | `docs/web-platform/env-reference.md` §4、§6 | 变量命名/校验/示例 | `deploy/.env.example` 补充 LLM 配置与配额默认值 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 实现 `.env` LLM 配置解析、校验与非敏感快照 | `apps/web-api/src/llm/config.ts`、`deploy/.env.example` | 缺失/非法配置不阻塞启动并返回 `missingReason`；无 Key/baseURL 泄露测试通过 |
| 2 | 迁移 `004_ai_usage.sql` 与用量/配额/限流服务 | `apps/web-api/migrations/004_ai_usage.sql`、`src/ai/usage.ts`、`src/ai/quota.ts` | 月度汇总、并发/速率限制、429/Retry-After 测试通过；预留与结算一致 |
| 3 | 实现 4 种 apiType 服务端适配与 SSE 输出 | `src/llm/providers/*`、`src/llm/stream.ts` | 4 种 provider 的流式/非流式解析与错误映射用本地假上游测试；取消检查点生效 |
| 4 | 迁出两个 workflow 的输入 schema/提示词/执行器 | `packages/core/src/workflows/*`、`apps/web-api/src/workflows/*` | 严格拒绝额外字段；plan-generation 截断恢复与 study-task-generation 输出正确 |
| 5 | 实现 workflow stream 路由、幂等重放与 cancel 路由 | `src/routes/aiWorkflows.ts`、`src/ai/streams.ts` | SSE 首事件/心跳/取消/重放不重复计费；未迁移 workflow 返回 404 |
| 6 | 实现 `/llm/config` 与 `llm_preference` user-state kind | `src/routes/llmConfig.ts`、`src/userState/kinds.ts` | 返回字段完整且不含敏感信息；非白名单模型偏好 422 |
| 7 | 初始化 pg-boss 并实现 JobService 与 Job 预留接口 | `src/jobs/jobService.ts`、`src/routes/jobs.ts`、migrate/worker 入口 | 测试队列创建/查询/取消及所有权校验通过；跨用户 404 |
| 8 | 前端 Web AI 客户端（SSE/cancel）与宿主接入 | `src/host/web/{aiClient,llm}.ts`、`src/services/llmService.ts` | Web 调用只含 workflowId/领域输入；取消/错误映射正确；桌面 IPC 不变 |
| 9 | 迁移计划与学习任务生成调用点并隐藏未迁移 AI 入口 | `src/components/PlanBuilder.tsx`、`src/components/NoteEditor.tsx`、`src/host/capabilities.ts` | Web 端这两个流程端到端可用；其他 AI 按钮不显示/不可达 |
| 10 | Web 模型设置只读页 + 测试与 Key 扫描 | `src/components/LlmSettingsPanel.tsx`、`src/components/SettingsModal.tsx`、测试与 CI | 设置只读白名单/默认模型选择；无 Key/baseURL 出现在网络响应、源码与构建产物 |

## 6. 验收标准与风险

### 验收标准

- [ ] `llm_usage` 表与配额/限流逻辑符合设计；同一请求重试不重复调用模型/计费，取消后不再继续计费。
- [ ] `/llm/config`、stream、cancel、jobs 预留端点的正常、越权、取消、幂等、错误场景符合契约；未迁移 workflowId 返回 404。
- [ ] 页面可完成 PlanBuilder 计划生成与 NoteEditor 学习任务生成（含取消与配额超限提示）；默认模型偏好保存生效且仅限白名单。
- [ ] 浏览器网络请求、源码与构建产物中永远看不到 API Key、baseURL；服务端日志不含 prompt/Key/模型完整输出。
- [ ] 权限控制符合预期：匿名 401、跨用户操作 404、管理员不绕过配额；客户端未知字段（systemPrompt/provider/key/model）被拒绝。
- [ ] 模型配置缺失/无效时 AI 入口明确不可用且笔记功能不受影响；未迁移 AI 入口隐藏且无假可用按钮。
- [ ] 未提前实现 Phase 5+ 资料/教材/学习闭环 workflow 与页面；Phase 1–3 功能与桌面构建未回归。
- [ ] 自动化集成测试（假模型上游）、配额/限流测试、越权测试与浏览器 E2E 通过；CI Key 扫描通过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 4 种 apiType 的流式协议与 usage 字段不一致 | 解析失败或 token 统计缺失 | 每种适配独立 fixture 测试；缺 usage 时服务端按响应文本估算并标记，错误映射不泄露上游正文 |
| 计划生成截断重试多次调用上游导致配额/幂等复杂 | 重复计费或超额 | 一次客户端请求绑定一个 requestId；每次上游调用写独立 `llm_usage` 行并计入配额；重试不重复创建 requestId |
| 并发流与月配额检查竞态 | 超额调用共享 Key | 启动前事务内预留配额行并串行检查；完成/取消按实际更新；集成测试覆盖并发 |
| 进行中重复 `Idempotency-Key` 请求的处理语义 | 客户端误以为重复收费 | 已完成请求重放结果；进行中返回明确冲突并由前端取消/重试；文档写明 |
| 提示词从渲染进程迁出后与桌面行为漂移 | 计划/任务质量变化 | 模板与输入字段逐项对照测试；保留桌面原实现，Web 使用共享核心版本 |
| 未迁移 AI 按钮仍可能被键盘/旧状态触发 | 出现假可用入口 | 能力白名单同时控制渲染与调用分发；Web 宿主对未迁移 workflow 抛出明确错误并由 UI 隐藏 |
