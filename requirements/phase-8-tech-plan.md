# 《核心学习闭环、追加事件与认知确认写入》Phase 8 技术方案

## 1. 阶段目标

在 Web 端打通核心学习闭环：用户在知识笔记上生成并作答简测、进行苏格拉底式复习与复述、按 DSR 排期复习；复习结果以稳定 id 幂等写入追加型事件并同步更新笔记 DSR 状态；认知块/关系采用“预览 → 确认写入”，确认前不落库；提供画像/掌握度读模型与报告 Blob 导出；`cognition` 由独立窗口改为应用内视图。完成后浏览器端“项目→资料→教材→简测/复习→确认写入认知”的主要学习路径可用，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- 服务端开放学习所需 AI workflow（类型化输入、服务端提示词/校验，不接受客户端 `systemPromptOverride`）：`quick-check-generate`、`quick-check-evaluate`、`review-tutor`、`review-scoring`；对应提示词与领域校验从渲染进程迁入共享核心，复用 Phase 4 网关、SSE、配额与 `llm_usage`。
- 追加型事件 API 与表：`learning_episodes`、`review_records`、`learning_events`；客户端稳定事件 id 唯一约束实现幂等，重复提交不重复累计；`review_records` 提交时在同一事务内由服务端 DSR 纯函数更新对应笔记 `note_user_states`（`dsrState`），重复 id 不重复排期。
- 认知聚合：`cognition_items`、`cognition_relations`（保留 id/revision）；`GET /cognition`、`POST /cognition/preview`（只校验/返回差异，不写库）、`POST /cognition/confirm`（事务内按 revision/幂等键写入；冲突 409）。
- 读模型：`GET /profile/read-model`、`GET /mastery/read-model`；打开 `style_raw`、`style_snapshot`、`style_trend`、`wordcloud` 等 user-state 聚合 kind；`mastery_timeline` 以 `generated_artifacts` 保存/读取；服务端判定“今天/到期”使用用户时区（`settings.timezone`，默认待确认）。
- 前端宿主适配：简测、复习对话/评分、复述/学习事件、认知预览/确认、画像/掌握度读模型；复用现有组件并接入 Web 适配器；`cognition.html` 的 `CognitionManager` 在 Web 改为应用内路由/抽屉；报告导出 `analysis:export` 改为浏览器 Blob 下载。
- 权限、越权、多标签幂等与浏览器 E2E 测试。

### 本阶段不实现

- 桌面学习状态文件（`personal-cognition.json`、`learning-episodes.json`、`mastery-timeline.json`、`flow-review-statistics.json`、`style-*.json` 等）的批量导入（Phase 9 统一导入器实现；本阶段提供对应表/聚合与读取 API，兼容导入后读取）。
- 完整桌面目录导入、工作区归档（Phase 9）；迁移切换与运维（Phase 10）。
- Agent、STORM、场景/交互图等高级能力（逐项立项）；未迁移的 `flow-analysis` 等 AI 功能入口隐藏。
- 跨设备实时协同、学习计划自动排程重构（沿用现有客户端/服务端 DSR 纯函数语义）。

### 前置依赖

- Phase 2 会话/workspace/user-state 版本聚合；Phase 3 笔记与个人状态版本；Phase 4 workflow 网关/配额/SSE；Phase 5/6 资料检索能力（简测参考片段可来自笔记正文与资料检索）；Phase 7 artifact 与生成物读取。
- 现有领域实现：`src/services/quickCheck/index.ts`、`src/services/reviewScheduler.ts`、`src/services/reviewAssessment.ts`、`src/services/reviewSegmentScoring.ts`、`src/services/cognition/{store,revisionCore,changeProposals}.ts`、`src/services/memory/episodeStore.ts`、`src/services/learningAbility/timelineStore.ts`、`src/services/masteryReadModel.ts`、`src/components/ReviewChat.tsx`、`src/electron/main.ts:1320,2167-2204`。
- 需确认：用户时区默认值（建议在 Web 设置中保存 IANA `timezone`，缺省按 UTC 或首次登录浏览器时区写入）；`cognition` 预览/确认的候选数据来源（简测/复习评估/复述）。

