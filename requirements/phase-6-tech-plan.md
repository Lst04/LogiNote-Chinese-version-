# 《检索与向量索引（含资料工作台与笔记 RAG）》Phase 6 技术方案

## 1. 阶段目标

在 Phase 5 的结构化资料与后台作业基础上，交付可检索、可定位原文的检索能力：文档分块与向量化由 Worker 后台完成，记录嵌入模型/版本/维度与源版本；`pgvector` 检索接口返回片段、分数与原文定位信息，前端资料工作台可检索并跳转阅读位置；提供文档索引重建与笔记索引作业，支持按新模型重排。完成后“上传 PDF/DOCX/PPTX/TXT 后可检索并定位原文”的业务闭环成立，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- `document_chunks`、`note_chunks` 表与 `vector(384)` 向量列、pgvector 索引（HNSW/cosine）与 `pg_trgm` 关键词辅助；记录 `embedding_model/embedding_version/embedding_dim/source_version`。
- Worker `document.index` 作业：从 `generated_artifacts` 的结构化文档分块（复用既有 chunking 语义）→ ONNX 嵌入（`@xenova/transformers` + `onnxruntime-node`，模型来自 `models` Volume）→ 写入 chunks；`POST /api/v1/documents/:id/reindex` 创建幂等重建作业；取消/失败/重试语义沿用 Phase 5。
- `POST /api/v1/rag/search`：按工作区检索文档片段（语义向量 + 关键词 `pg_trgm` 融合、`locator` 定位、类型/范围过滤、结果上限），跨工作区隔离。
- 文档结构化内容读取端点 `GET /api/v1/documents/:id/structure`（按版本返回分页/块结构，供前端按 locator 预览）；`GET /api/v1/documents/:id/chunks/:chunkId` 可选读取精确片段（或由搜索响应内联）。
- 笔记索引：笔记 delta 保存后按变更 id/版本异步入队 `note.index` 作业，生成/替换 `note_chunks`，删除笔记时清理对应索引；提供重建入口（内部 Job 或运维命令）；笔记语义搜索 `POST /api/v1/rag/search` scope=`notes` 或在后续 AI 阶段复用。
- 前端资料工作台（`DocumentsView`/阅读器）：搜索框、结果列表（片段高亮/分数/来源资料）、点击定位打开资料阅读器并高亮 `locator`；索引状态/重建按钮；隐藏未迁移的论证图/实体图入口。
- 搜索与索引任务的所有权/越权测试、模型版本与重建测试。

### 本阶段不实现

- 教材生成、渐进学习（Phase 7）；学习闭环（Phase 8）；桌面资料导入与 dry-run 重排（Phase 9，导入后调用本阶段重建作业）。
- 论证图/实体图/知识抽取等 AI 流水线生成（见风险待确认）；外部 URL/网页抓取（不做）；跨文档复杂重排模型（v1 沿用现有向量相似度与关键词融合）。
- 分块算法与嵌入模型的产品级替换（v1 沿用桌面现有模型与分块版本，后续变更走重建）。

### 前置依赖

- Phase 5 的 `generated_artifacts`（`structured_document`）、Job 服务/事件流、文档鉴权；Phase 3 的笔记版本与 delta 写入（用于触发笔记索引）。
- 现有实现参考：`src/electron/rag/chunking.ts`、`src/electron/rag/embedding.ts`、`src/electron/rag/structuredDocument.ts`、`src/electron/noteRag.ts`、`src/services/embeddingService.ts`、`src/services/ragService.ts`、`src/services/documentRagClient.ts`。
- 阶段 0 Spike 约束：Worker 需 `sharp@0.33.5` override，模型文件必须通过 `models` Volume 预置，不依赖运行时下载。
- 需确认：嵌入模型维度固定为当前多语言 MiniLM 的 384 维；若未来更换维度需新增迁移/重建表策略。

## 3. 架构方案

### 后端

