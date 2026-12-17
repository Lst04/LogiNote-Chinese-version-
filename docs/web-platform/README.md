# Web 平台契约（阶段 0 产物）

本目录保存 LogiNote Web 化与 Docker Compose 部署改造的阶段 0 契约与验证产物。

- [x] [ipc-inventory.md](./ipc-inventory.md)：IPC 去向分类（225 处字面 `ipcMain.*` + 15 处包装注册 = 240 个通道；含 preload 事件通道）
- [x] [data-mapping.md](./data-mapping.md)：桌面 `vault/`、`user-state/`、`documents/`、`rag-index/`、包与附件 → 表/字段映射表（含 `legacy` 未知字段保留规则）
- [x] [api-contracts.md](./api-contracts.md)：`/api/v1` API/DTO、错误码、响应包（沿用 community-api）、幂等与 `version`/409 约定、SSE 事件格式
- [x] [env-reference.md](./env-reference.md)：完整 `.env` 变量清单与校验规则
- [x] [threat-model.md](./threat-model.md)：威胁模型与安全边界（上传、SSRF、iframe 沙箱、共享 Key 配额）
- [x] [spikes/README.md](./spikes/README.md)：Node 22 下 ONNX 嵌入、Python 抽取、`pgvector/pgvector:pg18`、pg-boss、SSE 经 Caddy、Linux 镜像构建的验证记录
- [x] [migration-dry-run.md](./migration-dry-run.md)：桌面数据导入器 dry-run 与报告设计

完整需求与验收见 `requirements/LogiNote-Web化与Docker部署改造方案.md`；决策记录见仓库根 `GLOSSARY.md`、`docs/adr/0001-0009` 与 `requirements/需求决策记录.md`。
