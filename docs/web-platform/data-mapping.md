# 桌面数据 → Web 存储映射表（阶段 0）

> 状态：阶段 0 契约设计；Phase 9 导入器按本表实现，差异已回写（见 §9）。基于当前桌面端代码（`src/electron`、`src/services/userStateService.ts`、`src/services/vaultFsService.ts`、`src/services/noteJsonBackup.ts`）整理；具体字段在迁移 dry-run 时逐项核对。
>
> 新架构约束：所有租户表带 `workspace_id`；保留旧 note id / document id；文件原件内容寻址（SHA-256）；向量与派生索引记录嵌入模型/版本，可重建；未知字段保留在 JSONB 的 `legacy` 区，不静默丢弃；**不导入任何模型 Key、社区设备秘密、Electron Cookie/localStorage/IndexedDB**。

## 1. 数据根目录

桌面默认数据根是 Electron `userData`，可通过 `~/.logi-note/storage-config.json` 改到自定义路径（见 `src/electron/main.ts:656-757`）。Web 端废弃该机制，改为 Compose Volume 挂载（`files`、`pgdata`）。

## 2. 笔记（`vault/`）

| 桌面路径 | 内容 | Web 存储 | 规则 |
|---|---|---|---|
| `vault/metadata.json` | `VaultMetadataFile { version, notesMeta: Record<id, NoteMeta> }`，只含可分享白名单字段（`SHARABLE_NOTE_FIELDS`），无 `content` | `notes` 表 | 保留旧 note id；拆分高频列与 JSONB |
| `vault/notes/{noteId}.md` | 笔记正文 Markdown | `notes.content`（text） | 正文校验后入库；与 metadata 按 id 合并；孤立 md 记入导入报告 |
| `vault/scene-skills/` | 场景 Skill 包 | `files`（内容寻址）+ `generated_artifacts`（kind=`scene_skill`） | 阶段 6 能力；原包保留，不作为普通文本索引 |

### `notes` 表字段

主键 `(workspace_id, id)`；`id` 为桌面旧 note id（text，保留大小写，唯一性约束按现有 id 规范化规则处理）。

| 列 | 来源 | 备注 |
|---|---|---|
| `workspace_id` | 导入目标工作区 | 所有查询与唯一约束必须包含 |
| `id` | `NoteItem.id` | 保留旧 id |
| `title` | `NoteItem.title` | 索引列 |
| `content` | `vault/notes/{id}.md` | 正文全文 |
| `note_type` | `NoteItem.noteType` | `'project' \| 'knowledge'` |
| `parent_id` | `NoteItem.parentId` | 可空；父子关系仍由应用校验 |
| `created_at` / `updated_at` | `NoteItem.createdAt` / `updatedAt` | 保留原时间语义（ISO 字符串） |
| `version` | 新服务端生成 | 每次成功写入递增，用于 409 冲突（ADR-0007） |
| `deleted_at` | 服务端 | 软删除（delta 的 `removed` 写入） |
| `schema_version` | 服务端 | 当前 `data` 结构版本 |
| `data` | `NoteItem` 其余可分享字段 | 见下表 |
| `legacy` | 未知旧字段 | 导入时原样保留，后续写入不丢失 |

`data` 中保留的可分享字段（来自 `SHARABLE_NOTE_FIELDS`，除已提升为列的字段）：`generatedContentBlocks`、`textbook`、`projectRole`、`tags`、`aliases`、`links`、`backlinks`、`dueDates`、`planMeta`、`planOutcome`、`resources`、`referenceSources`、`argumentDocs`。

## 3. 个人笔记状态（`USER_STATE_FIELDS`）