- `apps/web-api/src/retrieval/`：`chunking.ts`（从 `src/electron/rag/chunking.ts` 抽取纯函数：`chunkStructuredDocument`、`semanticEmbeddingViews`、语义块结构）、`embedding.ts`（Worker 侧加载 ONNX 模型；设置 `models` 目录；启动/健康检查报告模型是否可用；批量嵌入限制与超时）、`indexService.ts`（写入/替换 chunks、版本比较、避免重复索引已完成源版本）、`searchService.ts`（查询向量化 + SQL：按 `workspace_id`、范围过滤、`embedding_model/version` 过滤、cosine 距离排序 + `pg_trgm` 标题/文本相似度融合、片段裁剪）、`reindex.ts`。
- 队列消费者（Worker）：`document.index`（输入 `{workspaceId,documentId,sourceVersion,artifactId}`）；`note.index`（输入 `{workspaceId,noteId,sourceVersion}`，可合并批量）。幂等键 `(workspace_id, document_id/note_id, source_version)`：同版本已有索引直接跳过；源版本变化先删除旧 chunks 再写入新 chunks（事务）。取消检查：每个嵌入批次前检查取消标记；失败按重试上限，标记索引状态 `failed` 并保留可读文档。
- 触发：Phase 5 解析成功后自动入队 `document.index`（或由 `document.parse` 完成后链式入队）；`POST /api/v1/documents/:id/reindex` 显式重建（幂等键，强制生成新版本）；笔记 delta 成功提交后对受影响笔记入队 `note.index`（去抖/批处理，不阻塞保存事务）；笔记删除/知识合并清理旧 chunks。
- 模型版本：嵌入模型名、版本、维度写入每行 chunk 及索引元数据；更换模型后旧向量不被新查询误用（查询过滤当前模型版本），重建任务按新模型重排；模型不可用时索引 Job 失败并给出安全错误，搜索返回 `503` 明确原因（可考虑 `llm_not_configured`? 使用 `internal_error`/明确业务错误码，需与契约对齐：默认返回 `503` 带安全 message）。
- 中文检索：语义向量为主，`pg_trgm` 覆盖标题/关键词字面匹配；不假设默认 `tsvector` 中文分词；查询文本长度上限与结果数上限（如 1–20）。

### 前端

- `src/host/web/retrieval.ts` 扩展资料宿主适配器：`searchDocuments`、`getDocumentStructure`、`reindexDocument`、`getIndexStatus`；`DocumentsView` 增加 Web 搜索面板与结果列表；保留既有分类/上传/详情流程。
- 资料阅读器 `LocalDocumentReader.tsx` 在 Web 目标从鉴权 structure/content API 加载页面/块，按搜索结果的 `locator`（页码、块/段落标识、字符偏移）定位并高亮；无法定位时回退到块文本预览。避免依赖 Electron 本地文件路径。
- 笔记搜索/RAG：现有 `ragService.ts` 的调用方（AI 上下文等）在 Web 目标通过宿主 `retrieval` 客户端访问；未迁移的 AI 功能不启用笔记 RAG UI。Phase 4 的 workflow 服务端可在需要时直接复用检索服务。
- 索引状态：文档列表/详情展示“未索引/索引中/已索引/索引失败”，提供重建按钮与进度；失败显示安全错误与重试。未迁移的论证图/知识抽取按钮隐藏。
- 能力白名单开放 `documents:search`、`documents:reindex`；资料 AI 产物视图仍隐藏。

### 数据库

新增迁移 `006_retrieval.sql`（依赖 Phase 1 已启用 `vector`、`pg_trgm`）：

