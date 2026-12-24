# 升级与回滚（Phase 10）

> 目标：镜像升级可重复、可验证、可回退；迁移严格“先扩展后收缩”。真实生产升级由运维按本文执行并记录。

## 1. 原则

1. **固定镜像 tag/digest**：部署只用不可变引用（`loginote-web-api:<tag>` 或 `@sha256:…`）；禁止浮动 `latest`。Compose 当前默认 `p1` 系列，发布时按发布清单替换。
2. **迁移只追加**：新版本只能新增迁移文件，绝不修改/删除历史文件（`schema_migrations` 校验和会拒绝）。由 `deploy/migrations-manifest.json` + `scripts/check-upgrade-safety.mjs` 强制检查（CI 与本地）。
3. **升级前必须备份**：`backup` 单归档（pg_dump + files 卷 + manifest）+ `doctor` 通过。
4. **回滚依赖备份**：旧镜像若不兼容新 schema（历史迁移被修改/删除或新增不可逆列），唯一安全回退是“停写→旧镜像→恢复升级前备份”；能兼容则直接切回旧镜像即可。

## 2. 升级步骤

```bash
cd deploy
# 0) 记录当前版本与 doctor
docker compose -f compose.yaml ps
docker compose -f compose.yaml run --rm --no-deps api node dist/src/cli/doctor.js

# 1) 备份（含 files 卷）并验证归档不含秘密
mkdir -p backups
docker compose -f compose.yaml run --rm --no-deps -v "$PWD/backups:/backups" migrate \
  node dist/src/backup.js backup /backups/pre-upgrade-$(date +%F-%H%M).tar.gz
node scripts/check-secrets.mjs --archive backups/pre-upgrade-<ts>.tar.gz

# 2) 拉取固定 tag/digest 镜像（修改 compose 中的 image 或覆盖变量）
docker compose -f compose.yaml pull

# 3) 应用迁移（一次性服务，事务 + advisory lock；失败非 0 且不写半状态）
docker compose -f compose.yaml run --rm --no-deps migrate

# 4) 重启 api/worker，健康冒烟
docker compose -f compose.yaml up -d api worker
curl -fsS http://<host>:8080/readyz | jq .
docker compose -f compose.yaml run --rm --no-deps api node dist/src/cli/doctor.js

# 5) 抽样：登录、笔记读取、资料检索、教材/学习只读视图、Job 队列
```

升级后记录：新镜像 tag/digest、`schema_migrations` 最新版本、doctor 输出、冒烟结果。

## 3. 回滚步骤（按兼容性二选一）

**A. 旧镜像兼容新 schema**（无历史迁移被改、新迁移只新增表/列/索引且旧代码不依赖删列）：

```bash
docker compose -f compose.yaml stop api worker           # 冻结写入
# 把 compose 中的 image 改回上一 tag/digest
docker compose -f compose.yaml up -d api worker
curl -fsS http://<host>:8080/readyz | jq .
```

注意：`/readyz` 会把“已应用迁移版本 ≠ 镜像内最新迁移”判为 503（防止半升级对外服务）；若回滚镜像的迁移清单包含全部已应用迁移（只增不减），可正常就绪。

**B. 旧镜像不兼容新 schema**（历史迁移被修改/删除，或数据已被新列语义改写）：

```bash
docker compose -f compose.yaml stop api worker           # 冻结写入
# 恢复到隔离库核对（deployment.md §6），确认后再恢复到运行库：
#   1) 准备空库/空文件目录并 restore 升级前备份（或按环境策略清空 pgdata+files 卷后恢复）
#   2) 切回旧镜像并 up -d
#   3) 运行 doctor 与 /readyz 冒烟
```

恢复运行库属于破坏性操作（覆盖升级后写入）；必须先确认升级后无不可丢弃的新数据，或人工导出后按 [cutover-runbook.md](./cutover-runbook.md) §1.7 保留工作区归档。

## 4. 自动化检查

```bash
node scripts/check-upgrade-safety.mjs           # 清单与磁盘迁移 checksum 一致、只追加
cd apps/web-api && npm run check && npm run test:pg   # 迁移/备份/演练集成测试
```

发布新迁移时：在 `deploy/migrations-manifest.json` 追加一个 release（`added` 新迁移 + 完整 `checksums`），CI 会拒绝任何历史 checksum 变更或未登记的新文件。`apps/web-api/tests/phase10-ops.test.ts` 断言该脚本对“修改历史迁移”的模拟会失败。

## 5. `docker compose down -v` 与卷权限

- `down -v` 删除 `pgdata`/`files`/`models`/证书卷，销毁数据；升级/回滚中禁止使用（除非已确认可丢弃并已完成备份）。
- `files` 卷由 `node`（uid 1000）写入；宿主机绑定的恢复/备份目录需提前 `mkdir -m 700` 并以 `--user "$(id -u):$(id -g)"` 运行恢复命令（见 deployment.md §6）。
- 备份/归档/报告目录权限 `0600`/`0700`，建议宿主机磁盘加密或 `age`/`restic` 外层保护。