## 3. 架构方案

### 后端

- `apps/web-api/src/learning/`：`eventsService.ts`（追加 `learning_episodes`、`learning_events`、`review_records`，批量事务 + `ON CONFLICT DO NOTHING` 幂等返回 accepted/duplicated id 列表）、`dsrService.ts`（将 `reviewScheduler.ts` 纯函数迁入 `packages/core/src/learning/scheduler.ts`，按用户时区计算到期/排期，同事务更新 `note_user_states.data.dsrState` 与 `notes.version`）、`readModels.ts`（从笔记、事件、复习记录、认知聚合计算掌握度/画像读模型，必要时读 `generated_artifacts` 的 `mastery_timeline`）。
- `apps/web-api/src/cognition/`：`repository.ts`、`service.ts`（`preview` 仅解析校验候选变更并生成规范化 diff/基线摘要；`confirm` 重新读取当前 items/relations revision，校验基线摘要与 `expectedRevisions`，事务写入并递增 revision；幂等键存结果；冲突返回 409 `version_conflict` 含冲突 id/currentRevision）。
- `apps/web-api/src/workflows/` 扩展白名单：`quick-check-generate`、`quick-check-evaluate`、`review-tutor`、`review-scoring`；实现服务端校验/有限修复循环（如简测 JSON 结构校验与一次修复）并在结束事件返回最终 JSON/usage；输入 schema 定义在 `packages/core/src/workflows/`；提示词从 `src/services/quickCheck/*`、`src/services/review*`、`src/workflows/reviewPrompt.ts` 抽取；不暴露客户端自定义提示词。
- 复习/简测结果写入：评估在客户端展示阶段不落库；用户确认后客户端提交 `review_records`（含稳定记录 id、评分/证据摘要）、`learning_episodes`（含稳定 id）与可选认知候选确认；服务端重复 id 不重复累计 DSR/学习事件。多标签同时提交相同 id 只成功一次，返回当前状态。
- 时区：所有服务端“今天/到期”计算读取 `user_settings.settings.timezone`（IANA 校验，缺失用默认值并写回），日期字符串仍保持 `YYYY-MM-DD` 语义；返回读模型含 `asOfDate`/`timezone`。
- 报告导出：Web 端由前端生成 Blob；服务端不提供沙箱路径/系统保存对话框。

### 前端

- 扩展 `src/host/web/learning.ts`、`cognition.ts`：调用事件追加、认知预览/确认、读模型、user-state 风格/词云 kind；调用 Phase 4 `aiClient` 执行已迁移 workflow。
- 组件接入：`ReviewChat.tsx`、简测组件（`src/components/quickCheck/*`）、`ReviewHub.tsx`、`PersonalCognitionPanel.tsx`、`CognitionManager.tsx`、画像/掌握度视图通过宿主适配器获取数据；计划与复习中的 AI 调用发送类型化领域输入，取消/停止沿用 `AbortSignal` 与 cancel 端点。
- 认知“预览→确认写入”：用户在预览面板审阅候选新增/修改/关系变更后才可点击确认；取消/离开不调用 confirm、不落库；确认后刷新认知列表与读模型；409 时提示重新预览。
- 简测/复习：生成、作答、评估、通过确认后写入事件与 DSR 状态；多标签重复确认由服务端幂等保证不重复累计。
- `cognition.html` 入口在 Web 不构建，`CognitionManager` 挂载为应用内视图/抽屉（Electron 独立窗口保持）；`analysis:export` 在 Web 改为从内容生成 Blob 下载。
- 能力白名单开放简测、复习、认知、画像/掌握度、报告导出；未迁移 AI 与高级能力继续隐藏。

### 数据库

新增迁移 `008_learning.sql`：

