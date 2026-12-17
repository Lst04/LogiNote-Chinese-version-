# 《完整桌面目录导入器、工作区归档与索引重建》Phase 9 技术方案

## 1. 阶段目标

实现桌面数据单向导入 Web 的完整能力：运维通过 `docker compose run --rm` 执行只读挂载数据的 dry-run 报告与分批事务导入，覆盖笔记、个人状态、用户状态文件、资料原件与检索产物、教材/渐进产物、认知与学习状态，未知字段进入 `legacy` 不丢失，敏感文件（模型 Key、社区秘密、浏览器凭据）明确跳过，重复执行幂等并记录 `import_runs`；同时提供用户级完整工作区归档导出/恢复与 Blob 延迟回收维护子命令。完成后桌面数据可安全迁移到 Web 私有工作区并核对，适合一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- 导入 CLI：`import --source <dir> --user <email|id> [--workspace <id>] [--dry-run] [--report <path>] [--mode add|replace] [--yes]`；只读打开源目录，拒绝符号链接逃逸与路径穿越，源数据绝不修改。
- 共享导入框架：`import_runs` 表（来源指纹、目标工作区、模式、状态、报告、时间）；dry-run JSON 报告（schemaVersion、source fingerprint、blocking/warnings、summary 分类计数、unknownFields、plannedRows、samples、reuse/幂等信息）；退出码 0/2/1；正式导入分批事务、幂等重跑、`add`/`replace` 语义（已有数据工作区默认拒绝，必须显式模式）。
- 分域映射器：
  - 笔记：`vault/metadata.json` + `vault/notes/*.md` 按 id 合并正文，孤立 md/缺失正文/大小写冲突/损坏 JSON 进报告；保留 note id、拆分可分享/个人字段、未知字段入 `legacy`；写 `notes`/`note_user_states` 与 `knowledge_lifecycle`。
  - `user-state/` 22 个顶层 JSON 与子目录：按 `data-mapping.md` 分别写 `user_settings`（settings/profile/knowledge_lifecycle/resource_state/style_*/wordcloud）、`learning_episodes`/`learning_events`/`review_records`、`cognition_items`/`cognition_relations`、`generated_artifacts`（mastery_timeline、结构化/论证/实体图等）、`files` 与 artifacts（教材/渐进/H5P/场景包/交互图附件，仅校验哈希与结构，不执行 JS）；`llm.json` 仅报告供应商/模型名，不导入 Key；明确跳过 `vault-pending-snapshot.json`、`pending-note-index-cleanup.json`、`storage-config.json`、`resource-auth-containers.json`、`community-device.json`、`community-templates.json`、`community-references.json`、日志/缓存/临时文件、`models/`、`python/`。
  - 资料：`documents/` 原件流式写入 BlobStore（SHA-256 校验，保留 document id/原文件名/MIME/大小），`rag-index/manifest.json` 写 `documents`/`document_note_bindings`；损坏/校验和不符进报告；不修改源文件。
  - 检索产物：`chunks-*.json`/向量索引作为可重建派生数据默认不直接导入或仅记录模型版本，提交后按幂等队列入队 `document.index`/`note.index` 重建；`structured-*`、`knowledge*.json`、`entity-catalog.json`、论证/实体图等昂贵结果按 `generated_artifacts`（kind/schema_version）版本化保留。
  - 进行中任务：`textbook-jobs/`、`progressive-learning/`、Agent/巡检中作业等导入为“已中断/待确认”状态，不自动续跑、不触发模型调用；已完成内容按 artifact 保存。
- 用户级完整工作区归档：`export --user <email|id> [--output <path>]` 生成单归档（数据库逻辑导出该工作区表数据 + 文件清单 + Blob 文件 + 应用/迁移/schema 版本，绝不含模型 Key/环境秘密）；`restore --archive <path> --user ... [--mode ...]` 校验清单与哈希后写入空/目标工作区，明确拒绝不完整/损坏归档。
- 维护子命令：`gc --older-than <duration>` 延迟回收无引用 Blob；导入后校验工具（数量、正文哈希、链接/父链可反序列化、文件校验和、artifact 数量、敏感文件跳过、无 Key 泄露）。
- 导入/导出/维护命令的权限边界与集成测试（合成脱敏夹具）。

### 本阶段不实现

- 真实生产数据的正式切换、冻结桌面写入、用户/运维签收与升级回滚演练（Phase 10）。
- 直接导入旧向量作为权威索引或模型 Key；桌面代码/运行环境迁移；双向同步（PRD 明确不做）。
- 重新生成桌面尚未完成的论证图/教材任务（导入为中断状态；由用户在 Web 重新发起）。