- `document_chunks(workspace_id uuid not null, id uuid not null default gen_random_uuid(), document_id text not null, chunk_index int not null, text_content text not null, locator jsonb not null, embedding vector(384) not null, embedding_model text not null, embedding_version text not null, embedding_dim int not null, source_version text not null, created_at timestamptz not null default now(), primary key (workspace_id, id), unique (workspace_id, document_id, source_version, chunk_index))`；索引 `(workspace_id, document_id, source_version)`、`hnsw (embedding vector_cosine_ops)`（或按数据量使用 ivfflat/HNSW，默认 HNSW）、可选 `gin (to_tsvector...)` 不用于中文，改 `gin (text_content gin_trgm_ops)` 辅助关键词。
- `note_chunks(workspace_id uuid, id uuid, note_id text not null, chunk_index int not null, text_content text not null, locator jsonb, embedding vector(384) not null, embedding_model, embedding_version, embedding_dim, source_version text not null, created_at, primary key (workspace_id, id), unique (workspace_id, note_id, source_version, chunk_index))`；索引同上，FK 可指向 `notes(workspace_id,id)` 或应用层维护（软删除时清理）。
- 向量维度固定 384 与当前 MiniLM 模型一致；在 `packages/core` 记录常量并写入 chunk 元数据；未来更换维度需新增迁移并重建。所有表带 `workspace_id`，唯一约束含租户。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| POST | `/api/v1/rag/search` | 语义/关键词检索 | `{query, scope:'documents'|'notes'|'all', documentIds?, noteIds?, limit?}`；query 长度 1–2000；需 CSRF/Origin（或 GET？按 POST JSON） | `{results:[{kind,documentId?,noteId?,chunkId,text,snippet,score,locator,sourceVersion}]}` | 已认证（仅本人工作区） | 400/422、429 限流、503 索引/模型不可用 |
| GET | `/api/v1/documents/:id/structure` | 读取结构化内容 | `?page=`/可选块范围 | `{documentId,sourceVersion,schemaVersion,pages/blocks}`（不含其他工作区/路径） | 已认证（工作区校验） | 404、409 未解析/无产物 |
| GET | `/api/v1/documents/:id/chunks/:chunkId` | 读取精确片段（可选） | 无 | `{chunk:{text,locator,sourceVersion}}` | 已认证 | 404 |
| POST | `/api/v1/documents/:id/reindex` | 重建文档索引 | `Idempotency-Key`；需 CSRF；可选 `{force?:boolean}` | `202 {job}` | 已认证 | 404、409 已有进行中任务（或返回现有 Job）、429 |
| GET | `/api/v1/documents/:id/index-status` | 索引状态 | 无 | `{status,sourceVersion,embeddingModel,updatedAt,error?}` | 已认证 | 404 |
| POST | `/api/v1/notes/reindex` | 重建笔记索引（预留/运维） | `Idempotency-Key`；可选 `noteIds`/全量开关 | `{job}` | 已认证（仅本人工作区） | 404/429 |

注：笔记索引通常由 Phase 3 delta 保存触发后台作业，不要求前端显式调用；`/notes/reindex` 供恢复/重建场景。

### 权限

- 检索/结构/重建端点全部要求会话并从会话解析 `workspace_id`；所有向量查询、chunk 读取、索引写入均带 `workspace_id` 过滤与复合键；按 id 访问他人工件返回 404，不枚举。
- 上传的 sourceVersion 与 artifact 归属服务端校验；重建任务只能针对本人工作区的文档/笔记；Job 进度 SSE 复用 Phase 5 所有权校验。
- 搜索请求限流按用户执行，结果数量限制；查询日志不记录用户原文/资料正文（只记长度/耗时/结果数）。
- 管理员不绕过工作区过滤；前端不展示未迁移 AI 入口。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 分块 | `src/electron/rag/chunking.ts:4-59,183-255` | `SemanticChunk`、`chunkSemanticText`、`chunkStructuredDocument`、版本常量 | 迁入共享/服务端分块模块并记录分块版本 |
| 嵌入 | `src/electron/rag/embedding.ts:7-48`、`src/services/embeddingService.ts:18-30` | 模型目录设置、`generateEmbedding(s)`、余弦相似度 | Worker 侧 ONNX 嵌入实现，模型从 `models` 卷加载 |
| 结构化 | `src/electron/rag/structuredDocument.ts:36-100` | 文档结构/段落定位信息 | 解析产物与 `locator` 来源，供阅读器定位 |
| 片段 | `src/electron/rag/snippet.ts:1-19` | `buildSearchSnippet` | 搜索结果片段裁剪复用 |
| 笔记 RAG | `src/electron/noteRag.ts:28-124`、`src/services/ragService.ts:210-335` | 笔记索引/搜索、笔记上下文 | 服务端 `note_chunks` 与检索接口语义参考 |
| 资料客户端 | `src/services/documentRagClient.ts`、`src/components/DocumentsView.tsx`、`src/components/LocalDocumentReader.tsx` | 搜索/预览/阅读器调用入口 | 扩充 Web 宿主检索实现与 locator 定位渲染 |
| 队列/Worker | `docs/web-platform/spikes/README.md`、`docs/web-platform/threat-model.md` T8/T12 | ONNX/sharp 约束、模型卷、Worker 资源限制 | Worker 加载模型与并发/超时控制；模型缺失明确失败 |
| 存储 | `docs/web-platform/data-mapping.md` §6 | chunks/structured/embeddings 映射与可重建规则 | 表结构记录模型/版本/维度与源版本，支持重建 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 迁移 `006_retrieval.sql` 与向量/trgm 索引 | `apps/web-api/migrations/006_retrieval.sql` | pgvector 列/索引/唯一约束与租户过滤测试通过 |
| 2 | 迁移分块纯函数到共享核心并补充单测 | `packages/core/src/retrieval/chunking.ts`、`src/electron/rag/chunking.ts` | 桌面行为不变；结构化文档分块与 locator 稳定 |
| 3 | 实现 Worker ONNX 嵌入适配与模型可用性检查 | `apps/web-api/src/retrieval/embedding.ts`、`worker` 入口 | 模型卷存在时可批量嵌入；缺失时给出明确错误；不访问外网 |
| 4 | 实现 `document.index`/`note.index` 消费者与版本幂等 | `src/retrieval/indexService.ts`、`src/worker.ts` | 同源版本不重复写入；变化版本原子替换；取消/失败/重试正确 |
| 5 | 接入文档解析完成链式索引、reindex 与笔记 delta 触发 | `src/documents/*`、`src/notes/*`、`src/routes/retrieval.ts` | 解析完成自动入队；delta 后按需重索引；删除笔记清理 chunks |
| 6 | 实现 `POST /rag/search` 与 `GET /documents/:id/structure` | `src/retrieval/searchService.ts`、`src/routes/documents.ts` | 工作区隔离、分数/片段/locator/模型过滤正确；范围过滤与上限生效 |
| 7 | 实现 index-status 与 Job SSE 进度展示支持 | `src/routes/documents.ts`、`src/routes/jobs.ts` | 状态/错误/进度与重建作业一致 |
| 8 | 前端检索适配、资料工作台搜索与 locator 阅读定位 | `src/host/web/retrieval.ts`、`DocumentsView.tsx`、`LocalDocumentReader.tsx` | 浏览器可搜索资料并跳转高亮原文；重建按钮可用；桌面不变 |
| 9 | 隐藏未迁移资料 AI 入口、记录检索/索引审计日志 | 组件与路由 | Web 不显示论证图/知识抽取入口；日志不含正文与查询原文 |
| 10 | 检索质量/隔离/重建/浏览器 E2E 测试 | `apps/web-api/tests/`、`apps/web-e2e/` | 跨工作区不可见、重排后结果更新、无模型文件失败提示、E2E 通过 |