桌面把每篇笔记的个人字段存在 `user-state/user-state.json`（`noteStates`），可分享内容之外的字段白名单见 `USER_STATE_FIELDS`：
`communityImport`、`dsrState`、`flowSummary`、`learningReviewRecords`、`learningContentMigration`、`textbookReadingState`、`questions`、`lastReferencedAt`、`aiAnalyzedAt`、`pinned`、`isFavorite`、`color`、`progressiveProgress`（阶段 7，Web 渐进课程阅读进度，桌面忽略）；阶段 8 新增 `style_raw`/`style_snapshot`/`style_trend`/`wordcloud` 聚合 kind（表 `user_settings`，桌面 `style-*.json`/`style-wordcloud.json` 映射）与 `mastery_timeline`（`generated_artifacts`）；学习事件/复习记录/认知行见 `learning_episodes`/`review_records`/`learning_events`/`cognition_items`/`cognition_relations`（迁移 009）；另有 `argumentFlowStructures`（从 `argumentDocs.flowStructure` 派生的私人复盘结构）。

Web 目标：`note_user_states (workspace_id, note_id, user_id, data jsonb, version, updated_at)`，随 `GET /api/v1/notes` 合并回 `NoteItem`，带 `version` 做条件更新（ADR-0008）。v1 中 `user_id` 即工作区所有者。

## 4. `user-state/` 顶层 JSON 文件

文件常量见 `src/services/userStateService.ts:106-129`（`USER_STATE_FILES`）。按 ADR-0008 三类落库：

| 桌面文件 | 桌面内容 | Web 存储 | 类别 / 处理 |
|---|---|---|---|
| `profile.json` | `ProfileStateFile`（`{version, profile, conceptAliasMap}`） | `user_settings` kind=`profile`，JSONB + `version` | 导入器取 `{profile, conceptAliasMap}`（不是整文件）；聚合，409 条件更新 |
| `settings.json` | `{version, appSettings: VaultSettings}` | `user_settings` kind=`settings`，JSONB + `version` | 导入器取 `appSettings`（不是整文件）；Web 端剥离 `localOnly`/`enableEncryption`/`encryptionPassword`/`cloudSyncEnabled`（Q27） |
| `llm.json` | `LlmSettings`（桌面文件为 `{version, settings:{providers, defaultProviderId, workflowBinding}}`）：供应商、baseURL、**明文 API Key**、模型、工作流绑定 | **不导入** | Key 不入库；迁移报告只列供应商/模型名称（`summary.llmProviders`/`llmModels`），由运维改写 `.env` 并轮换 Key；Web 只保留白名单内默认模型偏好（`user_settings` kind=`llm_preference`） |
| `mastery-timeline.json` | 掌握度时间线 | `generated_artifacts` kind=`mastery_timeline`（可重算） | 保留导入快照；后续由事件重算/增量维护 |
| `learning-episodes.json` | 学习事件（含稳定 id） | `learning_episodes`（append-only） | 事件追加，事件 id 幂等 |
| `flow-review-statistics.json` | 复盘统计（`{version:1, events:[]}`） | 事件表（append-only，按 `events` 逐条或聚合保留原文件作 artifact） | 事件追加优先；未知结构进 `legacy` |
| `style-raw-analysis.json` / `style-snapshot.json` / `style-trend.json` / `style-wordcloud.json` | 风格分析/画像/词云 | `user_settings` kind=`style_raw` / `style_snapshot` / `style_trend` / `wordcloud`，JSONB + `version` | 聚合；属于可重算派生但保留导入结果 |
| `personal-cognition.json` | 个人认知库（含 revision） | `cognition_items` / `cognition_relations` | 阶段 5；保留条目 id 与关系 |
| `personal-cognition-vectors.json` | 认知向量索引 | 派生索引表/可重建 | 按新嵌入模型重建，不作为权威数据 |
| `resource-state.json` | 资源状态 | `user_settings` kind=`resource_state`，JSONB + `version` | 阶段 3 聚合 |
| `knowledge-lifecycle.json` | 知识生命周期状态 | `user_settings` kind=`knowledge_lifecycle`，JSONB + `version` | 阶段 1 导入保留 |
| `agent-sessions.json` / `agent-tasks.json` / `agent-audit.json` / `agent-checkpoints.json` / `agent-operations.json` / `agent-workflow-drafts.json` | Agent 会话/任务/审计/检查点/操作/草稿 | Phase 9 暂不建 `agent_*` 表：原文件整体保留为 `generated_artifacts`（kind=`agent_sessions`/`agent_tasks`/…，含 source_label） | 进行中任务视为「已中断/待确认」，**不自动续跑**（防重复模型费用）；Web 侧重新发起时再迁移为结构化表 |
| `scene-interaction-audit.json` / `scene-assembly-audit.json` | 场景交互/装配审计 | `generated_artifacts`（kind=`scene_interaction_audit`/`scene_assembly_audit`） | 场景能力后置；原文件保留为 artifact |
| `vault-pending-snapshot.json` | 桌面崩溃恢复日志 | **不导入** | 桌面事务日志，非用户数据 |
| `pending-note-index-cleanup.json` | 桌面索引清理日志 | **不导入** | 桌面维护日志 |
| `storage-config.json`（位于 `~/.logi-note/`） | 自定义数据根配置 | **废弃** | 由 Compose Volume 取代 |
| `resource-auth-containers.json` | 资源浏览器认证容器 | **不导入** | Electron session 凭据；资源浏览器 v1 不做 |
| `community-device.json` / `community-templates.json` / `community-references.json` | 社区设备秘密/模板/引用 | **不导入** | 社区独立平台；新 Web 端需重新连接 |
| `cognition-materials/flow-review-arguments.json` | 认知材料索引 | `generated_artifacts` / 阶段 5 材料表 | 保留原始内容 |
| `scene-interaction-packs/`（数据根下） | 已安装场景包 | `files` + `generated_artifacts`（kind=`scene_pack`） | 阶段 6；校验哈希，不执行包内 JS |