### 前置依赖

- Phase 2–8 的全部领域表与 API/作业服务（notes、user_settings、documents/files、generated_artifacts、chunks、learning/cognition、JobService、reindex 队列、BlobStore）。
- 契约文档：`docs/web-platform/data-mapping.md`、`migration-dry-run.md`；现有桌面数据格式实现：`src/services/userStateService.ts:106`（`USER_STATE_FILES`）、`src/electron/vaultFsService.ts`、`src/services/noteJsonBackup.ts`、`src/electron/main.ts:656-757`、`src/electron/ragIndex.ts`、`src/electron/textbookStore.ts`、`src/electron/progressiveLearningStore.ts`。
- 参考运维命令模式：`apps/community-api/src/backup.ts`、`operator.ts`、`pgConnection.ts`。
- 需确认：真实桌面数据的未知字段/新格式需在实现前用脱敏副本跑 dry-run 补齐映射；默认未知字段保留在 `legacy`/原文件 artifact 并在报告列出。

## 3. 架构方案

### 后端

- 在 `apps/web-api/src/cli/` 增加 `import.ts`、`workspaceArchive.ts`、`gc.ts` 并在 `package.json` 提供脚本入口；容器经 `docker compose run --rm -v <desktop-copy>:/import:ro api node dist/src/cli/import.js ...` 执行（镜像含生产依赖；需要时挂载同 `files` 卷与 `DATABASE_URL`）。
- `src/import/` 模块：`source.ts`（只读遍历、路径规范化、拒绝 symlink/越界、计算文件列表+内容哈希生成 source fingerprint）、`report.ts`（dry-run 报告结构与计数）、`runner.ts`（先 dry-run 再分批事务；每批 100–500 条可配置，失败仅回滚当前批并记录错误；`import_runs` 幂等键 = `(workspace_id, source_fingerprint, mode)`，已成功默认拒绝或返回已有回执，`--force` 需显式确认）、`mappers/`（notes、userState、documents、ragArtifacts、learning、packages）。
- 映射与兼容：保留旧 note id/document id/认知 id/项目绑定；时间/日期原样保留；未知字段进 `notes.legacy` 或 artifact 原文件；个人字段仅写目标用户 `note_user_states`（v1 一个用户一个工作区）；所有写入按目标 `workspace_id`，绝不信任源目录中的 owner 字段。
- 安全跳过清单集中在 `src/import/safety.ts`：按 `data-mapping.md` §7 排除敏感与运行环境文件；报告只列供应商/模型名不列 Key；`llm.json`/`community-device.json` 等出现在 `skippedSensitive`；源目录只读打开，临时工作目录位于 `files` 卷；不执行源内任何脚本/JS/Python。
- 导入后重建：正式导入提交后，对可重建索引按 `(workspace_id, document_id/note_id, source_version)` 幂等入队 `document.index`/`note.index` 作业，不在导入事务中调用模型；若模型不可用，任务失败明确记录且不阻塞导入完成。
- 工作区归档：`export` 使用 pg 查询逐表导出目标工作区行（JSONL/JSON）+ 文件清单（sha256/大小/路径）+ Blob 拷贝 + manifest（schema/迁移版本、表计数、创建时间）；绝不查询/导出环境变量或 `.env`。`restore` 校验 manifest/哈希/目标为空或显式 replace，事务分批写入并恢复 Blob，保留 id 与版本（或按规则重建 version=1 并记录）。
- `gc`：扫描 BlobStore 中未被任何 `files`/`generated_artifacts` 引用的对象，仅删除超过宽限期的对象；支持 `--dry-run` 与审计输出。

### 前端

- 本阶段无新增业务页面；导入/导出/GC 均由运维 CLI 执行，不通过浏览器暴露管理接口。
- 用户可见的导出仍为笔记 JSON（Phase 3）；工作区归档由运维 CLI 在宿主机侧提供。前端 artifact/读取 API 已能读取导入产物，导入后的教材/认知/学习读模型页面直接展示导入数据。
- 导入中断任务在前端显示“已中断/待确认”状态，不提供自动继续按钮（可重新发起新生成任务）。

### 数据库

新增迁移 `009_import.sql`：

- `import_runs(id uuid pk, workspace_id uuid not null, user_id uuid not null, source_fingerprint text not null, mode text not null check in ('dry-run','add','replace'), status text not null check in ('running','succeeded','failed','cancelled'), report jsonb not null default '{}', created_at timestamptz not null default now(), finished_at timestamptz)`；索引 `(workspace_id, source_fingerprint, mode)`。
- 复用 Phase 2–8 表；需确认的补充字段/约束以扩展方式添加（如 `generated_artifacts` 的 `source`/`legacy` 元数据），不删除旧列；迁移遵循先扩展后收缩。
- 归档格式版本独立于 schema 版本，manifest 记录迁移版本与表计数，恢复时校验兼容范围。

