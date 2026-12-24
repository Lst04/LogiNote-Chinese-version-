# 运维手册（Phase 1–10）

> 适用：自托管单机部署（Compose 五服务）。本手册覆盖首次部署后的日常运维：配置轮换、备份/恢复、日志与告警、磁盘与卷、`doctor`/`drill`、`docker compose down -v` 警告。切换与升级请同时阅读 [cutover-runbook.md](./cutover-runbook.md)、[upgrade-rollback.md](./upgrade-rollback.md)。

## 1. 日常检查

```bash
cd deploy
docker compose -f compose.yaml ps                     # 五服务健康状态
curl -sS http://<host>:8080/healthz                   # 存活
curl -sS http://<host>:8080/readyz | jq .             # 就绪（migrationVersion/storage），503 时看 error.details.failed
docker compose -f compose.yaml run --rm --no-deps api node dist/src/cli/doctor.js
```

`doctor`（`apps/web-api/src/cli/doctor.ts`）只读检查：数据库连通、`schema_migrations` 与镜像内迁移版本一致（并列出待应用迁移）、`files` 卷可写 + BlobStore 探针 + 剩余空间、备份目录可写、嵌入模型/`worker_status` 可用性、应用版本与 deploy 目录。任何必需检查失败退出 1；`--json --report <file>` 输出机器可读报告（0600）。容器内示例：

```bash
docker compose -f compose.yaml run --rm --no-deps \
  -e LOGINOTE_BACKUP_DIR=/backups -v "$PWD/backups:/backups:ro" \
  api node dist/src/cli/doctor.js --json
```

本地开发：`cd apps/web-api && npm run doctor -- --json`。

## 2. 配置轮换

| 变更 | 操作 | 影响 |
|---|---|---|
| `LLM_<ID>_*` 模型 Key/baseURL | 编辑 `deploy/.env` → `docker compose -f compose.yaml up -d api worker` | 无需迁移；现有会话保留；已导入数据无影响 |
| `LOGINOTE_SESSION_SECRET` | 同上 | 所有现有会话立即失效，用户需重新登录 |
| `POSTGRES_PASSWORD` | 先在数据库内改角色口令，再改 `.env`，再 `up -d api worker migrate` | 期间请停止写请求；`migrate` 与 `api/worker` 必须同步 |
| 上传/配额上限 | 同时改 `LOGINOTE_MAX_UPLOAD_BYTES` 与 `LOGINOTE_GATEWAY_MAX_BODY_BYTES`（≥ 上传值 + 1 MiB） | 网关与 API 必须一致，否则出现 413 不一致 |
| 管理员引导变量 | 创建后从 `.env` 移除并重启 | 仅空库首次 migrate 生效，之后忽略并警告 |

改完 `deploy/.env` 后先 `docker compose -f compose.yaml config >/dev/null` 校验插值，再 `up -d api worker`。`.env` 权限保持 `600`，绝不提交仓库。

## 3. 备份与恢复

```bash
# 备份（单归档：pg_dump + files 卷 + manifest；不含 .env/Key）
cd deploy && mkdir -p backups
docker compose -f compose.yaml run --rm --no-deps -v "$PWD/backups:/backups" migrate \
  node dist/src/backup.js backup /backups/loginote-$(date +%F-%H%M%S).tar.gz

# 恢复演练（隔离空库 + 空文件目录；详见 deployment.md §6）
docker compose -f compose.yaml run --rm --no-deps -e LOGINOTE_RESTORE_DATABASE_URL=... \
  -e LOGINOTE_RESTORE_FILES_DIR=/restore-files -v "$PWD/restore-files:/restore-files" \
  migrate node dist/src/backup.js restore /backups/loginote-<ts>.tar.gz
```

- 归档后可用 `node scripts/check-secrets.mjs --archive backups/loginote-<ts>.tar.gz` 确认不含 `.env`/凭据/Key 模式。
- `drill`（`npm run drill` / 容器 `node dist/src/cli/drill.js`）在合成夹具上自动执行 dry-run→导入→校验→backup/恢复（计数核对）→工作区归档导出/恢复→检索抽样；报告 0600，默认清理临时库与目录，不触碰生产库与源数据。
  - **自建临时库模式**（默认）：需 `--admin-database-url <有 CREATEDB 的管理连接串>` 且设置 `LOGINOTE_DRILL_APP_DATABASE_URL`（应用角色连接串）；drill 自行创建/删除临时库。适用于 CI 的一次性 PG：
    ```bash
    docker compose -f compose.yaml run --rm --no-deps \
      -e LOGINOTE_DRILL_APP_DATABASE_URL="postgres://loginote:<pw>@<隔离主机>:5432/loginote" \
      api node dist/src/cli/drill.js --admin-database-url "postgres://postgres:<admin-pw>@<隔离主机>:5432/loginote" \
      --report /reports/drill.json
    ```
  - **外部空库模式**（Compose 生产：`postgres` 只允许容器内 socket，没有 TCP 管理口令）：先用容器内 psql 创建两个空库与扩展，再把它们交给 drill（drill 拒绝非空库）：
    ```bash
    docker compose -f compose.yaml exec -T -u postgres db psql -U postgres -d loginote \
      -c "CREATE DATABASE drill_app OWNER loginote;" -c "CREATE DATABASE drill_restore OWNER loginote;"
    for db in drill_app drill_restore; do docker compose -f compose.yaml exec -T -u postgres db \
      psql -U postgres -d "$db" -c "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm;"; done
    docker compose -f compose.yaml run --rm --no-deps -e LOGINOTE_PG_BIN=/usr/lib/postgresql/18/bin \
      -v "$PWD/reports:/reports" api node dist/src/cli/drill.js \
      --database-url "postgres://loginote:<pw>@db:5432/drill_app" \
      --restore-database-url "postgres://loginote:<pw>@db:5432/drill_restore" --report /reports/drill.json
    ```
    演练结束后由运维删除这两个空库（drill 外部模式不删除任何库）：
    ```bash
    docker compose -f compose.yaml exec -T -u postgres db psql -U postgres -d loginote \
      -c "DROP DATABASE drill_app;" -c "DROP DATABASE drill_restore;"
    ```
