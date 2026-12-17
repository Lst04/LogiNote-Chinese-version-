# 《教材与渐进学习任务化、生成物与只读预览》Phase 7 技术方案

## 1. 阶段目标

将教材与渐进课程生成从渲染进程/桌面主进程迁移为服务端持久后台作业：提交生成任务后关闭浏览器仍继续执行；任务进度与结果可重新查询；停止后不再调用模型；服务重启不重复生成已完成章节；教材/课程/章节以 `generated_artifacts` 版本化保存；浏览器提供只读预览与导出；Mermaid 改由前端渲染。完成后 Web 用户可以基于资料库生成并阅读教材/渐进课程，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- 服务端教材生成 Job：`POST /api/v1/textbook/jobs` 创建（`Idempotency-Key`），Worker 侧多步流水线（蓝图 → 章节生成 → 质量复核/必要修复）调用服务端工作流适配器（新增开放已迁移的 `textbook-blueprint`、`textbook-chapter`、`textbook-quality` 等所需服务端 workflow 及类型化输入/提示词，禁止客户端 `systemPromptOverride`）；基于 Phase 5/6 的资料结构化正文/物料读取作为来源；每章完成即持久化 artifact 与检查点。
- 渐进课程生成 Job：创建/继续/停止课程生成，页面/章节写入 `generated_artifacts`；进度与阅读位置持久化（阅读位置复用 Phase 3 `reading-positions`，渐进进度按需扩展 `note_user_states` 受控字段或 artifact 行，见风险）。
- Job 控制：`GET /api/v1/textbook/jobs?projectNoteId=` 列表、`GET /api/v1/jobs/:id`/`events` 进度、`POST /api/v1/jobs/:id/cancel` 停止；停止/取消后 Worker 检查点终止后续模型调用；重启后按已完成章节检查点跳过已生成部分；中断状态明确展示。
- 生成物读取与只读预览/导出：`GET /api/v1/generated-artifacts?noteId=&kind=`、`GET /api/v1/generated-artifacts/:id`（仅本人工作区）；导出 Markdown/JSON 由前端 Blob 下载完成（替代 Electron 保存对话框）。
- 更新笔记的 `textbook` 清单/课程引用：Job 完成后由服务端在事务内将 artifact 引用/进度写回笔记 `data`（校验现有 version，避免覆盖用户并发编辑；约定见架构）；客户端重新读取笔记即可看到最新清单。
- Mermaid 前端渲染：Web 目标把 `mermaid-renderer.html` + Electron IPC 路径改为浏览器端 Mermaid 运行/隔离渲染（复用 `mermaidFrameRuntime`/`mermaidPresentation` 纯逻辑），不再依赖服务端渲染接口或桌面进程。
- 前端教材/渐进页面宿主适配（`textbookJobClient`、`progressiveLearning/client.ts` 的 Web 实现）：任务提交、进度轮询/SSE、停止、只读预览、导出；隐藏联网证据读取/网页补缺/交互图/H5P/S2 沙箱入口。

### 本阶段不实现

- 教材联网证据读取、外部 URL 抓取、网页补缺（SSRF 风险，PRD 明确不做，入口隐藏）。
- 桌面教材/渐进学习 JSON/包数据的迁移导入（统一由 Phase 9 完整目录导入器实现；本阶段提供 artifact schema 与读取 API）。
- 交互图沙箱、H5P/S2 场景渲染（Phase 6/后续立项，默认不启用）。
- 学习闭环的简测/复习（Phase 8）；`flow-analysis` 等渐进复盘 AI 分析 workflow（未迁移者隐藏，后续评估）。

### 前置依赖

- Phase 4 的 workflow 适配/配额/SSE/JobService；Phase 5 的资料解析与 artifact 表；Phase 6 的结构化读取/检索/物料能力；Phase 3 的笔记写入与个人状态。
- 现有实现参考：`src/services/textbook/generation.ts`、`generationTypes.ts`、`jobClient.ts`、`src/electron/textbookStore.ts`、`src/electron/progressiveLearningStore.ts`、`src/services/progressiveLearning/{client,generation,stream}.ts`、`src/workflows/workflowRegistry.ts` 的 `textbook-*` 模板。
- 需确认：渐进学习进度在 Web 的服务端持久化字段（建议 `note_user_states.data.progressiveProgress` 作为受控私人字段，不改桌面可见字段语义）；交互图生成在 Web 首期是否禁用（默认禁用并隐藏沙箱）。

## 3. 架构方案

### 后端

