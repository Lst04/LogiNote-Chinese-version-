# 《LogiNote Web 化与 Docker Compose 部署阶段化实施计划》

> 依据需求：`requirements/LogiNote-Web化与Docker部署改造方案PRD.md`。PRD 阶段 0（契约与 Spike，产物位于 `docs/web-platform/`）已完成，不在本次 `/goal` 阶段拆分内，作为 Phase 1 的前置输入。本计划不写业务代码，全部阶段文档位于本目录。

## 1. 拆分结论

本计划拆分为 **10 个阶段**（Phase 1–10），每份 `phase-N-tech-plan.md` 对应 Coding Agent 的一次 `/goal`。拆分依据：

- **业务边界**：按可独立验收的业务能力切分——平台基座 → 身份与工作区 → 笔记 → 模型治理 → 资料入库 → 检索 → 教材/渐进 → 学习闭环 → 完整数据迁移 → 切换运维。不按“前端/后端/数据库”分层切分，每个阶段的 UI、API、权限、迁移与测试随业务能力一起交付。
- **代码边界**：新建 `packages/core`（无 DOM/Electron 的共享纯领域代码）与 `apps/web-api`（独立 npm 工程，api/worker/migrate 入口），前端通过 `src/host/` 区分 `web`/`electron` 宿主；沿用 `apps/community-api` 的 `pg` + 版本化 SQL 迁移 + scrypt/Cookie/幂等/限流模式。根 SPA 与 `apps/community-api` 不被重构，桌面构建保持原路径。
- **依赖关系**：Phase 1 提供平台/部署/宿主底座；Phase 2 提供会话与私有工作区（后续全部业务 API 的鉴权基础）；Phase 3 提供笔记与 user-state 数据；Phase 4 提供 workflow/配额/Job 基座；Phase 5–8 依次在资料、检索、教材、学习闭环上增量交付；Phase 9 依赖 Phase 2–8 的全部数据模型完成统一桌面目录导入与归档（避免各业务阶段重复实现导入器）；Phase 10 汇总升级回滚、运维监控与全量切换演练。
- **范围边界**：PRD 阶段 6（Agent、STORM/联网研究、资源访问/浏览器、本地 STT、H5P/S2、交互图沙箱、社区联动）明确“逐项单独立项与开关控制”，不进入本计划任何阶段的实施范围；其入口隐藏与能力门禁归属 Phase 1 的能力白名单并贯穿各阶段。首个可部署版本 = Phase 1–4（对应 PRD“阶段 1–2 垂直切片”）。

**PRD 核心要求归属**：

| PRD 要求 | 归属阶段 |
|---|---|
| FR-1 账号、初始化与认证 | Phase 1（基座）→ Phase 2（实现） |
| FR-2 工作区与用户状态 | Phase 2（工作区、settings/profile/knowledge_lifecycle）→ Phase 4（llm_preference）→ Phase 5（resource_state）→ Phase 8（style/wordcloud/读模型） |
| FR-3 笔记读写、并发与导入导出 | Phase 3 |
| FR-4 模型配置、workflow 与配额 | Phase 4 |
| FR-5 资料库、检索与异步任务 | Phase 5（上传/存储/解析/Job）→ Phase 6（分块/向量/检索/重排） |
| FR-6 教材与渐进学习 | Phase 7（任务化/生成物/预览/Mermaid）；桌面数据迁移归 Phase 9 |
| FR-7 核心学习闭环 | Phase 8；桌面学习状态导入归 Phase 9 |
| FR-8 Agent 与高级能力 | 不实施；Phase 1 能力白名单隐藏全部阶段 6 能力，Phase 10 安全验收核对；每项后续单独立项 |
| FR-9 前端宿主、能力门禁与设置 | Phase 1（宿主构建/在线优先/能力白名单）→ Phase 2（会话门禁/设置页清理）→ Phase 3/4/7/8（各能力宿主适配与入口显隐） |
| FR-10 桌面数据导入、导出与迁移 | Phase 3（笔记 JSON 导入导出）→ Phase 9（完整目录导入器/工作区归档/索引重建）→ Phase 10（全量迁移切换演练） |