### API / CLI

本阶段不新增浏览器 API；CLI 子命令与参数如下（错误消息不包含 Key/敏感文件内容）：

| 命令 | 用途 | 参数要点 | 输出/退出码 | 权限 |
|---|---|---|---|---|
| `import`（dry-run） | 读取只读副本并报告 | `--source`、`--user`、`--dry-run`、`--report` | JSON 报告；0 可导入无阻断，2 有警告，1 不可导入 | 运维（DB 凭据）；目标只能是 `--user` 所有工作区 |
| `import`（正式） | 分批事务导入 | `--source`、`--user`、`--mode add|replace`、`--report`、`--yes` | 写入 `import_runs` 与报告；已有数据默认拒绝 | 同上；源目录只读 |
| `export` | 用户工作区完整归档 | `--user`/`--workspace`、`--output` | 单归档 + manifest；不含 Key/环境秘密 | 运维；仅导出指定工作区 |
| `restore` | 恢复工作区归档 | `--archive`、`--user`/`--workspace`、`--mode` | 校验并恢复；目标需空或显式 replace | 运维 |
| `gc` | 延迟回收 Blob | `--older-than`、`--dry-run` | 删除/待删清单 | 运维 |

### 权限

- CLI 进程使用数据库应用角色凭据与 `files` 卷权限，由运维在受控宿主机执行；`--user`/`--workspace` 必须匹配归属（workspace owner），不允许跨用户写入；`docker compose run --rm` 不暴露额外端口。
- 源目录以只读挂载，实现拒绝符号链接与 `..` 路径；导入器不读取/不输出模型 Key 明文，报告跳过清单明确列出敏感文件；`import_runs.report` 与导出归档均不含 Key。
- 导入不修改桌面源数据；正式导入不自动启动生成模型任务（仅入队可重建本地索引）；管理员 API 不新增导入接口，避免通过浏览器触发批量导入。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 契约 | `docs/web-platform/data-mapping.md`、`migration-dry-run.md` | 路径→表映射、不导入清单、dry-run 报告结构、退出码/幂等 | 直接实现映射器、报告与安全跳过 |
| 笔记文件 | `src/services/vaultFsService.ts:22-52` | `VaultMetadataFile`、`notesMeta`、md 合并 | 导入器读取 metadata.json + notes/*.md 并保留 id |
| 用户状态 | `src/services/userStateService.ts:106-129,178-285` | `USER_STATE_FILES` 22 个文件与序列化结构 | 按映射表拆分到 user_settings/事件/认知/artifacts |
| 数据根 | `src/electron/main.ts:656-757` | 桌面数据根/`storage-config.json` 行为 | 明确不导入 `storage-config.json`，由 CLI `--source` 指定只读副本 |
| 备份/恢复 | `apps/community-api/src/backup.ts`、`operator.ts`、`pgConnection.ts` | pg_dump/pg_restore、隔离目标校验、运维 CLI 模式 | 参考实现工作区归档与维护命令结构 |
| 检索与资料 | `src/electron/ragIndex.ts`、`src/electron/documentParsers.ts`、`src/services/documentProjectBindings.ts` | rag-index/文档绑定格式 | 资料/绑定映射与可重建索引入队 |
| 教材/渐进 | `src/electron/textbookStore.ts`、`progressiveLearningStore.ts` | 子目录任务/课程文件格式 | 已完成产物→artifacts，进行中→已中断 |
| 模型配置 | `data-mapping.md` §4 `llm.json` 行 | 只报告供应商/模型名，不导入 Key | 安全跳过并输出不含 Key 的提示 |
| 笔记 JSON | `src/services/noteJsonBackup.ts`、`src/services/userStateService.ts` | 笔记校验/拆分规则 | 导入器复用共享校验与字段拆分逻辑 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 新增 `009_import.sql` 与 `import_runs` 仓储 | `apps/web-api/migrations/009_import.sql`、`src/import/repository.ts` | 幂等键/索引/状态约束符合设计；租户隔离 |
| 2 | 实现只读源遍历、指纹计算、路径安全与跳过清单 | `src/import/source.ts`、`src/import/safety.ts` | 拒绝 symlink/穿越；源文件 mtime/哈希不被修改；敏感文件进入跳过清单 |
| 3 | 实现 dry-run 报告与 CLI 参数/退出码 | `src/import/report.ts`、`src/cli/import.ts` | 报告字段/计数/unknownFields/plannedRows 符合契约；退出码 0/2/1 测试通过 |
| 4 | 实现笔记与个人状态/生命周期导入映射器 | `src/import/mappers/notes.ts` | 保留 id/正文/父子/未知 legacy；孤立 md/冲突/损坏进报告；可重复导入幂等 |
| 5 | 实现 user-state 文件映射器与敏感跳过 | `src/import/mappers/userState.ts` | settings/profile/风格/词云/事件/认知/artifact 分类正确；llm.json 不含 Key 输出 |
| 6 | 实现资料原件内容寻址导入、绑定与检索产物映射 | `src/import/mappers/documents.ts`、`ragArtifacts.ts` | SHA-256 校验、保留 document id/绑定；昂贵产物按 artifact 保存；索引入队幂等 |
| 7 | 实现教材/渐进/包产物与进行中任务中断状态映射 | `src/import/mappers/packages.ts` | 已完成内容可读；进行中任务标为已中断/待确认，不自动续跑；包不执行 JS |
| 8 | 实现正式导入分批事务、模式校验与 post-import 校验工具 | `src/import/runner.ts`、`src/cli/verify.ts` | `add/replace` 语义、默认拒绝覆盖、失败回滚当前批；核验清单自动化通过 |
| 9 | 实现工作区归档 export/restore 与 `gc` 维护子命令 | `src/cli/workspaceArchive.ts`、`src/cli/gc.ts` | 归档不含 Key/环境秘密；恢复校验/空目标/哈希一致；GC 只清理宽限期外无引用对象 |
| 10 | 合成脱敏夹具集成测试与运维文档 | `apps/web-api/tests/`、`docs/web-platform/` | 完整 dry-run→导入→校验→归档恢复流程测试通过；文档更新命令示例与限制 |

## 6. 验收标准与风险

### 验收标准

- [ ] `import_runs` 表与迁移符合设计；dry-run 不写入任何业务表，报告覆盖数量/哈希/冲突/未知字段/敏感跳过/预计行数。
- [ ] 笔记、个人状态、user-state 文件、资料、检索产物、教材/渐进产物、学习与认知状态的映射符合 `data-mapping.md`，旧 id/绑定/未知字段（`legacy`/artifact）保留正确。
- [ ] 源数据在导入全程不被修改；敏感文件（`llm.json` Key、社区秘密、认证容器、storage-config 等）被跳过且报告中不出现 Key 明文；包内 JS 不被执行。
- [ ] 正式导入 `add`/`replace`、默认拒绝覆盖、幂等重跑、分批事务失败回滚与进度报告符合预期；导入后计数/哈希/反序列化校验通过。
- [ ] 进行中任务导入为“已中断/待确认”，不自动续跑、不调用模型；可重建索引按幂等任务入队且不阻塞导入。
- [ ] 工作区归档导出/恢复不含任何模型 Key/环境秘密，校验哈希与隔离目标；`gc --dry-run` 与实际清理符合宽限期与引用规则。
- [ ] 未提前实现 Phase 10 的正式切换/演练签收；Phase 1–8 功能、桌面源数据与桌面构建未回归。
- [ ] 自动化集成测试（合成/脱敏夹具）覆盖 dry-run、正式导入、归档恢复、越权目标与安全跳过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| 真实桌面数据存在映射表未覆盖的字段/格式 | 导入丢失或失败 | 实现前用脱敏副本跑 dry-run；未知字段入 `legacy`/原文件 artifact 并在报告列出；先补 `data-mapping.md` 再实现对应映射 |
| 大批量导入事务/内存压力 | 导入慢或 OOM | 分批事务、流式复制原件/大文件、报告分批输出；失败只回滚当前批并可从断点重跑 |
| 导入过程中产生重复数据或覆盖 Web 新数据 | 数据污染 | `import_runs` 来源指纹+工作区+模式幂等；已有数据默认拒绝；`replace` 显式 `--yes` 并只覆盖目标集合 |
| 向量/索引旧模型版本不可用 | 检索结果错误 | 不把旧向量当权威；提交后按当前模型重建索引并记录模型版本；重建失败可重试 |
| 工作区归档遗漏关联表或包含敏感数据 | 恢复不完整/泄露 | 归档 export 按表清单逐表核对并列出计数；显式排除 env/Key；恢复后执行校验清单；演练覆盖 |
| CLI 权限过大或源目录被写 | 数据安全风险 | 只读挂载、路径规范化、拒绝 symlink/越界；CLI 不放浏览器接口；运维文档明确执行账号与目录权限 |
