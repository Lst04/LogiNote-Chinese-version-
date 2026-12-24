# Web 平台契约与运维文档（阶段 0–10）

本目录保存 LogiNote Web 化与 Docker Compose 部署改造的阶段 0 契约、阶段 1–10 实现补充与运维/切换文档。

- [x] [ipc-inventory.md](./ipc-inventory.md)：IPC 去向分类（225 处字面 `ipcMain.*` + 15 处包装注册 = 240 个通道；含 preload 事件通道）
- [x] [data-mapping.md](./data-mapping.md)：桌面 `vault/`、`user-state/`、`documents/`、`rag-index/`、包与附件 → 表/字段映射表（含 `legacy` 未知字段保留规则）
- [x] [api-contracts.md](./api-contracts.md)：`/api/v1` API/DTO、错误码、响应包（沿用 community-api）、幂等与 `version`/409 约定、SSE 事件格式
- [x] [env-reference.md](./env-reference.md)：完整 `.env` 变量清单与校验规则
- [x] [threat-model.md](./threat-model.md)：威胁模型与安全边界（上传、SSRF、iframe 沙箱、共享 Key 配额）
- [x] [spikes/README.md](./spikes/README.md)：Node 22 下 ONNX 嵌入、Python 抽取、`pgvector/pgvector:pg18`、pg-boss、SSE 经 Caddy、Linux 镜像构建的验证记录
- [x] [migration-dry-run.md](./migration-dry-run.md)：桌面数据导入器 dry-run 与报告设计
- [x] [deployment.md](./deployment.md)：自托管部署与运维（Compose 五服务、Caddy、数据库角色、卷、备份/恢复、初始化管理员与成员激活、模型配置与配额、Phase 9 桌面目录导入/工作区归档/Blob GC 运维 CLI、Phase 10 doctor/drill、开发测试命令）
- [x] [operations.md](./operations.md)：运维手册（日常检查、配置轮换、备份恢复、日志与告警、磁盘/卷、`down -v` 警告、doctor/drill）
- [x] [cutover-runbook.md](./cutover-runbook.md)：桌面数据切换 runbook（冻结写入→备份→dry-run→导入→校验→切换→回滚 + 签收清单）
- [x] [upgrade-rollback.md](./upgrade-rollback.md)：升级/回滚（固定 tag/digest、只追加迁移、备份先行、停写回退、`check-upgrade-safety`）
- [x] [release-checklist.md](./release-checklist.md)：发布检查清单（自动化门槛、CSP/Cookie/日志/能力白名单/Key 扫描、发布记录）
- [x] [desktop-regression.md](./desktop-regression.md)：桌面构建回归清单与既有基线
- [x] [drill-report-template.md](./drill-report-template.md)：迁移演练报告/签收模板

完整需求与验收见 `requirements/LogiNote-Web化与Docker部署改造方案.md`；决策记录见仓库根 `GLOSSARY.md`、`docs/adr/0001-0009` 与 `requirements/需求决策记录.md`。