## 2. 阶段总览

| 阶段 | 文档 | 阶段目标 | 本阶段范围 | 不包含 | 依赖 | 可直接实现 |
|---|---|---|---|---|---|---|
| 1 | `phase-1-tech-plan.md` | Web 平台基座、Compose 部署骨架与 Web 宿主构建 | `packages/core`/`apps/web-api` 骨架、迁移框架、配置校验、健康检查、BlobStore、Compose/Caddy/Docker/备份恢复、Web 构建目标与能力白名单、在线优先、CI/E2E 骨架 | 账号、笔记、模型、资料、学习等业务功能 | PRD 与阶段 0 契约/Spike、现有仓库与 community-api 参考 | 是 |
| 2 | `phase-2-tech-plan.md` | 账号、一次性激活、会话与私有工作区 | 初始化管理员、账号管理、激活码、登录/会话/CSRF/限流/审计、每用户私有工作区、`settings/profile/knowledge_lifecycle` user-state 聚合、登录/激活/管理员 UI、Web 设置页清理 | 笔记、模型偏好与 AI、学习类 user-state、桌面数据导入 | Phase 1 | 是 |
| 3 | `phase-3-tech-plan.md` | 笔记整库读写、版本冲突与笔记 JSON 导入导出 | `notes`/`note_user_states`、整库读取、delta 事务与 409、个人状态/阅读位置、Web 宿主 vault 适配、冲突 UX/BroadcastChannel/聚焦刷新、笔记 JSON 预览/恢复/导出、越权与并发测试 | 完整桌面目录导入、资料/检索、AI、学习闭环 | Phase 1–2 | 是 |
| 4 | `phase-4-tech-plan.md` | 模型配置、AI workflow 网关与用量配额 | `.env` 模型配置与 4 种 apiType、`/llm/config` 只读元数据、workflow SSE 网关/取消/幂等、`llm_usage` 与配额/限流、Job 预留接口、计划与学习任务生成迁移、Web 模型设置只读页、隐藏未迁移 AI 入口 | 其他 workflow 迁移、资料/教材/学习能力、计费 UI | Phase 1–3 | 是 |
| 5 | `phase-5-tech-plan.md` | 资料库上传、文件存储与后台解析作业 | 内容寻址文件、上传/下载/资料清单/分类/项目绑定、配额与 MIME 校验、pg-boss Worker 受限解析与 artifact、Job 状态/取消/进度 SSE/重启恢复、`resource_state` kind、Web 资料工作台接入 | 分块/向量检索/重排索引、资料 AI 论证图、桌面导入 | Phase 1–4 | 是 |
| 6 | `phase-6-tech-plan.md` | 检索与向量索引（资料工作台与笔记 RAG） | 分块、ONNX 嵌入与模型卷、`document_chunks`/`note_chunks`+pgvector、`/rag/search`、结构读取与 locator 定位、文档重排/笔记索引 Job、前端检索与阅读定位 | 教材/渐进、学习闭环、桌面导入 | Phase 1–5 | 是 |
| 7 | `phase-7-tech-plan.md` | 教材与渐进学习任务化、生成物与只读预览 | 教材/渐进生成 Job 与检查点、服务端 textbook workflow、停止/恢复/重启跳过已完成、`generated_artifacts`、只读预览与 Blob 导出、Mermaid 前端渲染、隐藏联网证据/交互图/H5P/S2 | 桌面教材/渐进数据导入（Phase 9）、学习闭环、联网抓取/沙箱 | Phase 3–6 | 是 |
| 8 | `phase-8-tech-plan.md` | 核心学习闭环、追加事件与认知确认写入 | 简测/复习/DSR 服务端化、追加事件幂等 API、复习记录与 DSR 事务、认知 preview/confirm 与 revision、画像/掌握度读模型、风格/词云 kind、时区、`cognition` 应用内视图、报告 Blob 导出 | 桌面学习状态导入（Phase 9）、高级能力、迁移切换 | Phase 2–7 | 是 |
| 9 | `phase-9-tech-plan.md` | 完整桌面目录导入器、工作区归档与索引重建 | `import_runs`、只读源 dry-run 报告、分域映射导入（笔记/用户状态/资料/产物/学习认知/包）、安全跳过、add/replace 幂等、进行中任务中断、工作区归档导出/恢复、Blob 延迟 GC 与校验 | 正式生产切换与签收、旧向量直接作为权威、双向同步 | Phase 2–8 | 是 |
| 10 | `phase-10-tech-plan.md` | 全量迁移切换、升级回滚与运维验证 | `doctor`/备份恢复/迁移演练脚本、升级回滚与扩展-收缩流程、结构化日志安全抽样与告警说明、全栈 E2E/越权矩阵、安全与能力门禁最终核对、runbook/运维手册/签收模板 | 高级能力实施、多实例扩容、真实数据的最终人工签收（需运维/用户执行） | Phase 1–9 + 真实脱敏数据/运维签收 | 否（脚本与演练可先实现，最终切换验收需真实脱敏数据与人工签收） |

