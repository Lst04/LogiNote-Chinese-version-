# 《资料库上传、文件存储与后台解析作业》Phase 5 技术方案

## 1. 阶段目标

交付服务端资料库基础能力：浏览器流式上传原件并按 SHA-256 内容寻址存储，资料清单/分类/项目绑定可查询与更新，下载/预览改走鉴权内容接口；上传后创建持久后台作业，由 Worker 在受限子进程中解析 PDF/DOCX/PPTX/TXT/等并写入 `generated_artifacts`，支持进度查询、取消、重试与重启恢复；Job 查询/进度 SSE 端点落地。完成后用户可上传资料并在关闭浏览器后继续解析，为 Phase 6 检索提供数据基础，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- `files`（内容寻址元数据）、`documents`、`document_note_bindings`、`generated_artifacts` 表与迁移；BlobStore local volume 在生产存储下的临时写入/原子提交/引用登记。
- 上传（流式、`Idempotency-Key`、`LOGINOTE_MAX_UPLOAD_BYTES` 默认 200MiB、`LOGINOTE_WORKSPACE_QUOTA_BYTES` 默认 5GiB 超限 413、MIME/magic bytes 校验）、下载/预览鉴权接口（替代 `loginote-document://`，按工作区校验、防路径穿越）、资料列表/详情/更新分类与项目绑定/删除（软删除并延迟回收）。
- pg-boss 队列初始化与 Worker `document.parse` 消费者：解析、结构化文档生成、`generated_artifacts` kind=`structured_document` 版本化保存；任务状态、进度、重试上限、取消、重启恢复/失败明确标记；取消后不再调用模型/子进程。
- 解析隔离：Worker 内受限子进程执行 PDF 抽取（`python/pdf_extract.py` 超时/内存/并发限制），DOCX/PPTX ZIP 校验（zip-slip、解压炸弹、路径穿越），上传解析与 API 进程分离。
- Job 通用接口扩展：`GET /api/v1/jobs/:id`、`POST /api/v1/jobs/:id/cancel`、`GET /api/v1/jobs/:id/events`（SSE 进度）；Job 幂等与所有者校验。开放 `user-state` kind=`resource_state`。
- 前端 `DocumentsView` 通过宿主适配器接入 Web（上传、列表、状态轮询/进度、分类、项目绑定、删除、下载/预览），移除 Web 对 `window.electronAPI.ragDocs` 与系统文件对话框的依赖；未迁移的论证图/知识抽取入口隐藏。

### 本阶段不实现

- 分块/向量化/语义检索/引用定位与重排索引（Phase 6，`POST /documents/:id/reindex` 与 `POST /api/v1/rag/search` 在 Phase 6 开放）。
- 资料论证图/实体图/知识抽取等 AI 流水线与资料工作台的 AI 处理动作（未迁移 workflow，默认隐藏，见风险待确认）。
- 桌面资料导入/重排（Phase 9 完整导入器）；资源浏览器/外部 URL 抓取（PRD 明确不做）。
- 物理回收 Blob 的延迟 GC 子命令（Phase 9 维护工具，本阶段只记录引用与软删除）。

### 前置依赖

- Phase 1 的 BlobStore 本地适配器/Compose `files` 卷、Phase 2 会话与 workspace、Phase 3 工作区数据、Phase 4 JobService 与 pg-boss 初始化。
- 现有解析与结构模块：`src/electron/documentParsers.ts`、`src/electron/rag/structuredDocument.ts`、`src/services/documentProjectBindings.ts`、`python/pdf_extract.py`。
- 需确认：上传接口采用 `multipart/form-data`（字段 `metadata` + `file` 流）还是二进制 body；建议 multipart 以携带分类/项目绑定，Caddy 与 API 使用同一大小上限并预留少量表单开销。

## 3. 架构方案

### 后端

