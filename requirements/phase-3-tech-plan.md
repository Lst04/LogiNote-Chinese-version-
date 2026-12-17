# 《笔记整库读写、版本冲突与笔记 JSON 导入导出》Phase 3 技术方案

## 1. 阶段目标

交付 Web 端核心笔记能力：浏览器整库读取合并个人状态的笔记，通过兼容 `VaultNotesDelta` 的增量端点保存；服务端单事务校验 `baseVersions`，不匹配返回 409 且不静默覆盖，前端暂停冲突笔记自动保存并提供重新加载/另存副本；个人状态与阅读位置写入 `note_user_states`；复用桌面格式完成笔记 JSON 导出与导入预览/事务恢复。完成后用户可完成创建、编辑、删除与恢复笔记的完整工作流，是首个可部署版本的核心数据能力，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- `notes`、`note_user_states` 表与迁移；笔记整库读取（合并个人状态、保留旧 id 与字段名、每篇带 `version`）、知识生命周期读取与随 delta 更新。
- `POST /api/v1/notes/delta`：`Idempotency-Key` 必填、`baseVersions`、`upserts/removed/derivedLinks/knowledgeMerges`、单事务整体校验、软删除、版本递增、409 `version_conflict` 详情。
- `POST /api/v1/notes/personal-state` 与 `POST /api/v1/notes/reading-positions`（写入 `note_user_states`，支持版本条件）。
- 前端宿主适配：`storage.ts` 在 Web 目标接入 HTTP vault，桌面继续 IPC；提交保存基线携带服务端版本并回写新版本；禁用 Web IndexedDB/localStorage 数据回退。
- 冲突 UX：409 暂停该笔记自动保存并弹窗；支持重新加载最新版本（可复制/另存本地草稿）或另存为副本；同浏览器标签页 `BroadcastChannel` 通知刷新，跨设备窗口聚焦/可见时重新拉取；不自动合并、不引入变更 SSE。
- 笔记 JSON 导出/导入：兼容 `NoteBackupPanel` 格式，预览与事务恢复端点，`missing`/`replace` 模式、幂等键、拆分可分享/个人字段、未知字段入 `legacy`、保留旧 id 与父子/链接引用、重复 id（含大小写冲突）拒绝、50MB 上限。
- 笔记相关权限、跨用户越权与并发测试。

### 本阶段不实现

- 完整桌面目录导入器、`import_runs` 与资料/生成物导入（Phase 9）。
- AI workflow、模型配置（Phase 4）；资料/RAG（Phase 5–6）；教材、学习闭环、知识图谱生成（Phase 6–8）。
- 笔记分页/正文按需加载、变更推送 SSE、字段级自动合并（PRD 明确后置/不做）。
- 桌面端笔记存储、IPC 与 `NoteBackupPanel` 行为改动。

### 前置依赖

- Phase 1 的 `packages/core`（`parseNoteJsonBackup`、`noteBackupPreview`、`prepareNoteBackupRestore`、字段白名单纯函数）与 `apps/web-api` 基础框架。
- Phase 2 的会话、工作区与 `user-state` 版本聚合（`knowledge_lifecycle`）。
- 现有前端保存队列与基线：`src/services/storage.ts`、`noteSaveBaseline.ts`、`ui/*`。
- 需确认：用户时区默认值；本阶段笔记日期字段按原字符串保留，时区判定在 Phase 8 排期使用。

## 3. 架构方案

### 后端