- `learning_episodes(workspace_id uuid not null, id text not null, user_id uuid not null, episode_type text not null, occurred_at timestamptz not null, payload jsonb not null, created_at timestamptz not null default now(), primary key (workspace_id, id))`；索引 `(workspace_id, user_id, occurred_at desc)`。
- `review_records(workspace_id uuid not null, id text not null, user_id uuid not null, note_id text, review_kind text not null, occurred_at timestamptz not null, payload jsonb not null, created_at timestamptz not null default now(), primary key (workspace_id, id))`；索引 `(workspace_id, note_id, occurred_at desc)`。
- `learning_events(workspace_id uuid not null, id text not null, user_id uuid not null, kind text not null, occurred_at timestamptz not null, payload jsonb not null, created_at timestamptz not null default now(), primary key (workspace_id, id))`；索引 `(workspace_id, user_id, kind, occurred_at desc)`。
- `cognition_items(workspace_id uuid not null, id text not null, revision integer not null default 1, payload jsonb not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz, primary key (workspace_id, id))`；`cognition_relations(workspace_id uuid not null, id text not null, revision integer not null default 1, source_id text not null, target_id text not null, payload jsonb not null, created_at, updated_at, deleted_at, primary key (workspace_id, id))`；索引含外键引用 id。
- 追加表只插入不更新；`user_settings` 开放 `style_raw/style_snapshot/style_trend/wordcloud` kind（无新表）；`mastery_timeline` 产物复用 `generated_artifacts`；事件 payload 保留桌面未知字段兼容导入。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| POST | `/api/v1/learning/episodes` | 追加学习事件 | `{events:[{id,type,occurredAt,payload}]}`；需 CSRF/Origin；id 稳定；批量上限 | `{accepted:[id],duplicated:[id]}` | 已认证（本人工作区） | 401/422/413 |
| POST | `/api/v1/learning/events` | 追加流统计等事件 | `{events:[{id,kind,occurredAt,payload}]}` | 同上 | 已认证 | 401/422 |
| POST | `/api/v1/review/records` | 追加复习记录并更新 DSR | `{records:[{id,noteId,occurredAt,kind,payload}]}`；需 CSRF | `{accepted,duplicated,noteStates:[{noteId,version}]}` | 已认证 | 409 版本冲突（如需要）、422 |
| GET | `/api/v1/cognition` | 读取认知库 | 无 | `{items,relations,version/eTag}` | 已认证 | 401 |
| POST | `/api/v1/cognition/preview` | 预览候选变更 | `{proposals:[...]}`；需 CSRF；不写库 | `{diff,candidateDigest,revisions}` | 已认证 | 422 |
| POST | `/api/v1/cognition/confirm` | 确认写入 | `Idempotency-Key`；`{candidateDigest,changes,expectedRevisions}`；需 CSRF | `{items,relations,revisions}` | 已认证 | 409 基线/revision 冲突、422、400 缺幂等 |
| GET | `/api/v1/profile/read-model` | 画像读模型 | 可选 `asOfDate`/时区来自设置 | `{profile,derived,evidenceSummary,timezone,asOfDate,version?}` | 已认证 | 401 |
| GET | `/api/v1/mastery/read-model` | 掌握度读模型 | 可选 `noteId` | `{timeline,notesMastery,timezone,asOfDate}` | 已认证 | 401/404 |
| PUT/GET | `/api/v1/user-state/:kind` | 扩展 kind | kind ∈ `style_raw/style_snapshot/style_trend/wordcloud` | 同 Phase 2 | 已认证 | 409/422 |
| POST | `/api/v1/ai/workflows/:workflowId/stream` | 复用网关 | 新增白名单：`quick-check-generate`、`quick-check-evaluate`、`review-tutor`、`review-scoring` | SSE 同 Phase 4 | 已认证（配额） | 404/422/429/502/503 |
| POST | `/api/v1/ai/streams/:id/cancel` | 复用取消 | 无 | `{cancelled:true}` | 所有者 | 404 |