- `apps/web-api/src/textbook/`：`jobService.ts`（创建/列出/停止教材与渐进 Job，业务幂等键防重复提交，校验 project note 属于当前工作区）、`pipeline.ts`（把桌面 `textbook/generation.ts` 的多步编排迁为服务端：选择物料 → 蓝图 → 逐章生成 → 质量复核 → 写入 `textbook`、`textbook_chapter` artifacts；每个模型调用写 `llm_usage` 并按 Job requestId 关联；每章完成写检查点/artifact，重试/恢复跳过已完成章节）、`progressivePipeline.ts`（渐进课程页面生成、路由、发布，复用同一作业与 artifact 机制）。
- 工作流扩展：在 `packages/core/src/workflows/` 与 `apps/web-api/src/workflows/` 增加 `textbook-blueprint`、`textbook-chapter`、`textbook-quality`（及渐进课程所需的服务端 prompt/输入 schema），提示词从现有 `src/workflows/textbookPrompt*.ts`、`src/services/textbook/*` 抽取为纯模块；类型化输入不接受任意 systemPrompt；教材联网读取相关字段/流程移除。
- 取消与恢复：Worker 在每个模型调用前与章节边界检查 Job 取消标记；取消后不再调用模型，保留已完成 artifact 并记录已中断状态；pg-boss 租约/心跳保证重启后恢复未完成 Job，已成功检查点不重复生成；对进行中任务重复提交同幂等键返回已有 Job。
- 笔记回写：生成完成后服务端在事务内更新笔记 `data.textbook`（或渐进课程引用/状态），与当前 `notes.version` 条件更新；若笔记在此期间被用户修改导致版本变化，记录 artifact 并在前端读取时提示“生成物已就绪，可合并引用”，不静默覆盖用户文本（默认策略，必要时再提供显式合并）。
- 生成物服务：复用 Phase 5 `generated_artifacts`；本阶段新增 kind `textbook`、`textbook_chapter`、`progressive_course`、`progressive_page`（`schema_version` 同步桌面 schema）；大于 256KB 的 payload 存 BlobStore 并在 artifact 记录 `blob_sha256`（阈值需确认默认 256KB）；读取接口按工作区校验并支持 list/get。
- Mermaid：不新增服务端渲染端点；前端 Web 宿主用浏览器端 Mermaid 库在独立渲染容器/Worker 中生成 SVG，复用 `mermaidPresentation` 清洗与测量逻辑，禁止 Electron IPC 依赖。

### 前端

- `src/host/web/textbook.ts`、`src/host/web/progressive.ts`：实现任务提交、列表、进度订阅（Job SSE 或轮询）、停止、artifact 读取；`src/services/textbook/jobClient.ts` 与 `src/services/progressiveLearning/client.ts` 在 Web 目标走宿主实现，Electron 保持既有桥接。
- 教材/渐进页面组件复用现有 UI：显示生成中/已停止/已中断/失败状态、已完成章节与只读预览；页面刷新或重新打开后从服务端恢复进度与结果；导出按钮生成 Blob 下载。
- Web 端隐藏或禁用：联网读取证据/网页补缺、交互图沙箱、H5P/S2 场景入口；渐进复盘 AI 分析功能若依赖未迁移 workflow 则隐藏；保留基础阅读、进度保存与停止/继续。
- Mermaid 渲染：`mermaidFrameRenderer`/`mermaidFrameRuntime` 增加 Web 宿主分支，直接加载浏览器 Mermaid 渲染；桌面继续使用 `mermaidProcess.ts`。Web 构建不包含 `mermaid-renderer.html` 入口。

### 数据库

