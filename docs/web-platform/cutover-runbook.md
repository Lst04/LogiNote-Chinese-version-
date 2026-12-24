# 桌面数据切换 Runbook（Phase 10）

> 范围：把一份桌面数据迁移到 Web 私有工作区，并切换用户使用 Web。**真实生产切换的执行与用户/运维签收由运维按本 runbook 完成**；本仓库交付脚本、模板与合成夹具演练，不代替真实签收。

## 0. 前置条件（缺一不可）

- [ ] 已按 [deployment.md](./deployment.md) 部署并通过 `doctor`（`docker compose run --rm api node dist/src/cli/doctor.js` 退出 0）。
- [ ] 已阅读 [operations.md](./operations.md)（备份/告警/卷/`down -v`）与 [upgrade-rollback.md](./upgrade-rollback.md)。
- [ ] 生产 HTTPS 场景已按 `deploy/caddy/Caddyfile.https.example` 配置，`__Host-loginote_session` Cookie 为 `Secure`（见 [release-checklist.md](./release-checklist.md) §3）。
- [ ] 已完成一次合成夹具演练（drill）并用 [drill-report-template.md](./drill-report-template.md) 记录；报告通过。
- [ ] 已用**真实脱敏副本**跑过 dry-run，warning 已逐项确认、阻断为空（见 [migration-dry-run.md](./migration-dry-run.md) §3/§7）。

## 1. 流程

```text
冻结桌面写入 → 备份（Web 现状）→ 制作桌面只读副本 → dry-run → 正式导入 → 校验
→ 工作区归档导出（回滚快照）→ 用户切换 → 观察 → （失败则回滚）
```

1. **冻结桌面写入**：通知用户退出桌面应用全部实例（含后台进程）；确认数据目录未被写入（`metadata.json`/`user-state` 的 mtime 稳定）。桌面端不做双向同步；切换后 Web 是唯一写入端。
2. **备份现有 Web 状态**（若目标用户已有数据）：
   ```bash
   docker compose -f compose.yaml run --rm --no-deps -v "$PWD/backups:/backups" migrate \
     node dist/src/backup.js backup /backups/pre-cutover-$(date +%F-%H%M).tar.gz
   node scripts/check-secrets.mjs --archive backups/pre-cutover-<ts>.tar.gz
   ```
3. **制作只读副本**：把桌面数据根复制到宿主机某目录并 `chmod -R a-w`（或 `:ro` 挂载）。导入器只读打开，源不会被修改。
4. **dry-run**（必须 0 阻断；warning 逐条核对）：
   ```bash
   docker compose -f compose.yaml run --rm --no-deps -v /path/to/desktop-copy:/import:ro \
     api node dist/src/cli/import.js --source /import --user <target@example.com> --dry-run --report /tmp/dry-run.json
   ```
   核对：笔记/个人状态/资料数量、`unknownFields`、`skippedSensitive`、`blocking`、`plannedRows`、指纹。退出码 2 表示有警告，退出码 1 不可导入。
5. **正式导入**（新工作区 `--mode add`；已有数据需显式 `--mode replace --yes`，`--force` 仅用于重跑）：
   ```bash
   docker compose -f compose.yaml run --rm --no-deps -v /path/to/desktop-copy:/import:ro \
     api node dist/src/cli/import.js --source /import --user <target@example.com> --mode add --yes
   ```
   记录 `import_runs` 的 run id/指纹/报告；等待 worker 完成 `document.parse`/`document.index`/`note.index`（检索可用）。
6. **导入后校验**：
   ```bash
   docker compose -f compose.yaml run --rm --no-deps -v /path/to/desktop-copy:/import:ro \
     api node dist/src/cli/verify.js --source /import --user <target@example.com>
   ```
   全部 ✔ 才继续；任何 ✖ 停止并回滚。
7. **回滚快照**：导入完成后立即导出工作区归档（隔离恢复验证见 §3）：
   ```bash
   docker compose -f compose.yaml run --rm --no-deps -v "$PWD/backups:/backups" \
     api node dist/src/cli/workspaceArchive.js export --user <target@example.com> --output /backups/workspace-<ts>.tar.gz
   ```
