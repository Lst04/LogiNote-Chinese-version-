# 部署与运维基线

Web 端部署目标为 Linux amd64 单机（Docker Desktop/WSL2 仅开发），网关用 Caddy，默认暴露 8080 明文 HTTP 并另提供可选的 Caddy 自动 HTTPS 配置，API/Worker 镜像与 CI 固定 Node 22.18+（bookworm-slim）。配置与秘密只走 `.env` + Compose `env_file` 注入 api/worker（db 只拿 `POSTGRES_*`，gateway 不接应用秘密），根 `.env.example` 留给桌面/社区变量，Compose 示例放 `deploy/.env.example`。运维备份由 `apps/web-api` 的 `backup`/`restore` 子命令产出 `pg_dump` + `files` 卷快照 + 版本清单的单归档，不内置调度与加密（归档不含模型 Key，由宿主机/运维保护）；用户侧导出 v1 仅笔记 JSON，完整工作区归档后置到阶段 3+。

- Status: accepted
- Considered Options:
  - 强制 Caddy 自动 HTTPS 且必须提供域名（否决：会挡住本机/内网/已有反代部署）
  - 用 Docker secrets / Vault（否决：自托管小团队 v1 过重）
  - 内置加密与定时备份（否决：口令丢失风险与首版实现成本）
  - 跟随本机 Node 26 LTS（否决：与 README/community-api/Electron 生态不一致，ONNX 1.14 兼容风险更高）
- Consequences:
  - `.env` 文件权限与宿主机备份目录权限由运维负责
  - 非 HTTPS 的 localhost/内网部署使用非 `__Host-` 的 Cookie 名与 Secure=false 回退