## 6. 验收标准与风险

### 验收标准

- [ ] `document_chunks`/`note_chunks` 表、pgvector 索引、模型/版本/维度/源版本字段符合设计；旧模型向量不会被新模型查询误用。
- [ ] 上传资料解析完成后可被 `POST /api/v1/rag/search` 检索，结果含片段、分数与可定位的 `locator`；结构接口与前端阅读器可按定位跳转。
- [ ] 文档重建与笔记索引正确触发，幂等、可取消、失败可重试；服务重启后任务可恢复或明确失败；取消后不再调用嵌入。
- [ ] 页面可完成搜索→结果浏览→定位原文→重建索引的完整流程；索引状态与错误提示清晰。
- [ ] 权限控制符合预期：跨工作区搜索/结构/chunk/索引任务均被拒且不枚举；管理员不能读取他人资料。
- [ ] 未提前实现 Phase 7+ 教材/学习闭环/导入功能；未迁移 AI 入口隐藏；Phase 1–5 与桌面构建未回归。
- [ ] 自动化集成测试（含 pgvector 真实 PG18 服务）、越权测试、无外网模型夹具测试与浏览器 E2E 通过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 模型文件未随仓库提供且运行环境不能访问外网 | 嵌入/检索失败 | 运维按文档预置 `models` Volume；Worker 启动/健康检查报告模型缺失；CI 用小型本地夹具/桩模型验证流程 |
| 向量维度固定为 384 限制未来换模型 | 迁移成本 | 表内记录模型/版本/维度，查询按当前模型过滤；换模型需新增迁移并重建，不在本阶段自动处理 |
| 中文全文检索效果与关键词覆盖 | 搜索质量不足 | 语义向量为主 + `pg_trgm` 字面辅助；不依赖默认 tsvector；记录评估样例，后续再优化 |
| Worker 并发嵌入导致内存/CPU 过高 | 容器不稳定 | 限制同时嵌入批次与并发 Job（信号量），Worker 镜像设置内存上限；超时/失败重试上限 |
| 资料论证图/实体图生成流水线在 Web 的归属 | 用户预期功能缺失 | 本阶段默认不生成新论证图，仅保留/读取导入产物；作为独立立项项记录，不在 UI 显示假入口 |
| 搜索接口日志泄露资料正文/查询 | 隐私风险 | 日志只记录查询长度/结果数/耗时/错误码，不写 query 与 chunk 文本；测试检查日志输出 |
