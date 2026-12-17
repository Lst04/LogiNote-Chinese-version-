# 桌面数据导入器与 dry-run 设计（阶段 0）

> 状态：阶段 0 契约设计。完整目录导入器在阶段 3+ 实现（Q7）；首个可部署里程碑（阶段 1–2）只提供服务端笔记 JSON 导入/恢复（见 `api-contracts.md` §4.5）。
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

## 4. 正式导入（阶段 3+）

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