- cron 建议（宿主机）：每日低峰备份 + 保留 7–30 份；备份目录单独磁盘/对象存储，磁盘加密或 `age`/`restic` 外层保护。

## 4. 日志与告警

结构化日志为 JSON 行（stdout，`docker compose logs api worker`）。字段白名单：`requestId`、`method`、`route`、`status`、`durationMs`、`errorCode`、`event`、`code`、`jobId`、`documentId`/`noteId`、`progress` 等；**不记录**正文、提示词、密码、Key、激活码、堆栈或文件路径（`src/log.ts` 的 sanitizer + Phase 10 `scripts/check-log-safety.mjs`）。

日志安全抽样：`LOGINOTE_E2E_KEEP=1 bash apps/web-e2e/scripts/run-with-stack.sh`（打印 `kept work dir`）后 `node scripts/check-log-safety.mjs --dir <workdir>`；CI 的 web 作业同样以 `LOGINOTE_E2E_KEEP=1` 运行 E2E 并执行该 `--dir` 扫描（失败时上传日志），drill 作业也会扫描演练报告。

### 告警示例（无需外部服务）

```bash
# /readyz 失败
if ! curl -fsS http://127.0.0.1:8080/readyz >/dev/null; then
  echo "loginote NOT READY"; docker compose -f /opt/loginote/deploy/compose.yaml ps
fi

# HTTP 5xx / 429 比例（近 100 条 API 请求日志）
docker compose -f /opt/loginote/deploy/compose.yaml logs --no-log-prefix --tail=100 api \
 | jq -r 'select(.status) | if .status >= 500 then "5xx" elif .status == 429 then "429" else empty end' \
 | sort | uniq -c

# Job 队列深度/失败（psql）
docker compose -f /opt/loginote/deploy/compose.yaml exec db psql -U postgres -d loginote -c "
  SELECT name, state, count(*) FROM pgboss.job WHERE created_on > now()-interval '1 day' GROUP BY 1,2 ORDER BY 1,2;"

# 磁盘/卷使用
df -h /var/lib/docker/volumes      # 宿主机卷空间
docker compose -f /opt/loginote/deploy/compose.yaml exec db psql -U postgres -d loginote -c "SELECT pg_size_pretty(pg_database_size('loginote'));"

# 最近一次成功备份（按文件名时间戳）
ls -1t /opt/loginote/deploy/backups/*.tar.gz | head -1
```

systemd timer 示例：把上述命令写入 `loginote-check.sh`，`OnUnitActiveSec=5min` 执行；`doctor` 失败或 `/readyz` 503 时告警。可选接入 Prometheus/通知渠道属后续立项，本阶段不内置。

## 5. 磁盘与卷

| 卷 | 关注点 |
|---|---|
| `pgdata` | PostgreSQL 数据目录；升级前备份；不要手工删除 |
| `files` | BlobStore（原件/生成物/临时 staging）；用 `doctor` 检查可写与剩余空间；`gc` 只删宽限期外无引用对象 |
| `models` | 嵌入模型（ONNX）；`doctor`/worker 启动校验；缺失时检索 503 `index_model_unavailable` |
| `caddy_data`/`caddy_config` | 证书与状态；HTTPS 场景需持久化 |

磁盘紧张时：先 `node dist/src/cli/gc.js --older-than 7d --dry-run` 评估可回收 Blob，再实际回收；不要删除 `pgdata`。`docker system df` 清理未使用镜像层（不影响命名卷）。

## 6. `docker compose down -v` 警告

`docker compose -f compose.yaml down -v` **删除全部命名卷**（数据库、原件、模型、证书），不可恢复。日常重启用 `restart`/`up -d`；确需清空环境时，先确认已备份并明确这是销毁性操作。升级/回滚流程见 [upgrade-rollback.md](./upgrade-rollback.md)。

## 7. 演练报告

按 [drill-report-template.md](./drill-report-template.md) 记录每次演练的输入（夹具/真实脱敏副本）、执行命令、结果计数、已知限制与签收人。真实生产切换见 [cutover-runbook.md](./cutover-runbook.md)。