## 3. 阶段边界

### Phase 1：Web 平台基座、Compose 部署骨架与 Web 宿主构建

- **建立/交付**：可运行的 `apps/web-api`/`packages/core` 工程、迁移与配置校验、五服务 Compose/Caddy/镜像/卷、`/healthz`/`/readyz`、BlobStore 本地适配器、backup/restore 子命令、Web 构建目标（仅主入口、在线优先、能力白名单与宿主接口）、Web 范围 CI 与独立 E2E 骨架。
- **后续复用**：数据库/迁移/错误/响应包/日志基础设施，`packages/core` 纯函数与契约，BlobStore、Job/部署卷、Web 宿主接口与能力白名单，CI 检查流程。
- **后续阶段承接**：Phase 2 起所有业务表、API 与界面；Phase 10 的运维脚本与演练。

### Phase 2：账号、激活、会话与私有工作区

- **在前置基础上增加**：真实身份、一次性激活、会话/Cookie/CSRF/限流/审计、私有工作区与 `user_settings` 版本聚合；登录/激活/管理员界面；Web 设置页清理；`settings/profile/knowledge_lifecycle` 落库。
- **后续复用**：会话解析与 `workspace_id` 租户上下文（所有后续 API 的权限基础）、幂等/限流工具、user-state 聚合框架、Web 认证门禁与 `src/host/web` HTTP 客户端、设置清理后的 SettingsModal。
- **后续阶段承接**：Phase 3 笔记与个人状态；Phase 4 `llm_preference`；Phase 5 `resource_state`；Phase 8 学习类 kind 与读模型。

### Phase 3：笔记整库读写、版本冲突与笔记 JSON 导入导出

- **在前置基础上增加**：`notes`/`note_user_states`、整库读取合并、delta 事务与 409、个人状态/阅读位置、版本基线、冲突 UX、BroadcastChannel/聚焦刷新、笔记 JSON 导入导出、Web vault 宿主适配。
- **后续复用**：笔记存储/版本/软删除模式、冲突处理组件、`packages/core` 字段拆分与备份逻辑、宿主适配器模式。
- **后续阶段承接**：Phase 4 读取工作区笔记作为上下文；Phase 5 项目绑定；Phase 6 笔记索引触发；Phase 7 教材清单回写；Phase 8 笔记 DSR 个人状态；Phase 9 导入器复用字段拆分与 note id 保留。

### Phase 4：模型配置、AI workflow 网关与用量配额