- `apps/web-api/src/notes/` 拆分 `repository.ts`（参数化 SQL、事务、按 `workspace_id` 过滤）、`service.ts`（delta 拆分/校验/软删除/版本）、`importService.ts`（预览/恢复）、`routes.ts`。
- `delta` 处理流程：校验 JSON 与共享 `validateVaultNotesDelta`（迁入 `packages/core`）；事务内对涉及 id 排序后 `SELECT ... FOR UPDATE`；逐一校验 `baseVersions`（`null` 期望无行，整数期望当前 `version`，软删除行的 tombstone 仍视为存在，避免静默复活）；任一不符回滚并返回 `409 version_conflict`，`details.conflicts=[{id,expectedVersion,currentVersion}]`；通过则按 `splitSharableFields`/`splitUserStateFields` 拆分，写入/软删除 `notes`、更新当前用户 `note_user_states`、处理 `derivedLinks`（校验 `expectedUpdatedAt/expectedTitle`）与 `knowledgeMerges`（同步更新 `user_settings` 的 `knowledge_lifecycle`），递增版本并返回版本映射。
- 统一版本语义：对外 `NoteDto.version` 取 `notes.version`；任何影响笔记或其个人状态的写路径在同一事务内递增 `notes.version` 并同步 `note_user_states.version`，避免两套对外版本歧义（个人状态表保留 version 列用于独立校验与审计）。
- `personal-state`：批量补丁 `{patches:[{noteId,fields,expectedVersion?}]}`，只允许 `USER_STATE_FIELDS` 与 `argumentFlowStructures` 字段；拒绝可分享字段写入；缺失 `expectedVersion` 时在同一事务内读取当前版本后更新；冲突 409。`reading-positions`：校验 `TextbookReadingUpdate[]` 结构，仅更新 `textbookReadingState` 对应字段。
- 导入恢复：`preview` 接收备份 JSON（流式读取 ≤50MB、校验 `Content-Length`），用 `packages/core` 解析校验后与当前工作区 id 比较返回 `{total,added,existing}`；`restore` 重新校验并用规范修订对比 `expected` 基线（忽略 links/backlinks，同桌面 `prepareNoteBackupRestore`），不一致返回 409；事务内写入/更新，保留旧 id、时间与未知字段（`legacy`），执行父链环路检查；`replace` 仅覆盖同 id 笔记并递增版本；返回 `{added,replaced,skipped}`。
- 导出：复用现有前端 `NoteBackupPanel` 从已加载笔记生成 JSON 下载，不新增服务端导出端点。

### 前端

- `src/host/` 增加 `vault` 适配接口；Electron 实现调用 `vault:*` IPC；Web 实现调用笔记 HTTP API。重构 `src/services/storage.ts` 按宿主调用，Web 目标完全移除 IndexedDB 分支。
- 版本跟踪：`storage.ts`/`noteSaveBaseline` 维护 `noteVersions` 映射（来自 GET/delta 响应）；生成 delta 时为每个涉及的 upsert/removed/derivedLinks/knowledgeMerges id 写入 `baseVersions`（新建为 `null`）；每次保存用新 `Idempotency-Key`，网络重试复用同一 key 与请求体；响应后更新版本映射。
- 个人状态与阅读位置在 Web 目标走专用端点；`savePersonalStateOnly`/`saveReadingPositionOnly` 保持现有调用入口，底层切宿主适配器。
- 冲突处理：Web vault 客户端识别 `version_conflict` 并抛出带 `conflicts` 的类型化错误；保存层暂停冲突笔记自动保存，App 弹出冲突对话框（展示其他端变化时间/冲突笔记标题），提供“重新加载最新版本”“另存为副本”操作；本地草稿保留在内存供复制，重新加载前不丢失；另存副本生成新 id 走正常创建保存。
- 同步通知：成功 delta/恢复后通过 `BroadcastChannel('loginote-vault')` 广播 `{type:'changed', tabId, noteIds}`，其他标签页在无未保存修改时静默重新拉取，有未保存修改时标记冲突并在保存时走 409 流程；`window` focus/`visibilitychange` 触发跨设备重新拉取并比较版本。
- 导入/导出：`NoteBackupPanel.tsx` 在 Web 目标将“从 JSON 恢复”改为先调用 `POST /notes/import/preview` 再调用 `POST /notes/import/restore`，复用现有预览/模式选择 UI 与导出逻辑；Electron 分支保持 `prepareNoteBackupRestore` 本地实现。
- 能力白名单开放笔记编辑/保存/备份恢复，其他入口继续隐藏。