### 权限

- 所有学习/认知/读模型端点要求会话并从会话解析 `user_id/workspace_id`；事件/记录/认知写入与读取均按工作区过滤；跨用户 id 返回 404/403 不枚举；`review_records` 的 `note_id` 必须属于当前工作区并校验存在。
- 写接口校验 Origin + CSRF；追加事件按稳定 id 幂等；认知确认要求 `Idempotency-Key` 与 revision 基线；AI workflow 受 Phase 4 配额/限流/并发约束。
- 前端未确认前不调用 confirm、不提交事件；画布/认知管理入口仅登录用户自身数据可见；管理员不读取学习内容。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 简测 | `src/services/quickCheck/index.ts:120-330` | `generateQuickCheck`、`evaluateQuickCheck`、`modelRequest`（`systemPromptOverride`） | 提示词/校验/有限修复迁入服务端 workflow，客户端不再传 systemPromptOverride |
| DSR | `src/services/reviewScheduler.ts:6-45,148-230` | `calculateRetrievability`、`updateStability`、`buildReviewSchedule` | 纯函数迁入 `packages/core`，服务端按用户时区排期并更新 `dsrState` |
| 复习 UI | `src/components/ReviewChat.tsx:422,671` | `review-tutor` 流式与 `review-scoring` 调用 | 接入 Web 宿主 AI 客户端，类型化输入、取消与结果确认写入 |
| 评分 | `src/services/reviewAssessment.ts`、`reviewSegmentScoring.ts`、`reviewComparison/*` | 评分/证据/输出校验 | 服务端保存校验逻辑与读取结果；输出仍视为不可信数据 |
| 认知 | `src/services/cognition/store.ts:40-118`、`revisionCore.ts`、`changeProposals.ts` | 认知加载/保存/变更提案与 revision | 服务端 preview/confirm 语义参考，改为显式 revision 与事务 |
| 事件 | `src/services/memory/episodeStore.ts:55-103`、`src/services/learningAbility/timelineStore.ts:77-208` | 学习事件追加、掌握度时间线 | 迁为 append-only API + 读模型/artifact |
| 读模型 | `src/services/masteryReadModel.ts`、`src/services/profile/*` | 掌握度/画像读模型 | 服务端读模型复用纯计算逻辑 |
| 桌面 IPC | `src/electron/main.ts:1320`（`analysis:export`）、`2167-2204`（认知）、`3019/3039`（cognition-manager 窗口） | 报告导出/认知读写/独立窗口 | Web 改为 Blob 下载、HTTP 认知 API、应用内视图 |
| 桌面状态 | `src/services/userStateService.ts:217-285` | 掌握度/学习事件/风格/词云序列化 | 字段兼容导入（Phase 9）与 user-state kind/artifact 映射依据 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 新增 `008_learning.sql` 迁移与事件/认知仓储 | `apps/web-api/migrations/008_learning.sql`、`src/learning/repository.ts`、`src/cognition/repository.ts` | 表/索引/主键/租户过滤与只追加约束符合设计 |
| 2 | 迁出 DSR/掌握度/简测/复习纯逻辑到共享核心并补单测 | `packages/core/src/learning/*`、`packages/core/src/workflows/*` | 桌面行为不变；时区参数化；工作流输入严格 schema |
| 3 | 实现事件追加 API 与幂等语义 | `src/learning/eventsService.ts`、`src/routes/learning.ts` | 重复 id 返回 duplicated、不重复写入；批量事务一致 |
| 4 | 实现复习记录 + DSR 更新事务 | `src/learning/reviewService.ts` | 同 id 不重复排期；更新 `note_user_states` 与版本；409 场景正确 |
| 5 | 实现认知 preview/confirm 与 revision 冲突 | `src/cognition/service.ts`、`src/routes/cognition.ts` | preview 不写库；confirm 幂等/冲突/事务正确；跨工作区 404 |
| 6 | 实现画像/掌握度读模型、风格/词云 kind 与时区 | `src/learning/readModels.ts`、`src/userState/kinds.ts` | 读模型输出、asOfDate/timezone、缺失数据默认值正确 |
| 7 | 扩展 workflow 白名单与服务端简测/复习执行器 | `apps/web-api/src/workflows/*`、`src/routes/aiWorkflows.ts` | 4 个新 workflow 类型化输入、校验/修复、SSE/配额/取消测试通过 |
| 8 | 前端学习/认知宿主适配与简测/复习/认知组件接入 | `src/host/web/{learning,cognition}.ts`、`ReviewChat.tsx`、简测/认知/画像组件 | Web 可完成生成→作答/复习→确认写入→读模型刷新；未确认不落库 |
| 9 | `cognition` 应用内视图与报告 Blob 导出 | `src/App.tsx`、`CognitionManager.tsx`、`analysis:export` 调用点 | Web 构建不含 cognition.html 入口；导出不再调用系统保存对话框 |
| 10 | 多标签幂等/越权/时区/浏览器 E2E 与桌面回归 | `apps/web-api/tests/`、`apps/web-e2e/`、桌面检查脚本 | 双标签重复提交不重复累计；越权被拒；闭环 E2E 通过 |