- `apps/web-api/src/documents/`：`blobStore.ts`（`sha256/<前2位>/<sha256>` 路径、写入临时文件+fsync+rename、原子提交、校验哈希、禁止客户端指定路径）；`repository.ts`（按 `workspace_id` 过滤的 SQL）；`uploadService.ts`（流式读 multipart、边读边算 SHA-256 与字节数、超限中断并清理临时文件、magic bytes/MIME 校验、工作区配额检查、幂等键保存结果、创建 `documents` 与 `document.parse` Job）；`contentService.ts`（鉴权下载/预览流，不暴露存储路径）；`bindings.ts`（项目绑定校验 note 属于同工作区）。
- 解析器抽象 `src/parsing/`：把 `documentParsers.ts` 的类型识别、文本直读、DOCX/PPTX `fflate` 解压、PDF 调用 Python 等纯逻辑迁入共享/服务端模块（保留桌面原实现）；Worker 消费者 `src/worker.ts` 注册 `document.parse` 队列：加载 blob → 类型分派 → 生成 `StructuredDocument` → 写 `generated_artifacts`（按 `(workspace_id, document_id, source_hash)` 幂等，不覆盖已完成解析）→ 更新 document 状态/元数据；任务开始/检查点检查取消标记；失败写入安全错误信息并按 pg-boss 重试上限处理；重启后租约恢复，已完成产物不重复生成。
- 受限子进程：Python PDF 抽取通过 `child_process.spawn` 运行，设置超时（可配置默认 120s）、内存/CPU 限制、并发信号量（配置默认 1–2）；进程不继承多余环境变量、不访问网络；子进程退出码/超时映射为明确错误，取消时 kill；stdout/stderr 大小限制。ZIP 解压前校验条目路径（无绝对路径/`..`）、条目数、压缩比与总大小上限，超限拒绝。
- Job 接口扩展：复用 Phase 4 JobService；Job data 包含 `workspaceId/userId/kind/documentId`，列表/查询/事件流按会话校验归属；`GET /jobs/:id/events` 使用统一 SSE 约定，心跳与终态事件后关闭；cancel 幂等，worker 在检查点响应。
- 配额/限流：上传前读取工作区已提交文件总和（`files` 未删除行）与 `LOGINOTE_WORKSPACE_QUOTA_BYTES` 比较；超上限 413 `payload_too_large`（消息说明配额）；上传也受用户速率限制；单文件大小与 Caddy 上限一致。
- 删除：文档逻辑删除（`deleted_at`）并解绑；`files` 行保留引用计数检查；Blob 不立即物理删除，记录待回收（Phase 9 `gc` 子命令按宽限期清理无任何 `files`/`generated_artifacts` 引用的 blob）。

### 前端

- `src/host/web/documents.ts` + Electron 实现替换 `src/services/documentRagClient.ts` 内直接访问 `window.electronAPI.ragDocs` 的分支；`DocumentsView.tsx` 继续使用 `UploadedDocument` 领域类型，通过适配器完成：浏览器 `<input type=file>` 选择文件并 multipart 上传、列表拉取、详情/状态（初版轮询 `GET /jobs/:id` 或订阅 `/jobs/:id/events`）、分类编辑、项目绑定、删除、内容下载/预览（鉴权 URL + fetch blob 或新窗口）。
- 上传后显示解析中/已完成/失败状态与取消/重试按钮；断线或刷新页面后重新从服务端恢复状态（不依赖内存任务）；关闭页面不影响后台作业。
- 未迁移的资料 AI 处理（论证图生成、知识抽取、批量处理）按钮在 Web 构建隐藏；资料详情仍显示文件名、大小、类型、分类、项目绑定与解析状态。
- 资源状态 `resource_state` 读写走 `user-state` 宿主适配器；其他未迁移入口不动。

### 数据库

新增迁移 `005_documents.sql`：