- 复用 `generated_artifacts`、pg-boss Job、`notes`、`note_user_states`；新增迁移 `007_textbook.sql`（如需要）：为 `generated_artifacts` 增加 `note_id`/`document_id` 查询索引与可选 `progress jsonb`/`metadata jsonb` 字段（若 Phase 5 已含则仅为补充索引）；新增 `note_user_states` 读取允许 `progressiveProgress` 字段（作为私人状态扩展，桌面忽略未知私人字段或保持空值，不改变可分享字段）。
- 教材章节/页面 artifact 以 `(workspace_id, note_id, kind, source_version)` 唯一或按章节 id 唯一；失败/中断状态保留已完成产物；导入器（Phase 9）按同一 schema 写入。
- 不新增对外表暴露桌面文件路径；旧 `textbook-jobs/` 文件仅由 Phase 9 导入。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| POST | `/api/v1/textbook/jobs` | 创建教材生成任务 | `Idempotency-Key`；`{projectNoteId, config/blueprint 输入, sourceDocumentIds?, mode?}`；需 CSRF/Origin；严格 schema | 202 `{job, artifactRef?}` 或已有任务 | 已认证（备注属于本人工作区） | 404、409 幂等/已有进行中任务、422、429 |
| GET | `/api/v1/textbook/jobs` | 列出教材任务 | `?projectNoteId=` 必填 | `{jobs:[JobSummary]}` | 已认证 | 404/400 |
| POST | `/api/v1/textbook/jobs/:id/stop` | 停止生成（业务别名） | 需 CSRF；幂等 | `{status:'cancel_requested'}` | 已认证（所有者） | 404、409 |
| POST | `/api/v1/progressive/courses` | 创建/继续渐进课程任务 | `Idempotency-Key`；`{projectNoteId, sourceDocumentIds?, resume?}` | 202 `{job,courseRef?}` | 已认证（所有者） | 404、409、422 |
| GET | `/api/v1/progressive/courses/:projectNoteId` | 读取课程与进度 | 无 | `{course, pages/artifacts, progress, job?}` | 已认证（所有者） | 404 |
| GET | `/api/v1/generated-artifacts` / `/:id` | 读取生成物列表/详情 | 查询 kind/noteId；详情返回版本化内容或 blob 引用 | `{artifact}`/`{artifacts}`（不含路径/内部错误） | 已认证（工作区校验） | 404 |
| GET | `/api/v1/jobs/:id`、`/events`、`POST /cancel` | 复用 Job 接口 | 同 Phase 4/5 | 同 Phase 4/5 | 已认证（所有者） | 404/409 |

（导出不设专用服务端端点，前端从 artifact 读取后生成 Blob 下载；Mermaid 不设 HTTP 接口。）

### 权限

- 教材/渐进任务创建、停止、列表、artifact 读取全部要求会话并从会话解析 `workspace_id`；project note、源资料、Job 均做工作区归属校验；跨用户返回 404 `not_found` 不枚举。
- 工作流调用经 Phase 4 网关/配额；服务端仅使用已迁移的白名单 workflow，拒绝提示词/供应商/模型/Key 字段；Job 进度与 artifact 同样校验所有权。
- 前端对未迁移能力（联网证据、交互图/H5P/S2、未迁移 AI 分析）不渲染入口；Mermaid 渲染在客户端完成，不向服务端发送渲染请求。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 工作流 | `src/workflows/workflowRegistry.ts:31-34` | `textbook-blueprint/chapter/quality` 模板与默认参数 | 新增为服务端迁移白名单 workflow，提示词迁入共享核心 |
| 教材编排 | `src/services/textbook/generation.ts:67-378`、`generationTypes.ts` | 蓝图→章节→质量复核与进度类型 | 迁为服务端 Job 流水线与检查点 |
| 教材客户端 | `src/services/textbook/jobClient.ts:1-60`、`src/components/textbook/*` | `textbookJobCommand`、`listTextbookJobs`、`requestTextbookStop`、预览组件 | Web 宿主适配 HTTP + 进度；桌面桥接不变 |
| 桌面存储 | `src/electron/textbookStore.ts`（406 行）、`textbookReadingSave.ts` | 桌面教材任务/停止/阅读位置语义 | 作为 Job 状态/artifact/阅读位置设计参考；文件不直接迁移 |
| 渐进学习 | `src/electron/progressiveLearningStore.ts`（581 行）、`src/services/progressiveLearning/{client,generation,stream}.ts` | 渐进课程命令、页面生成、进度保存 | 服务端 Job + artifact + 进度存储；前端客户端抽象宿主 |
| 渐进生成 | `src/services/progressiveLearning/generation.ts:111` | 使用 `textbook-chapter` workflow 与系统提示词 | 改为服务端类型化输入与模板，不接受客户端提示词 |
| Mermaid | `src/electron/mermaidProcess.ts`、`src/services/ui/mermaidFrameRenderer.ts:115-130`、`mermaidFrameRuntime.ts`、`mermaid-renderer.html`、`vite.config.ts` | Electron IPC 渲染与独立 HTML 入口 | Web 宿主改为前端 Mermaid 渲染，移除 IPC 依赖 |
| 数据映射 | `docs/web-platform/data-mapping.md` §5 | 教材/渐进目录→artifacts/jobs 的映射 | 本阶段 artifact schema 与 Phase 9 导入约定保持一致 |
| 契约 | `docs/web-platform/api-contracts.md` §5.3/§6、`threat-model.md` T9/T10 | Job 接口形状；SSRF/插件不启用约束 | 复用 Job 接口与隐藏未迁移能力原则 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 新增教材/渐进数据库迁移与 artifact 查询仓储 | `apps/web-api/migrations/007_textbook.sql`、`src/artifacts/*` | 索引/唯一约束/租户过滤符合设计；历史表不被破坏 |
| 2 | 迁出教材/渐进所需提示词与类型化输入 schema 到共享核心 | `packages/core/src/workflows/textbook*`、`apps/web-api/src/workflows/*` | 严格 schema 拒绝 systemPrompt/provider 等字段；提示词与桌面语义一致 |
| 3 | 实现教材 Job 流水线、检查点与 artifact 写入 | `src/textbook/pipeline.ts`、`src/textbook/jobService.ts` | 蓝图→章节→复核；每章完成落 artifact；失败/重试不重复章节 |
| 4 | 实现渐进课程 Job 与进度持久化 | `src/textbook/progressivePipeline.ts`、`src/userState/*` | 创建/继续/停止、页面产物与进度读取符合设计 |
| 5 | 实现取消/停止检查点、重启恢复与笔记回写策略 | `src/worker.ts`、`src/textbook/*` | 停止后不再调用模型；重启跳过已完成；笔记版本冲突不静默覆盖 |
| 6 | 实现教材/渐进/生成物 API 与 Job 事件进度 | `src/routes/textbook.ts`、`src/routes/artifacts.ts` | 创建/列表/停止/读取/进度与所有者校验测试通过 |
| 7 | 前端教材/渐进宿主适配与只读预览/导出 | `src/host/web/{textbook,progressive}.ts`、`src/services/textbook/jobClient.ts`、`src/services/progressiveLearning/client.ts`、相关组件 | Web 可提交→离开页面→重新打开见进度/结果→停止→导出；桌面不变 |
| 8 | Web 端 Mermaid 前端渲染替换 IPC | `src/host/web/mermaid.ts`、`src/services/ui/mermaidFrame*.ts`、构建配置 | Web 构建不含 mermaid-renderer.html 入口；图示正常渲染且不调用服务端 |
| 9 | 隐藏联网/交互图/H5P/S2/未迁移 AI 入口与能力白名单更新 | `src/host/capabilities.ts`、教材/渐进组件 | 未迁移入口隐藏且不可达；不显示假可用按钮 |
| 10 | 集成/恢复/取消/越权/E2E 测试与文档 | `apps/web-api/tests/`、`apps/web-e2e/`、`docs/web-platform/` | 关闭页面任务继续、停止不调用、重启不重复生成、只读预览与导出测试通过 |

