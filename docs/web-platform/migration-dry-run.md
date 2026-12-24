# 桌面数据导入器与 dry-run 设计（阶段 0）

> 状态：阶段 0 契约设计；Phase 9 已实现（`apps/web-api/src/cli/import.ts`、`src/import/*`、迁移 `010_import.sql`），实现补充见 §7。首个可部署里程碑（阶段 1–2）仍提供服务端笔记 JSON 导入/恢复（见 `api-contracts.md` §4.5）。
> 原则：只读源数据、先 dry-run 后写入、幂等、可审计、未知字段不丢弃、进行中任务不自动续跑、**不导入任何模型 Key/社区秘密/浏览器凭据**（ADR-0001、data-mapping.md）。

## 1. 命令形态（阶段 3+ 实现，阶段 0 定契约）

通过 `apps/web-api` 的一次性入口/子命令执行（`docker compose run --rm`，只读挂载桌面数据目录副本）：

```bash
# Dry-run：不写业务表，只读取副本并输出报告
docker compose run --rm --volume /path/to/desktop-copy:/import:ro api \
  import --source /import --user admin@example.com --dry-run --report /tmp/import-report.json

# 正式导入（新工作区）；已有工作区必须显式选择 add/replace
docker compose run --rm --volume /path/to/desktop-copy:/import:ro api \
  import --source /import --user admin@example.com --mode add --yes
```

- `--source` 必须是只读挂载的副本；导入器**不修改源目录**（只读打开/仅创建临时工作目录）。
- `--user <email>` 指定目标账号（其私有工作区）；v1 不导入到他人工作区；也可 `--workspace <id>`（须校验归属/管理员操作）。
- 已有数据的工作区再次导入必须显式 `--mode add`（只新增，跳过已存在 id）或 `--mode replace`（仅显式指定时覆盖）；默认拒绝并提示，不自动覆盖 Web 新数据。
- `--report <path>` 输出 JSON；stdout 同时给可读摘要；`--dry-run` 退出码：0=可导入且无阻断错误，2=有警告（如未知字段/部分文件跳过），1=不可导入（源目录无效/版本不认识/权限错误）。

## 2. 安全检查

- 拒绝符号链接逃逸/路径穿越/`..`；对每个文件校验是副本内普通文件；跳过 `node_modules`、日志、缓存、临时文件、`.tmp-*`、`vault-pending-snapshot.json` 等事务日志。
- 不执行包内 JS/Python；场景包/H5P 包只校验结构与哈希；原件只做校验和与复制。
- **显式跳过并报告**：`llm.json`（只列供应商/模型名，不含 Key）、`community-device.json`、`community-templates.json`、`community-references.json`、`resource-auth-containers.json`、`storage-config.json`、Electron Cookie/localStorage/IndexedDB、`models/`、`python/`。
- 请求体/单文件大小限制沿用 `LOGINOTE_MAX_UPLOAD_BYTES` 与工作区配额校验；大文件流式复制到内容寻址存储。
- 导入过程中不进模型调用、不启动解析/生成任务：进行中的教材/渐进学习/Agent 任务导入为「已中断/待确认」，不自动续跑（防重复模型费用）。