- **在前置基础上增加**：服务端 `.env` 模型配置与 4 种 apiType 适配、`/llm/config`、workflow SSE 网关与取消/幂等、`llm_usage`/配额/限流、JobService 与 Job 预留接口、计划/学习任务生成迁移、`llm_preference`、Web 模型只读设置、未迁移 AI 入口隐藏。
- **后续复用**：LLM 供应商适配与配额/计费/流管理、workflow 类型化输入模式、JobService 与 Job 查询/取消/SSE 约定、问题/错误映射、Web AI 客户端。
- **后续阶段承接**：Phase 5 使用 JobService/SSE；Phase 7/8 增加新的服务端 workflow（教材/简测/复习）；Phase 6/9 的索引重建与导入作业同样复用 Job 队列。

### Phase 5：资料库上传、文件存储与后台解析作业

- **在前置基础上增加**：`files`/`documents`/`document_note_bindings`/`generated_artifacts`、内容寻址 Blob 写入、上传/下载/清单/更新/删除、配额与安全校验、受限 Worker 解析、Job 进度 SSE 与恢复、`resource_state`、Web 资料工作台基础接入。
- **后续复用**：`generated_artifacts` 通用版本化产物表、BlobStore 与内容寻址规则、文档/绑定模型、Worker 有限子进程与取消/重试模式、流式上传与配额机制。
- **后续阶段承接**：Phase 6 在结构化文档上分块/嵌入/检索；Phase 7 教材/渐进 artifact；Phase 8 学习产物；Phase 9 导入桌面资料/产物与归档；Phase 10 备份卷演练。

### Phase 6：检索与向量索引（资料工作台与笔记 RAG）

- **在前置基础上增加**：分块与 ONNX 嵌入、`document_chunks`/`note_chunks` 与 pgvector/trgm 索引、`/rag/search`、结构读取与 locator、文档/笔记索引 Job 与重排、前端检索与阅读定位。
- **后续复用**：分块/向量/检索服务与模型版本记录、索引重建作业、阅读器 locator 接口，供 Phase 7 教材物料读取与 Phase 8 简测参考、Phase 9 重建导入索引使用。
- **后续阶段承接**：Phase 7 教材来源物料；Phase 9 导入后重建；Phase 10 抽样检索校验。

### Phase 7：教材与渐进学习任务化、生成物与只读预览

- **在前置基础上增加**：教材/渐进生成 Job 与检查点、服务端 `textbook-*` workflow、停止/取消/重启恢复、artifact 与笔记清单回写、只读预览/导出、Mermaid 前端渲染、未迁移能力入口隐藏。
- **后续复用**：长任务检查点与幂等模型、artifact schema、生成物读取 API、前端 Job 订阅/取消模式、Mermaid 前端渲染。
- **后续阶段承接**：Phase 8 复用 artifact/Job 模式；Phase 9 按同一 artifact schema 导入桌面教材/渐进数据；Phase 10 回归。

### Phase 8：核心学习闭环、追加事件与认知确认写入

- **在前置基础上增加**：简测/复习/DSR 服务端 workflow 与事件 API、追加表幂等、复习记录与 DSR 事务更新、认知 preview/confirm 与 revision、读模型与风格/词云 kind、用户时区、`cognition` 应用内视图、报告 Blob 导出。
- **后续复用**：追加事件幂等模式、revision 冲突控制、读模型、时区处理，供 Phase 9 导入桌面学习/认知数据后读取；Phase 10 全链路 E2E。
- **后续阶段承接**：Phase 9 导入；Phase 10 验证与运维。

### Phase 9：完整桌面目录导入器、工作区归档与索引重建

- **在前置基础上增加**：`import_runs`、只读源 dry-run 报告、分域映射器、安全跳过、add/replace 幂等导入、进行中任务中断、工作区归档导出/恢复、Blob 延迟 GC、导入核验工具。
- **后续复用**：来源指纹/幂等、导入报告与安全跳过清单、归档格式，供 Phase 10 正式切换演练与运维文档。
- **后续阶段承接**：Phase 10 用演练脚本与真实脱敏数据执行最终切换，不再改变导入逻辑。

### Phase 10：全量迁移切换、升级回滚与运维验证