### 4.1 未在 `USER_STATE_FILES` 常量中的文件

- `user-state/user-state.json`（`noteStates`，key = noteId）虽不在 `USER_STATE_FILES` 映射内，但**是**个人笔记状态的主来源：Phase 9 导入器把每个 noteId 的状态合并进 `note_user_states`（未知/未验证字段原样保留，校验失败的整行包在 `payload.legacy`/`note_user_states.data.__legacy`）；没有对应 metadata 笔记的状态记入报告（`orphan_note_states`）。
- 其他未识别顶层 JSON：原样保留为 `generated_artifacts`（kind=`imported_user_state`）并在报告 `unknownFields.userState` 列出，不静默丢弃。

## 5. `user-state/` 子目录与包

| 桌面路径 | 内容 | Web 存储 | 规则 |
|---|---|---|---|
| `user-state/textbook-jobs/` | 教材任务（`job.json`、`course.json`、章节等） | 已发布（`stage=published`）：`textbook` + `textbook_chapter` artifacts（客户端可读）+ 笔记 `data.textbook` 桌面兼容引用；进行中：`textbook_imported_job_interrupted` 证据 artifact + jobs 记录 | 已完成内容可读（`GET /generated-artifacts?kind=textbook`、`GET /progressive/courses/:projectNoteId`）；进行中任务导入为「已中断/待确认」，不自动续跑 |
| `user-state/progressive-learning/`、`progressive-derived/`、`learning-preparation/` | 渐进学习状态/派生队列/准备任务 | `generated_artifacts`（`progressive_course`/`progressive_page`/`learning_preparation`/`progressive_state_file`）+ `jobs`（阶段 4） | `course.json.generation.status=ready` 视为完成（`progressive_course`：`payload.pages[].artifactId` 指向同目录 `pages/*.json` 的 `progressive_page`，页面 payload 用 `content` 呈现正文，`note_id` 来自 `course.json.projectNoteId`），其余（`prepared`/`generating`/`failed`/`interrupted`）为 `progressive_course_interrupted` 且报告为已中断；派生队列只作 Blob 存档，可重建 |
| `user-state/h5p/`、数据根 `h5p/packages/` | H5P 进度与包文件 | `files`（原包，内容寻址）+ `generated_artifacts`（kind=`h5p_content`，小 JSON 内联、归档为 Blob） | 包校验哈希；沙箱在浏览器，不在服务端执行 |
| 交互图附件（`interactiveFigureStore`） | 交互图 HTML/资产 | `files` + `generated_artifacts` | 阶段 4/6 独立源 sandbox iframe 后再开 |