8. **用户切换**：通知用户使用 Web（登录/激活、核对笔记/资料/教材/课程/学习数据只读视图）；保留桌面数据目录只读副本直到签收。
9. **观察期**：按 [operations.md](./operations.md) §4 检查 `/readyz`、5xx/429、Job 队列、磁盘与备份；记录任何差异。

## 2. 回滚预案

- **切换前失败**：不写业务数据（dry-run 不写表）→ 直接放弃；正式导入失败时当前批已回滚、`import_runs` 标记 failed，可修复后重跑（`add` 幂等跳过已写入 id）。
- **切换后用户报告问题**：
  1. 冻结 Web 写入（通知用户停止编辑/暂停入口）。
  2. 用 §1.2 的 pre-cutover 备份恢复到隔离库核对，或按需恢复运行库（见 [upgrade-rollback.md](./upgrade-rollback.md) §3）。
  3. 桌面数据副本始终未被修改，可回退桌面继续使用（但之后 Web 端的新写入不会回流桌面，需人工合并/放弃）。
- 不做双端同时写；不在回滚中恢复桌面目录写入。

## 3. 隔离恢复验证（演练/回滚前）

```bash
# 备份归档恢复到隔离库 + 空文件目录（详见 deployment.md §6）
docker compose -f compose.yaml run --rm --no-deps --user "$(id -u):$(id -g)" \
  -e LOGINOTE_RESTORE_DATABASE_URL=postgres://...@host.docker.internal:55440/loginote \
  -e LOGINOTE_RESTORE_FILES_DIR=/restore-files \
  -v "$PWD/backups:/backups:ro" -v "$PWD/restore-files:/restore-files" \
  migrate node dist/src/backup.js restore /backups/<archive>
# 或用 drill 自动完成等价演练（合成夹具）。Compose 的 postgres TCP 管理口令已清空，需用“外部空库模式”：
docker compose -f compose.yaml exec -T -u postgres db psql -U postgres -d loginote \
  -c "CREATE DATABASE drill_app OWNER loginote;" -c "CREATE DATABASE drill_restore OWNER loginote;"
for db in drill_app drill_restore; do docker compose -f compose.yaml exec -T -u postgres db \
  psql -U postgres -d "$db" -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;"; done
docker compose -f compose.yaml run --rm --no-deps -e LOGINOTE_PG_BIN=/usr/lib/postgresql/18/bin \
  -v "$PWD/reports:/reports" api node dist/src/cli/drill.js \
  --database-url "postgres://loginote:<pw>@db:5432/drill_app" \
  --restore-database-url "postgres://loginote:<pw>@db:5432/drill_restore" --report /reports/drill.json
# 演练后删除这两个空库（外部模式不自动删除）
docker compose -f compose.yaml exec -T -u postgres db psql -U postgres -d loginote \
  -c "DROP DATABASE drill_app;" -c "DROP DATABASE drill_restore;"
# 自建临时库模式（有 TCP 管理连接串时）：-e LOGINOTE_DRILL_APP_DATABASE_URL=... 并传 --admin-database-url
```

## 4. 签收清单（真实切换必填）

- [ ] dry-run 无阻断、warning 已逐条处理并记录
- [ ] import_runs run id/指纹/`succeeded`/报告无 Key 记录
- [ ] verify 全部通过（计数/正文哈希/父子/资料 SHA/生成物/敏感跳过/无 Key）
- [ ] 工作区归档导出成功且 `check-secrets --archive` 0 findings
- [ ] 检索抽查：导入资料可被 `/api/v1/rag/search` 命中
- [ ] 教材/渐进课程/学习闭环只读视图抽查通过
- [ ] 备份/恢复演练（隔离库）通过，耗时记录在演练报告
- [ ] `/readyz` 200、`doctor` 退出 0、日志安全抽样 0 findings
- [ ] 用户确认关键笔记/资料/教材可见；运维签字

| 角色 | 姓名 | 日期 | 备注 |
|---|---|---|---|
| 运维执行 | | | |
| 用户确认 | | | |
| 数据备份位置 | | | |