### 数据库

新增迁移 `003_notes.sql`：

- `notes(workspace_id uuid not null, id text not null, title text not null, content text not null, note_type text not null check in ('project','knowledge'), parent_id text, created_at text not null, updated_at text not null, version integer not null default 1, deleted_at timestamptz, schema_version integer not null default 1, data jsonb not null default '{}', legacy jsonb not null default '{}', updated_by uuid, primary key (workspace_id, id))`；索引 `(workspace_id, deleted_at)`、`(workspace_id, parent_id)`。
- `note_user_states(workspace_id uuid not null, note_id text not null, user_id uuid not null, data jsonb not null default '{}', version integer not null default 1, updated_at timestamptz not null default now(), primary key (workspace_id, note_id, user_id), foreign key (workspace_id, note_id) references notes(workspace_id, id))`。
- `created_at`/`updated_at` 使用 text 保存原始 ISO 字符串，避免时区格式往返改变 `derivedLinks` 的 `expectedUpdatedAt` 基线；`data` 只存非提升列的可分享字段，未知旧字段进 `legacy`，写入时合并保留。
- 迁移只做向后兼容的扩展；桌面端不感知 Web 表结构。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| GET | `/api/v1/notes` | 整库读取 | 无；无 `workspaceId` 参数 | `{notes:[NoteDto...], knowledgeLifecycle}`；合并个人状态、保留字段名/id、每篇带 `version` | 已认证（本人工作区） | 401 |
| GET | `/api/v1/notes/knowledge-lifecycle` | 读取生命周期 | 无 | `{kind:'knowledge_lifecycle',value,version}` | 已认证 | 401 |
| POST | `/api/v1/notes/delta` | 增量写 | `Idempotency-Key` 必填；`{baseVersions,upserts,removed,derivedLinks?,knowledgeMerges?}`；需 CSRF/Origin；默认 256KB 上限（沿用桌面条数/字段校验） | `{applied:{upserts:[{id,version}],removed:[{id,version}],derivedLinks:[{id,version}]}}` | 已认证（本人工作区） | 400 `idempotency_required`/`invalid_request`、409 `version_conflict`/`idempotency_conflict`、422 |
| POST | `/api/v1/notes/personal-state` | 个人状态补丁 | `{patches:[{noteId,fields,expectedVersion?}]}`；需 CSRF | `{versions:[{noteId,version}]}` | 已认证 | 404/409/422 |
| POST | `/api/v1/notes/reading-positions` | 阅读位置批量更新 | `{updates:TextbookReadingUpdate[]}`；需 CSRF | `{versions:[{noteId,version}]}` | 已认证 | 404/422 |
| POST | `/api/v1/notes/import/preview` | 导入预览 | body 为 `NoteItem[]` JSON，≤50MB | `{total,added,existing}` | 已认证 | 400/413/422（字段 issue） |
| POST | `/api/v1/notes/import/restore` | 导入恢复 | `Idempotency-Key`；`{notes,mode:'missing'|'replace',expected?}`；≤50MB；需 CSRF | `{added,replaced,skipped}` | 已认证 | 409 基线变化/幂等冲突、413、422 |

### 权限