## 6. 资料与检索

| 桌面路径 | 内容 | Web 存储 | 规则 |
|---|---|---|---|
| `documents/` 原件 | 上传原文件（PDF/DOCX/PPTX/TXT 等） | `files`（SHA-256 内容寻址，BlobStore）+ `documents` 元数据 | 保留 document id、原文件名、MIME、大小、所有者；校验和不变 |
| `rag-index/manifest.json` | 资料清单/分类/解析状态 | `documents` + `document_note_bindings` | 保留项目绑定；解析状态如未完成则标记待重建 |
| `rag-index/chunks-{docId}.json` | 分块 | `document_chunks`（含 `locator jsonb`、向量、嵌入模型/版本、源版本） | 可重新分块/向量化；旧向量记录模型版本 |
| `rag-index/structured-{docId}.json` | 结构化正文（可能含人工审阅/昂贵结果） | `generated_artifacts` kind=`structured_document`，带 `schema_version` | **保留版本化存档，不静默丢弃** |
| `rag-index/knowledge*.json`、`entity-catalog.json`、`knowledge-settings.json` | 知识抽取/实体目录/设置 | `generated_artifacts`（kind 按内容）+ 派生索引 | 结果保留；索引可重建 |
| `rag-index/argument-v5*`、`document-graph*`、`flow-review-arguments.json` | 论证图/实体图/论证证据 | `generated_artifacts`（带版本）+ 阶段 5/6 表 | 结果保留；关联 note id/项目绑定 |
| `note-embeddings.json` | 笔记向量索引 | 派生索引表（`note_chunks` / embeddings） | 记录嵌入模型与维度，Worker 按新模型重排；不把旧向量当权威 |
| `textbook-reference-embeddings.json` | 教材引用向量 | 派生索引表 | 同上，可重建 |
| `rag-index/` 其余网页快照/解析中间件 | 抓取快照与中间产物 | `generated_artifacts` 或重建 | 逐项在 dry-run 报告列出；未知类型进 `legacy`/原样归档 |

## 7. 明确不迁移 / 不导入

- `llm.json` 中的 API Key、`safeStorage` 社区设备秘密、`resource-auth-containers.json`、Electron `session` Cookie。
- Electron `localStorage` / `IndexedDB`（`LogiNoteVaultDB`）、浏览器回退数据、缓存、日志、临时文件（`.tmp-*`、`vault-pending-snapshot.json` 等）。
- `models/`、`python/`、STT/SymPy 运行环境、`node_modules/`：由 Worker 镜像/Volume 提供，不属于用户数据。
- `VaultSettings.enableEncryption`、`cloudSyncEnabled`、`localOnly`：Web 端不显示、不持久化（Q27）。

## 8. 通用规则

1. **只读源数据**：导入器只读桌面数据目录副本，源数据永不改写（ADR-0001）。
2. **保留标识**：note id、document id、资料项目绑定、认知条目 id 原样保留；保留 `(workspace_id, id)` 组合键。
3. **未知字段**：任何未识别字段保留到目标行的 `data.legacy`（或 `generated_artifacts` 原文件），并在 dry-run 报告中计数。
4. **版本/幂等**：批量导入按 `import_runs` 记录来源指纹与幂等键；重复执行不重复写入（`migration-dry-run.md`）。
5. **派生索引**：向量/分块/摘要类数据可重建，但必须记录嵌入模型名/版本/维度；结构化正文、论证/实体图、教材/课程、场景包等昂贵或人工审阅结果按 `generated_artifacts` 版本化保留。
6. **进行中任务**：教材/渐进学习/Agent 的未完成任务导入为已中断/待确认状态，不自动继续调用模型。