- `files(id uuid pk, workspace_id uuid not null, sha256 text not null, size_bytes bigint not null, mime_type text not null, storage_key text not null, original_filename text, created_by uuid not null, created_at timestamptz not null default now(), deleted_at timestamptz, unique (workspace_id, sha256))`；索引 `(workspace_id, deleted_at)`、`(storage_key)`。
- `documents(workspace_id uuid not null, id text not null, file_id uuid not null references files(id), title text not null, original_filename text not null, file_type text not null, mime_type text not null, size_bytes bigint not null, category text not null default '', status text not null check in ('uploaded','queued','parsing','parsed','failed','cancelled'), error text, version integer not null default 1, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz, primary key (workspace_id, id))`；索引 `(workspace_id, deleted_at)`、`(workspace_id, status)`。
- `document_note_bindings(workspace_id uuid not null, document_id text not null, note_id text not null, created_at timestamptz not null default now(), primary key (workspace_id, document_id, note_id), foreign key (workspace_id, document_id) references documents(workspace_id, id), foreign key (workspace_id, note_id) references notes(workspace_id, id))`。
- `generated_artifacts(id uuid pk, workspace_id uuid not null, kind text not null, schema_version int not null, note_id text, document_id text, source_version text, payload jsonb, blob_sha256 text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique (workspace_id, kind, document_id, source_version) nulls not distinct)`；索引 `(workspace_id, kind, document_id)`。本阶段写入 `structured_document`，后续教材/学习产物复用。
- Document 主键保留旧 id 能力（导入时沿用 text id），新上传由服务端生成 id；`documents.id` 全工作区唯一需应用层生成不可碰撞或使用 uuid 形态。
- 迁移为纯扩展，历史桌面数据不迁移（Phase 9）。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| POST | `/api/v1/documents` | 上传资料 | multipart：`metadata` JSON（title/category/projectNoteIds/fileType 可选）+ `file` 流；`Idempotency-Key` 必填；需 CSRF/Origin；≤`LOGINOTE_MAX_UPLOAD_BYTES` | 201 `{document,job}`；超工作区配额 413 | 已认证（本人工作区） | 413、415 `unsupported_media_type`、422、409 幂等冲突、429 |
| GET | `/api/v1/documents` | 资料列表 | 可选筛选 `category`/`projectNoteId`/`status`（白名单参数） | `{documents:[DocumentDto]}`（含绑定/解析状态/大小） | 已认证 | 400/401 |
| GET | `/api/v1/documents/:id` | 资料详情 | 无 | `DocumentDto` + `bindings` + `parseJobId` | 已认证（工作区校验） | 404 |
| GET | `/api/v1/documents/:id/content` | 原件下载/预览 | 可选 `download=1`；不支持 Range 时完整流 | 二进制流；`Content-Type` 白名单、`Content-Disposition`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store` | 已认证（工作区校验） | 404、410 已删除 |
| PATCH | `/api/v1/documents/:id` | 修改分类/标题/项目绑定 | `{category?,title?,projectNoteIds?}`；需 CSRF | 更新后的 `DocumentDto` | 已认证 | 404、422 绑定笔记不存在 |
| DELETE | `/api/v1/documents/:id` | 删除资料（逻辑） | 需 CSRF；幂等 | `{deleted:true}` | 已认证 | 404 |
| GET | `/api/v1/jobs/:id` | Job 状态（复用） | 无 | 通用 Job DTO（含 progress） | 已认证（Job 所有者） | 404 `job_not_found` |
| POST | `/api/v1/jobs/:id/cancel` | 取消解析 | 幂等；需 CSRF | `{status}` | 已认证（所有者） | 404、409 |
| GET | `/api/v1/jobs/:id/events` | Job 进度 SSE | 会话 Cookie | `event: progress/end/error` + 心跳 15s | 已认证（所有者） | 404 |
| GET/PUT | `/api/v1/user-state/resource_state` | 资源状态聚合（扩展 kind） | 同 Phase 2 契约 | `{kind,value,version}` / `{version}` | 已认证 | 409/422 |

### 权限

- 所有资料与 Job 端点要求会话，租户从会话解析；每条 SQL、下载校验、绑定校验都带 `workspace_id`；按 id 访问其他工作区资料返回 404 `not_found`，不枚举。
- `/documents/:id/content` 不接受任何路径/文件名参数，只按资料记录关联的 storage key 读取；校验 `Content-Type` 与 `Content-Disposition` 防浏览器内联执行不可信 HTML；禁止目录穿越与符号链接读取。
- 上传/删除/修改需 CSRF + Origin；上传/写操作按用户限流；管理员无读取他人资料接口（宿主机运维除外）。
- 前端隐藏未迁移的资料 AI 处理入口；下载/预览只通过鉴权 API，不在 URL 中暴露本地路径。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 解析 | `src/electron/documentParsers.ts:1-60` | 扩展名→文件类型/可索引映射、DOCX/PPTX 处理 | 迁入共享/服务端解析模块，保持支持类型一致 |
| 结构化 | `src/electron/rag/structuredDocument.ts:36,79` | `buildStructuredDocument`、`buildTextStructuredDocument` | 服务端解析产出同结构并存入 `generated_artifacts` |
| PDF | `python/pdf_extract.py`、`python/requirements.txt`、`docs/web-platform/spikes/README.md` | 阶段 0 已验证 PyMuPDF/pdfplumber 抽取 | Worker 受限子进程调用，不依赖宿主 Python |
| 资料绑定 | `src/services/documentProjectBindings.ts:5-10` | 资料与项目笔记的绑定规则 | 服务端校验笔记归属并按表存储绑定 |
| 桌面 handlers | `src/electron/main.ts:2469-2788` | `ragDocs:*` 上传/列表/分类/删除/preview/status/retry | 作为 Web API 语义参考；未迁移 AI 处理 handler 不实现 |
| 前端客户端 | `src/services/documentRagClient.ts:47`、`src/components/DocumentsView.tsx` | `electronAPI.ragDocs` 直接依赖与页面状态 | 增加宿主适配器，Web 改 HTTP/SSE，复用页面组件 |
| 配额/上传 | `apps/community-api/src/files.ts`、`uploadLimits.ts`、`operations.ts` | 文件流式处理与配额模式 | 参考实现工作区配额与流式落盘 |
| 队列 | `docs/web-platform/spikes/README.md`（pg-boss 12.42.1） | 队列与租约能力 | Worker 消费 `document.parse`，重试/取消/恢复 |
| 数据映射 | `docs/web-platform/data-mapping.md` §6 | documents/files/chunks/structured 映射 | 本阶段表结构为 Phase 9 导入预留字段 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 迁移 `005_documents.sql` 与资料仓储 | `apps/web-api/migrations/005_documents.sql`、`src/documents/repository.ts` | 表/索引/外键符合设计；所有查询含 `workspace_id` |
| 2 | 完善 BlobStore 内容寻址写入、哈希校验与引用记录 | `src/storage/blobStore.ts`、`src/documents/blobService.ts` | 原子写/去重/并发写安全/路径穿越测试通过；不立即物理删除 |
| 3 | 实现流式 multipart 上传与配额/类型校验 | `src/documents/uploadService.ts`、`src/routes/documents.ts` | 超大小/配额 413、非法 MIME/魔数 415、幂等重放与不同体 409 通过 |
| 4 | 实现资料列表/详情/内容下载/更新/软删除 | `src/documents/*`、路由 | 越权 404；内容接口不泄露路径；绑定校验正确 |
| 5 | 将解析/结构化构建逻辑迁入服务端并抽出 Python 调用 | `src/parsing/*`、`packages/core` 必要纯函数 | 与桌面支持类型一致；单测覆盖 TXT/MD/DOCX/PPTX/PDF（夹具） |
| 6 | 实现 Worker `document.parse` 消费者、受限子进程与取消/重试 | `src/worker.ts`、`src/parsing/runner.ts`、`src/jobs/jobService.ts` | 超时/内存/并发限制与 zip 安全校验生效；取消后不继续；重启不重复产物 |
| 7 | 实现 Job 进度 SSE 与 document 状态同步 | `src/routes/jobs.ts`、`src/jobs/events.ts` | 进度事件/心跳/终态正确；跨用户 404；连接断开不取消后台任务 |
| 8 | 前端 `documents` 宿主适配与 `DocumentsView` Web 接入 | `src/host/*`、`src/services/documentRagClient.ts`、`src/components/DocumentsView.tsx` | Web 可上传/查看状态/分类/绑定/删除/下载；刷新后状态恢复；桌面不变 |
| 9 | 开放 `resource_state` kind 与隐藏未迁移资料 AI 入口 | `src/userState/kinds.ts`、`src/host/capabilities.ts`、相关组件 | Web 仅显示已迁移能力；未迁移按钮无假可用入口 |
| 10 | 集成/越权/安全/浏览器 E2E 测试 | `apps/web-api/tests/`、`apps/web-e2e/` | 上传→解析→下载全链路、越权、413/415、取消与重启恢复测试通过 |

## 6. 验收标准与风险

### 验收标准

- [ ] `files/documents/document_note_bindings/generated_artifacts` 表、索引、约束与迁移符合设计；内容寻址与 SHA-256 校验一致。
- [ ] 上传、列表、详情、下载、更新、删除 API 的正常与异常（413/415/422/404/409/429）场景符合契约，未登录/跨用户被拒。
- [ ] 页面可完成浏览器上传资料、查看解析状态与进度、取消/重试、修改分类与项目绑定、下载/预览；关闭页面后后台作业继续且重开可恢复状态。
- [ ] Worker 解析在受限子进程执行，超时/内存/并发/zip 安全/路径穿越校验生效；任务重试上限、取消与重启恢复符合预期。
- [ ] 权限控制符合预期：资料内容下载按工作区校验，不暴露本地路径/存储 key；管理员不能读取他人资料。
- [ ] 未提前实现 Phase 6 的分块/向量检索/重排与 Phase 7+ 能力；未迁移的资料 AI 入口隐藏且不显示假可用按钮。
- [ ] Phase 1–4 功能与桌面构建未回归；已生成的结构化产物在重启与重复上传时不重复写入。
- [ ] 自动化集成测试、安全边界测试、越权测试与浏览器 E2E 通过；Key 扫描通过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| multipart 解析与请求体上限在 Caddy/API 的一致性 | 大文件上传被网关截断或绕过限制 | Caddy 使用同一上传上限并预留表单开销；API 流式计数超限即中断清理；集成测试覆盖边界 |
| Worker 镜像 Python 3.11 与 PDF 依赖兼容性 | PDF 解析失败 | 构建镜像时执行导入与夹具抽取冒烟；失败则镜像固定安装 Python 3.12 |
| 大文件/大 ZIP 内存峰值与解压炸弹 | Worker OOM/资源耗尽 | 流式计数、解压条目数/比率/总量上限、子进程内存与并发限制、超时 kill |
| 上传重复上传同一文件产生多份资料 | 配额浪费与列表重复 | 同工作区同 sha256 复用 `files` 记录；`Idempotency-Key` 防重复提交；是否自动合并为新 document 需按产品确认，默认每次上传生成独立 document |
| 进行中的资料解析 Job 在服务重启后的状态 | 文档状态卡在 parsing | pg-boss 租约恢复重试；超过重试上限标记 failed 并写安全错误；测试覆盖重启场景 |
| 论证图/知识抽取等 AI 处理入口在 Web 的归属 | 用户看到不可用按钮或功能缺失 | 默认在 Web 隐藏，待后续独立立项迁移；在迁移清单中记录 |