## 3. Dry-run 报告结构（JSON）

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-17T00:00:00Z",
  "source": { "root": "/import", "fingerprint": "<sha256(file-list+sizes+content-hashes)>", "appVersionHint": "1.1.2" },
  "target": { "userId": "…", "workspaceId": "…", "mode": "dry-run" },
  "blocking": [],
  "warnings": [],
  "summary": {
    "notes": { "total": 0, "byType": { "project": 0, "knowledge": 0 }, "orphanMarkdown": 0, "idCollisions": 0 },
    "noteUserStates": { "total": 0, "unmappedFields": 0 },
    "userStateFiles": [ { "file": "settings.json", "action": "import|merge|skip|truncate|interrupted", "reason": "…" } ],
    "documents": { "count": 0, "totalBytes": 0, "hashMismatch": 0 },
    "ragIndex": { "rebuildable": 0, "preservedArtifacts": 0, "unknownFiles": 0 },
    "packages": { "sceneSkills": 0, "scenePacks": 0, "h5p": 0, "interactiveFigures": 0 },
    "jobs": { "interrupted": 0 },
    "skippedSensitive": [ "llm.json", "community-device.json", "resource-auth-containers.json" ]
  },
  "unknownFields": { "note": ["…"], "userState": ["…"] },
  "plannedRows": { "notes": 0, "note_user_states": 0, "documents": 0, "generated_artifacts": 0, "import_runs": 1 },
  "samples": { "notes": ["id"], "documents": ["id"] },
  "reuse": { "existingImportRunId": null, "idempotent": false }
}
```

报告必须回答：

- 每类数据的数量、校验和核对结果、冲突（重复 note id、大小写冲突、孤立 md、缺失正文、损坏 JSON）。
- 未知/未识别字段清单与保留位置（`notes.data.legacy`、`user_settings.value.legacy`、`generated_artifacts` 原文件）。
- 哪些索引/向量可重建（记录嵌入模型名/版本/维度），哪些结构化正文/论证图/实体图/教材/课程按 `generated_artifacts` 版本化保留。
- 哪些内容被明确跳过（敏感/秘密/临时/运行环境）。
- 预计写入表与行数；是否需要新工作区；是否会覆盖已有数据（dry-run 绝不写入）。

## 4. 正式导入（Phase 9）

1. 生成/复用 `import_runs` 记录：`id`、`source_fingerprint`、`target_workspace_id`、`mode`、`status`、`report`（JSONB）、`created_at`/`finished_at`。
2. **幂等**：同一 `source_fingerprint` + 目标工作区 + 模式已有成功记录时不再写业务表，返回已有回执（或指定 `--force` 需显式确认）；每篇笔记/文档/事件使用源 id/稳定事件 id 作为幂等键。
3. 分批事务：每批写入 `notes`/`note_user_states`/`documents`/`files`/`generated_artifacts`，保留旧 id 与父子/链接/项目绑定；失败回滚当前批并记录错误，不产生半写状态；`replace` 仅覆盖显式目标。
4. 重建队列：对可重建的向量/分块/摘要创建 Job（幂等、受限并发），不在导入事务中调用模型。
5. 导入完成写 `finished_at` 与最终报告；不修改源目录。

## 5. 导入后校验（阶段 0 抽取样例 / 阶段 7 全量）

- 数量：notes、notes 状态、documents、生成物与 dry-run 报告一致（逐表计数）。
- 正文：抽样比较 `vault/notes/*.md` 与 `notes.content` 的 SHA-256；标题/父子/链接可反序列化。
- 资料原件：每个 `files` 的 SHA-256 与源一致；document 绑定与 id 一致；抽样检索命中可定位原文。
- 生成物：结构化正文/论证图/教材章节/场景包数量与抽样哈希一致；包哈希一致。
- 状态：个人状态合并回 `NoteItem` 与桌面 `loadVault` 抽样一致；进行中任务均为「已中断/待确认」。
- 安全：导入结果与 `import_runs.report` 中不含任何 Key/秘密；敏感文件出现在跳过清单。

## 6. 阶段 0 验收门槛

- 在一份合成/脱敏桌面数据副本上跑通（或能演示）dry-run，输出上述结构报告；**不改动现有桌面数据**。
- 记录未知字段、无法映射文件清单；若发现映射表未覆盖的内容，先补充 `data-mapping.md` 再进入阶段 3 实现。
- 阶段 1–2 只需交付笔记 JSON 导入/恢复（`api-contracts.md` §4.5），不阻塞首个里程碑。

## 7. Phase 9 实现补充

- **入口与参数**：`node dist/src/cli/import.js`（容器）或 `npm run import`（开发）；子命令写法 `import` 也可省略。参数 `--source`、`--user`、`--workspace`、`--dry-run`、`--report`、`--mode add|replace`、`--yes`、`--force`、`--batch-size 1–2000`（默认 250）。
- **退出码**：按 `reportExitCode`：有 `blocking` → 1；否则有 `warnings` → 2；否则 0。dry-run 用该值；正式导入成功固定 0（警告只进报告与 `import_runs.report`）。用法错误（缺参数、未知参数、`--report` 写入源目录、缺 `--yes`）返回 1 且不打开数据库写入。
- **`import_runs` 与 dry-run**：dry-run **不写** `import_runs`（也不写任何业务表）；正式导入先插入 `status='running'`，成功后 `succeeded` 并写最终报告（含 `applied` 行数），失败时 `failed` 并写安全错误文本。报告的 `reuse.existingImportRunId` 在正式导入成功后指向本次 run。
- **源指纹**：`sha256(relative + size + sha256(content))` 覆盖全部**可导入**文件；敏感/运行环境文件（llm.json/community-*/auth/storage-config/transaction logs/models/python/node_modules/logs/cache/tmp/向量索引）**排除在指纹外**（轮换模型 Key 不会触发全量重导）。文件在扫描时只哈希一次，后续映射器复用该哈希；源目录只读打开，报告禁止写入源目录。
- **幂等与覆盖**：同 `(workspace_id, fingerprint, mode)` 已有 `succeeded` 记录时直接返回回执（`--force` 才重跑）；`add` 只插入缺失 id（墓碑 id 视为已存在）、已有聚合/生成物/事件 `ON CONFLICT DO NOTHING` 并计入 `skipped_existing`；`replace` 覆盖计划中的显式 id（笔记/资料/聚合/认知）并保留未知字段于 `legacy`。已有数据的工作区必须显式 `--mode` 且传 `--yes`；`--force` 可跳过该确认（运维显式操作）。
- **进度/失败**：分批事务，`applyImportPlan` 每批内全部写入或整批回滚；批大小由 `--batch-size` 控制（默认 250，上限 2000）。失败后可从已写入 id 继续重跑（`add` 幂等跳过），`import_runs` 保留失败记录。
- **重建/解析队列**：提交后按 `import:<id>` singletonKey 入队：有桌面结构化产物的资料直接 `document.index`（按 document sha256 读写 `structured_document`）；没有的先 `document.parse`（成功后 worker 链式 `document.index`）；笔记 `note.index`（幂等、上限 10,000 个/类）。由 worker 按当前嵌入模型重建；导入路径不调用模型/解析；入队失败计数并记录在 `import_runs.report.applied`，不阻塞导入。
- **发布产物回写**：已发布的桌面教材写入客户端可读的 `textbook`/`textbook_chapter` artifacts 并在 `notes.data.textbook` 写桌面兼容清单；渐进课程写入 `payload.pages[].artifactId` 与 `note_id`，`GET /progressive/courses/:projectNoteId` 可直接返回。进行中任务只保留中断证据 artifact，不写入教材正文。
- **artifact 确定性 id**：教材/课程产物 id = `sha256("loginote-import:<workspaceId>:<源路径>:<角色>:<内容哈希>")` 截断为 uuid；`generated_artifacts.id` 是全局主键，故工作区盐必需（跨用户导入同一副本不冲突），内容哈希使变更内容产生新版本 id（`replace` 不与旧行重名）。自然键 `(workspace, kind, document_id, source_version)` 保证相同内容重跑幂等；已存在同内容时复用既有行。
- **`add` vs `replace` 的认知语义**：`add` 对已存在的认知条目不更新（Web 端已编辑的信念不会被桌面快照覆盖，软删除行也不会被复活），`replace` 才覆盖并把 `revision` 递增到已存值 +1；学习事件/复习记录始终 `ON CONFLICT DO NOTHING`。
- **报告补充字段**：`summary.documents.unsupported`（无服务端解析器的桌面格式，原件保留为 artifact）、`summary.documents.bindings`、`summary.noteUserStates.invalidRows`/`withPersonalState`、`summary.notes.orphanStateRows`、`summary.llmProviders`/`llmModels`（llm.json 仅名称）、`summary.ragIndex.rebuildable`（含 chunks/向量/archive 图与其余非 JSON 中间件）、`applied`（正式导入实际行数）。
- **`verify`**：`node dist/src/cli/verify.js --source <dir> --user <who>`（或 `npm run verify-cli`）只读校验：`import_run` 状态、**报告 `plannedRows` 为下限的现存笔记数**（只校验导入器实际认领的笔记；源里损坏/孤立的条目已在报告告警，不会让校验失败）、认领笔记逐篇正文与源 md SHA-256、`samples.notes` 全部可解析、父链指向项目笔记、个人状态非空且已附着、资料 Blob **流式重算 SHA-256**（同大小篡改也会失败）且数量对报告、绑定未悬空、生成物 Blob 可读且数量对报告、解析种子/资料 `parsed`、`notes.data.textbook` 引用、user-state 聚合/学习事件存在、敏感文件全部在跳过清单、`import_runs.report` **不含任何源 `llm.json` Key 明文**。`rebuild_jobs` 用 `import_runs.report.applied` 的 parse/index 计数比对当前队列。任一失败退出 1。