## 9. Phase 9 导入器实现差异（已回写）

- 楔入的 `user-state.json` 个人状态按上表 §4.1 处理；笔记正文/元数据以 `vault/notes/*.md` 的 SHA-256 为准，导入后 `verify` 逐篇比对。
- 资料原件按桌面命名 `<documents>/<docId><extension>` 匹配 manifest `id`；无服务端解析器的桌面格式不伪造 `documents` 行，原件保存为 `generated_artifacts`（kind=`desktop_document_original`）并在报告 `documents.unsupported` 记数。
- **解析种子**：若桌面有可用 `rag-index/structured-<docId>.json`（`schemaVersion=1` + `normalizedText` + `blocks`），导入器按 document sha256 写入 `structured_document` artifact（`document.index` 读取的键）并把资料标为 `parsed`，不调用解析；否则入队 `document.parse`（成功后链式 `document.index`），导入的 PDF/DOCX/PPTX/TXT/MD 才能进入检索。文档不再停留 `queued`。
- **Chromium/Electron 存储**：`Local Storage/`、`IndexedDB/`、`Cache/`、`Code Cache/`、`GPUCache/`、`Session Storage/`、`Service Worker/`、`Cookies` 等目录/文件按大小写不敏感整目录跳过并计入 `skippedSensitive`；这些目录不参与源指纹（浏览器缓存变化不会破坏幂等重跑），目录内的符号链接也不会中断导入。
- rag 产物按当前桌面文件命名保留：`structured-*`、`knowledge-settings`、`knowledge-job-*`、`knowledge-<shard>`、`entity-catalog`、`argument-graph`/`argument-graph-v5`/`argument-rebuild`/`entity-graph`/`argument-response-v5`、`flow-review-arguments`；`chunks-*`、`argument-graph-v5-*.archive-*`、`note-embeddings.json`、`textbook-reference-embeddings.json` 只记入 `ragIndex.rebuildable` 并由 `document.index`/`note.index` 重建。
- 教材任务按 `stage`：`published` 完成，其余（`prepared`/`context`/`materials`/`blueprint`/`chapters`/`validating`/`publishing`/`failed`/`cancelled`）导入为 `textbook_imported_job_interrupted` 并报告为已中断。
- `personal-cognition.json` 的 `records[].revisions` 长度作为 `cognition_items.revision`；`links` 映射 `cognition_relations`（`source.recordId`/`target.recordId`，端点缺失的关系跳过）。完整原记录保留在 `payload.legacy`。**`withdrawn`（已撤回）记录不导入为当前认知**，指向撤回记录的关系一并丢弃（历史仍在原文件 artifact/报告中）。
- `flow-review-statistics.json` 的 `events` 逐条进 `learning_events`（kind=`flow_statistics`，id 取 `id`/`episodeId`），`snapshots` 保留整文件为 `flow_review_statistics` artifact。

- **artifact 确定性 id**：已发布教材/课程的章节、书籍、课程页 artifact 使用确定性 uuid = `sha256("loginote-import:<workspaceId>:<源路径>:<角色>:<内容哈希>")` 截断。因为 `generated_artifacts.id` 是全局主键，id 必须带目标工作区盐：**同一份桌面副本导入两个用户的工作区不会再冲突**。内容哈希使源文件变更产生新 id（新版本），同工作区 `replace` 更新变更内容不会与旧行重名；自然键 `(workspace, kind, document_id, source_version)` 仍保证相同内容重跑幂等。批次内先写 artifacts 再写 `notes.data.textbook` 回写；若后续批次失败，按已文档化的“每批原子”语义，该回写可能已提交（重跑 `add` 会跳过已存在 artifact，`replace` 会重建回写）。