- **在前置基础上增加**：`doctor`/演练脚本、升级回滚与扩展-收缩检查、日志安全抽样与告警说明、全栈 E2E/越权矩阵、最终安全与能力门禁核对、运维与切换文档。
- **不再扩展业务能力**：真实生产环境的最终切换与签收由运维/用户按 runbook 执行；Phase 6 高级能力保持隐藏和逐项立项。

## 4. 全局架构原则

- **后端模块边界**：`apps/web-api` 按业务域划分 `auth`、`admin`、`workspaces`、`userState`、`notes`、`llm`、`workflows`、`jobs`、`documents`、`parsing`、`retrieval`、`textbook`、`learning`、`cognition`、`import`、`cli` 等模块；路由只做参数解析/鉴权/序列化，业务规则在服务层，SQL 在 Repository 层；全部使用参数化 SQL，不引入 ORM；`packages/core` 只放无 DOM/Electron/Node 运行时依赖的纯类型、Zod schema、领域纯函数与共享常量；`apps/community-api` 独立演进，不并入本服务与数据库。
- **前端页面和组件组织**：保持单一 React 应用与现有组件；`src/host/` 定义宿主接口并按 `web`/`electron` 提供实现；Web 构建期目标只构建主入口（`index.html`），其余 4 个 Vite 入口在对应阶段改为应用内视图/抽屉（本计划在 Phase 7/8 处理 Mermaid、认知；论证编辑器与资源工作台随未迁移高级能力保持隐藏）；Web 独有认证/管理组件放 `src/components/web/`；能力白名单集中管理入口显隐与路由可达性，未迁移能力不显示假可用按钮、不出现在 Web 构建。
- **数据模型演进和 Migration 顺序**：SQL 迁移位于 `apps/web-api/migrations/NNN_*.sql`，由 `schema_migrations` checksum 与 advisory lock 执行；所有租户表带 `workspace_id`，唯一/列表/搜索/导入/任务均含租户过滤；保留旧 note/document/认知 id（与 `workspace_id` 组合键）；未知旧字段进 `legacy` 或 artifact 原文件；高频列与 JSONB 分离；可写实体用整数 `version` 做条件更新；生成物/结构化数据版本化保存；迁移遵循“先扩展、后收缩”，避免破坏上一镜像回退能力；派生索引（向量/chunks）记录嵌入模型/名称/版本/维度与源版本，可重建且不作为权威。
- **API 命名及请求响应风格**：前缀 `/api/v1`（健康检查在 `/healthz`、`/readyz` 不在该前缀下）；成功 `{ok:true,value,requestId}`、失败 `{ok:false,error:{code,message,retryable,retryAfterSeconds?,details?},requestId}`；统一响应头与错误码表遵循 `docs/web-platform/api-contracts.md`；请求/响应 DTO 与 Zod schema 放 `packages/core`，服务端拒绝声明外字段；必须幂等的变更带 `Idempotency-Key` 并按 `(user_id, operation, key)` 保存结果；版本冲突返回 `409 version_conflict` 及 `details.conflicts`；SSE 仅用于模型流与 Job 进度，事件名/头/心跳遵循契约。
- **权限设计和鉴权方式**：身份、`user_id`、`workspace_id`、角色一律由服务端会话推导，不信任客户端传参；每用户一个私有工作区，不建成员表；管理员只管理账号与系统，不提供读取他人内容的接口；所有非 GET 请求校验 `Origin`，已认证变更校验 `X-CSRF-Token`；会话 Cookie 按 `LOGINOTE_PUBLIC_URL` 协议使用 `__Host-`+`Secure` 或非 Secure 回退；会话/激活码只存哈希；停用立即撤销全部会话；每个列表/按 id/下载/Job/SSE 端点都做越权测试；错误响应不泄露堆栈、SQL、路径、Key、上游原始响应或资源存在性。
- **与现有代码及历史数据的兼容策略**：不复用 Electron 到服务端；根 SPA 的共享字段/备份/校验逻辑提取到 `packages/core` 并由桌面原文件重导出，保持桌面行为与 5 入口构建不变；不引入 npm workspaces；保留根 `.env.example`（桌面/社区变量），新增 `deploy/.env.example`；Web 端禁用 IndexedDB/localStorage 数据回退，在线优先；桌面与 Web 数据不互通、不做双向同步；旧数据只通过 Phase 9 的只读单向导入进入 Web，源数据永不改写，模型 Key/社区秘密/浏览器凭据明确不导入。
- **跨阶段测试和回归策略**：每个阶段核心路径都有自动化集成测试（真实 `pgvector/pgvector:pg18` service container，`node --test` 串行模式）与至少一条浏览器 E2E；所有 API 带越权/匿名/CSRF/幂等/边界测试；Web 构建产物与镜像层做 Key 模式扫描；模型测试不依赖外网（假上游/本地模型夹具）；Playwright 放独立 `apps/web-e2e` 包避免污染根依赖；每阶段运行桌面 `npm run build` 与相关既有检查脚本做回归，不把 780 个桌面脚本塞进 Web CI；桌面脚本仍由本地/手动回归。