- 所有端点要求有效会话；`user_id/workspace_id` 仅来自会话；每条 SQL 的查询、唯一约束、更新与软删除条件均包含 `workspace_id`；按 id 读取/操作同样校验工作区归属；跨用户请求返回 404 `not_found` 或 403，不区分“不存在”与“无权”。
- 写接口强制 Origin + CSRF；delta 与 restore 必须带 `Idempotency-Key`，按 `(user_id, operation, key)` 存结果并重放/冲突；错误详情不包含其他账号资源存在性、SQL、路径。
- 导入只能写入当前用户私有工作区，不接受目标 workspace 参数；管理员无读取他人笔记接口。
- 前端冲突与 401 处理：未登录跳转登录；409 不静默重试覆盖；Web 端无法连接服务器时显示明确错误且不写入浏览器本地。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 领域纯函数 | `src/services/userStateService.ts:28-154` | `SHARABLE_NOTE_FIELDS`、`USER_STATE_FIELDS`、`splitSharableFields`、`splitUserStateFields`、`mergeNote` | 已迁入 `packages/core`，服务端拆分/合并与前端共用 |
| 领域纯函数 | `src/services/noteJsonBackup.ts:4-110` | `parseNoteJsonBackup`、`noteBackupPreview`、`prepareNoteBackupRestore` | 服务端预览/恢复与 Web 组件复用；桌面本地恢复保持 |
| 增量协议 | `src/services/vaultNoteDelta.ts:5`、`src/electron/vaultNoteDelta.ts:32` | `VaultNotesDelta` 字段与 `validateVaultNotesDelta` 校验规则 | 校验规则迁入 `packages/core` 并补充 `baseVersions`；服务端沿用上限 |
| 生命周期 | `src/services/knowledgeLifecycle.ts:7-59` | `validateKnowledgeLifecycle`、`nextKnowledgeLifecycle` | Delta 事务内更新 `user_settings.knowledge_lifecycle` |
| 前端保存 | `src/services/storage.ts:33-56,239-300,376-438` | 保存队列、基线、IndexedDB 回退、`loadNotesFromStorage` | 抽象宿主 vault；Web 接 HTTP 并维护版本映射，移除 Web IndexedDB 分支 |
| 冲突/反馈 UI | `src/components/NoteSaveRecovery.tsx`、`src/services/ui/saveFeedback.ts`、`src/services/ui/noteAutosave.ts` | 保存状态与恢复提示 | 扩展为 409 冲突对话框与暂停自动保存逻辑 |
| 个人状态/阅读位置 | `src/services/ui/personalNoteSave.ts`、`src/services/ui/readingPositionSave.ts`、`src/services/ui/personalNoteState.ts` | 仅个人字段/阅读位置保存入口 | 底层切宿主适配器，Web 调专用端点 |
| 桌面参考 | `src/electron/main.ts:1809-1917` | `vault:load/save-delta/save-personal-state/save-reading-positions` | 作为 Electron 宿主实现与 Web 语义对齐参考 |
| 前端导入导出 | `src/components/NoteBackupPanel.tsx:14-75` | 导出 Blob、预览、模式选择、恢复调用 | Web 恢复改为调用服务端预览/恢复；导出逻辑复用 |
| 契约 | `docs/web-platform/api-contracts.md` §4、`009/0007/0008` ADR | 笔记 DTO、delta、导入、409 语义 | 直接实现接口与错误码 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 迁移 `003_notes.sql` 与笔记仓储/事务封装 | `apps/web-api/migrations/003_notes.sql`、`src/notes/repository.ts` | 约束/索引/外键符合设计；所有查询按 `workspace_id` 过滤 |
| 2 | 迁入并补齐 `VaultNotesDelta`/备份校验到 `packages/core` | `packages/core/src/`、`src/services/vaultNoteDelta.ts` | 桌面与 Web 共用校验；原桌面测试通过 |
| 3 | 实现 GET notes/knowledge-lifecycle 与合并 DTO | `src/notes/service.ts`、`src/routes/notes.ts` | 整库合并个人状态与版本字段；跨工作区隔离 |
| 4 | 实现 delta 事务与 409 冲突 | `src/notes/deltaService.ts` | 多 id 原子校验；任一不匹配整体回滚并返回 conflicts；幂等重放正确 |
| 5 | 实现 personal-state 与 reading-positions | `src/notes/personalState.ts` | 仅允许个人字段；版本条件；409/404 场景测试 |
| 6 | 实现笔记 JSON 导入预览/恢复 | `src/notes/importService.ts`、`src/routes/noteImport.ts` | 50MB 限制、重复 id/环检测/legacy/missing/replace/幂等全部通过 |
| 7 | 重构前端 `storage.ts` 为宿主 vault 并维护版本基线 | `src/host/*`、`src/services/storage.ts`、`noteSaveBaseline.ts` | Web 保存走 delta 且携带 baseVersions/Idempotency-Key；桌面 IPC 不变 |
| 8 | 实现 409 冲突对话框、BroadcastChannel 与聚焦刷新 | `src/App.tsx`、`src/services/ui/*`、`src/components/*` | 409 暂停保存并可重新加载/另存副本；双标签刷新；跨设备聚焦更新且不丢草稿 |
| 9 | `NoteBackupPanel` Web 导入/导出接入与能力白名单 | `src/components/NoteBackupPanel.tsx`、`src/host/capabilities.ts` | Web 可导出并预览/恢复 JSON；未迁移入口仍隐藏 |
| 10 | 并发、越权、浏览器 E2E 与桌面回归 | `apps/web-api/tests/`、`apps/web-e2e/`、桌面检查脚本 | 双标签冲突不丢写、跨用户拒绝、导入恢复 E2E、桌面构建与相关脚本通过 |