## 6. 验收标准与风险

### 验收标准

- [ ] `learning_episodes/review_records/learning_events/cognition_items/cognition_relations` 迁移、主键与索引符合设计，所有查询按工作区过滤。
- [ ] 追加事件 API 幂等正确；复习记录与 DSR 更新同事务，多标签/重放不重复累计；时区化“今天/到期”结果正确。
- [ ] 认知 preview 不落库、confirm 校验 revision/幂等且事务一致；冲突返回 409；用户取消预览不产生任何写入。
- [ ] 页面可完成简测生成/作答、复习对话与评分、确认写入认知、查看画像/掌握度读模型及报告 Blob 导出的完整流程。
- [ ] 4 个新 workflow 仅通过服务端类型化输入调用，客户端不能传 systemPrompt/Key/provider/model；配额与取消行为符合 Phase 4。
- [ ] 权限控制符合预期：跨用户事件/认知/读模型/复习记录被拒且不枚举；管理员无法读取他人学习数据。
- [ ] 未提前实现 Phase 9 导入与 Phase 10 运维；未迁移 AI/高级能力入口隐藏；Phase 1–7 与桌面构建未回归。
- [ ] 自动化集成测试、幂等/并发/时区/越权测试与浏览器 E2E 通过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 桌面简测/复习使用大量 `systemPromptOverride` 与客户端修复循环 | Web 网关不允许客户端自定义提示词，迁移难度高 | 将提示词、输入 schema、输出校验与有限修复循环整体迁到服务端专属 workflow；逐项建立对照测试 |
| 用户时区存储缺失导致“今天/到期”判定偏移 | 复习排期/日期显示错误 | 在 Web 设置中新增 IANA `timezone`（默认浏览器时区，缺失写回 UTC 默认）；服务端统一读取，导入保留原日期字面值 |
| 多标签/重试导致 DSR 或学习事件重复累计 | 复习进度膨胀 | 客户端稳定事件 id 作为主键 + 服务端事务幂等；禁止更新型追加；集成测试覆盖并发提交 |
| 桌面学习状态导入后字段与 Web 读模型不一致 | 导入后已有进度无法读取 | Phase 9 导入前按 `data-mapping.md` 逐项核对；本阶段读模型兼容桌面 payload 字段与 `legacy`；发现映射缺口先补文档 |
| 认知确认与并发编辑冲突 | 覆盖他人/其他标签的认知修改 | confirm 校验 `expectedRevisions` 与候选摘要，不匹配 409 并返回当前 revision，要求重新预览 |
| 未迁移 `flow-analysis` 等 AI 分析在渐进/复盘界面露出 | 404 或假可用按钮 | 能力白名单隐藏相关入口，宿主分派对未迁移 workflow 抛明确错误 |