## 6. 验收标准与风险

### 验收标准

- [ ] 教材/渐进相关迁移、artifact 结构、检查点与唯一约束符合设计；生成物版本化保存，失败/中断保留已完成章节。
- [ ] 教材与渐进 API 的正常/异常（404/409/422/429/取消）场景符合契约；未迁移 workflow 不暴露。
- [ ] 页面可完成创建教材/课程任务→关闭页面→重开看到进度与结果→停止/继续→只读预览与导出的完整流程。
- [ ] 停止后不再调用模型；服务重启后不重复生成已完成章节；进行中任务状态明确（进行中/已停止/已中断/失败）。
- [ ] Mermaid 在浏览器端渲染，不依赖服务端渲染服务或 `mermaid-renderer.html` 入口；权限控制与越权测试通过。
- [ ] 未提前实现 Phase 8+ 学习闭环与 Phase 9 导入；联网证据读取/交互图/H5P/S2 与未迁移 AI 入口隐藏。
- [ ] Phase 1–6 功能与桌面构建未回归；自动化集成测试（假模型/夹具）、恢复/取消测试与浏览器 E2E 通过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 教材生成多步骤长任务与配额/计费关联复杂 | 超额、重复计费或取消后仍扣费 | 每章/每模型调用写 `llm_usage` 并绑定 Job/requestId；检查点与幂等键避免重复生成；取消后在下一检查点停止 |
| 渐进学习进度在 Web 的落库字段未定 | 与桌面数据模型不一致 | 默认存 `note_user_states.data.progressiveProgress`（私人字段，不进入可分享字段）；若评审要求独立表再迁移 |
| 大生成物 JSON 超出数据库/内存承受范围 | 性能下降 | payload ≤256KB 存 JSONB，超过写 BlobStore 并在 artifact 记 `blob_sha256`；读取流式/按需 |
| 交互图与 H5P/S2 在教材中的出现 | 浏览器沙箱未就绪导致渲染缺失或安全风险 | Web 端教材生成/预览默认禁用交互图等沙箱能力并隐藏入口；仅保留文本/公式/Mermaid 等安全内容 |
| 提示词从渲染进程迁移后行为漂移 | 生成质量变化 | 逐模板建立对照测试与输入夹具；保留桌面实现，Web 使用共享核心版本 |
| 渐进复盘/分析等未迁移 workflow 被误调用 | 404 或假可用入口 | 能力白名单与宿主分派双重拦截；UI 隐藏相关按钮，日志记录拒绝事件 |