## 6. 验收标准与风险

### 验收标准

- [ ] `notes`/`note_user_states` 迁移、约束、软删除与版本语义符合设计；旧 id、可分享/个人字段、未知字段 `legacy` 保留正确。
- [ ] GET 整库返回合并个人状态且每篇带 `version`；delta 的 `baseVersions`、幂等、409 conflicts、derivedLinks、knowledgeMerges 正反场景符合契约。
- [ ] 页面可完成登录后创建/编辑项目与知识笔记、自动保存、删除、个人状态与阅读位置保存；刷新后数据仍在。
- [ ] 双标签同时编辑同一笔记触发 409，弹窗可重新加载或另存副本，冲突笔记不自动覆盖且草稿不丢失；另一标签页可收到刷新提示。
- [ ] 笔记 JSON 导出/导入预览/`missing`/`replace` 恢复在 Web 端及桌面端均通过；重复 id、大小写冲突、超 50MB、基线变化被拒绝。
- [ ] 权限控制符合预期：匿名 401、跨用户读写 404/403、不接受客户端 workspace 参数、无越权枚举。
- [ ] 未提前实现 Phase 4+ 模型/资料/学习功能；桌面 IPC、本地文件存储与 `NoteBackupPanel` 旧行为未破坏。
- [ ] 自动化集成测试、并发测试、越权测试与至少一条浏览器 E2E 通过；Web 构建无本地回退写入。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 整库读取在超大笔记库下的内存与响应时间 | 加载慢/内存压力 | v1 遵循 PRD 不做分页；返回体设置压缩与合理上限；记录耗时日志，出现性能证据再立项分页 |
| 软删除 tombstone 与重新创建同 id 的冲突 | 客户端恢复/重建行为困惑 | 服务端默认将 tombstone 视为存在并在 `baseVersions:null` 时返回 409，导入 `replace` 走显式恢复路径 |
| 两套 version（notes 与 note_user_states）语义漂移 | 客户端冲突判断错误 | 本阶段统一对外版本并在同事务同步递增；集成测试覆盖个人状态与 delta 交错写入 |
| 50MB 导入 JSON 解析占用内存 | 进程内存峰值 | 流式读取与 Content-Length 校验，单工作区并发导入限流；必要时限制并发为 1 |
| `createdAt/updatedAt` 字符串格式差异 | derivedLinks 基线误冲突 | 以 text 原样存取，不做时区格式化；沿用桌面校验仅要求可解析日期 |
| 桌面端 `storage.ts` 重构引入回归 | 桌面保存/回退失效 | 保留 Electron 分支与现有 check 脚本，双宿主路径均测试 |