## 5. 全局待确认问题

| 问题 | 影响阶段 | 影响 | 建议默认处理 |
|---|---|---|---|
| 用户时区来源与默认值（`settings.timezone` 是否必填、缺失时以何为准） | Phase 3、7、8、9 | 服务端判定“今天/到期”、复习排期与日期显示可能偏移 | 在 `settings` 中新增 IANA `timezone` 字段，Web 首次加载写入浏览器时区，缺失回落 UTC；导入保留 `YYYY-MM-DD` 字面值 |
| 未迁移能力的持续门禁与 Web 构建静态检查范围 | 全部阶段 | 未迁移 AI/资料/高级能力可能露出或误调用，造成假可用入口与 404 | `src/host/capabilities.ts` 作为唯一能力清单，配合构建期目标与静态检查；每阶段只补充已迁移能力，CI 检查未开放路由/入口不存在；阶段 6 能力全部默认隐藏，后续逐项立项 |
| 模型流式响应的 token 用量缺失与跨供应商计量差异 | Phase 4、7、8 | 配额/用量记录不准确，可能超额或误判 429 | 优先使用供应商返回 usage；缺失时服务端按响应文本估算并标记 `estimated`；4 种适配各用本地夹具覆盖计量与错误映射 |
| 生成物/结构化数据的存储形态阈值（JSONB 与 Blob 文件引用） | Phase 5、7、8、9 | 大文档/教材数据造成数据库膨胀或读取内存压力 | 统一约定 payload ≤256KB 存 JSONB，超过写 BlobStore 并在 artifact 记录 `blob_sha256`；读取接口透明处理；导入/导出按同规则 |
| 桌面完整导入时未知字段与历史格式差异 | Phase 3、5–9 | 导入后字段丢失、映射不完整或校验失败 | 实现 Phase 9 前用脱敏副本执行 dry-run，未知字段进入 `notes.legacy`/`user_settings.value.legacy`/原文件 artifact 并在报告计数；发现缺口先补 `data-mapping.md` 再补映射器 |
| Worker 镜像 Python 版本（Debian 3.11 vs Spike 3.12）与 ONNX/模型资产交付方式 | Phase 1、5、6、7、10 | 解析/嵌入/教材任务在容器内失败或模型下载不可用 | 固定 `node:22-bookworm-slim` + Debian Python 3 并验证 `python/requirements.txt`（失败则镜像安装 3.12）；模型文件由运维预置 `models` Volume，不依赖运行时访问 HuggingFace；CI 使用本地模型/桩模型验证流程 |
| 真实桌面数据中旧向量/检索产物的重排策略与检索质量基线 | Phase 6、8、9、10 | 导入后检索结果不准确或旧索引不可用 | 旧向量不作为权威，导入后按当前模型版本幂等重建；记录嵌入模型/版本/维度；以合成/脱敏数据建立抽样检索基线并在 Phase 10 复核 |
