# 阶段 0 技术 Spike 结果

> 执行日期：2026-12-17。环境：WSL2 Linux、Docker Desktop 29.10.1（Linux x86_64 容器）、宿主 Node v26.14.0、宿主 Python 3.12.3（无 `python3-venv`）。
> 目标：验证目标容器环境（Node 22 + Linux glibc、PostgreSQL 18 + pgvector、Caddy、Python 3）下方案的关键假设；不改动桌面数据与仓库依赖。
> 网络备注：本环境访问 npm/PyPI 较慢，GitHub release 与 huggingface.co 存在连接超时/SSL 断连；因此部分依赖采用可复现的离线方式验证，模型文件需预置。

## 结果总览

| Spike | 结果 | 关键证据 | 遗留 / 结论 |
|---|---|---|---|
| Node 22 基础镜像 | ✅ 通过 | `docker pull node:22-bookworm-slim`；容器内 `Node v22.24.0` | api/worker/CI 固定使用 `node:22-bookworm-slim`（glibc；满足 ≥22.18） |
| PostgreSQL 18 + pgvector | ✅ 通过 | `pgvector/pgvector:pg18`：`PostgreSQL 18.7`，`CREATE EXTENSION vector` → `vector 1.0.0`；`vector(3)` 建表/插入/`<->` 距离查询返回 `1` | 阶段 0 已验证镜像可用；迁移 runner 可沿用 `apps/community-api` 的 SQL 迁移模式 |
| SSE 经 Caddy | ✅ 通过 | `caddy:2-alpine` + Node SSE 服务；`reverse_proxy` 配 `flush_interval -1`；curl 实测 5 个事件间隔 500ms 逐条到达（时间戳 `…173.173 / .672 / .170 / .670 / .171`），无整包缓冲 | 网关配置必须对 SSE 路径关闭缓冲；响应头用 `Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no` |
| pg-boss + PG18 | ✅ 通过 | Node 22 容器 + `pg-boss@12.42.1` 连接 PG18：`createQueue` → `send` → `work` 收到 `{"hello":"loginote"}`；脚本退出 0 | v1 使用 pg-boss（独立 schema），单 Worker 消费；注意 12.x 为 ESM 命名导出 `{ PgBoss }` |
| ONNX / transformers 原生栈 | ⚠️ 部分通过 | Node 22.24 容器：`onnxruntime-node@1.14.0` 成功 `require`（`ort ok 1.14.0`）；`@xenova/transformers@2.17.2` 与 `sharp@0.33.5`（override，vips 8.15.3，`--ignore-scripts`）可 `import`；`pipeline()` 进入模型加载阶段 | **关键发现**：`@xenova/transformers` 默认嵌套的旧 `sharp` 会在 install 时从 GitHub 下载 libvips（本环境超时）；需在 Worker 依赖中 override `sharp@0.33.5`（或预装 libvips）。**模型下载不可依赖**：huggingface.co 连接超时；模型必须通过 `models` Volume 预置（仓库本身要求 `models/Xenova/paraphrase-multilingual-MiniLM-L12-v2/`）；实际向量推理待阶段 1 镜像内带模型文件后补验 |
| Python 抽取 / SymPy | ✅ 通过 | `python:3.12-slim` + `pip install -r python/requirements.txt`：`PyMuPDF 1.28.2`（fitz）、`pdfplumber`、`sympy 1.14.0` 导入成功；生成测试 PDF 后运行 `python/pdf_extract.py` 返回 `{"ok":true,"totalPages":1,"text":"LogiNote spike PDF extraction",...}`；`python/sympy_server.py` 收到 `ping` 返回 `{"id":"ping-1","ok":true,"result":{"pong":true,"protocol":1,"sympy":"1.14.0","python":"3.12.16","latex":true}}` | Worker 镜像需同时包含 Node 22 与 Python 3；spike 用 `python:3.12-slim`，实际 Worker 基于 `node:22-bookworm-slim`（Debian 12 自带 Python 3.11）或安装 Python 3.12，阶段 1 镜像构建时复验；PyMuPDF 提示 `fitz` 旧 API 将弃用（现有脚本可用） |
| Linux 镜像完整构建 | ⏳ 阶段 1 | 已拉取 `node:22-bookworm-slim`、`pgvector/pgvector:pg18`、`caddy:2-alpine`、`python:3.12-slim`；仓库尚无 Dockerfile（阶段 1 产物） | 阶段 1 构建 `api` / `worker` / `migrate` 镜像时带入以下已发现项 |

## 对阶段 1 镜像/Dockerfile 的直接结论

1. **基础镜像**：`api`/`worker`/`migrate` 基于 `node:22-bookworm-slim`（Node v22.24.0 已验证）；`db` 用 `pgvector/pgvector:pg18`；`gateway` 用 `caddy:2-alpine`。镜像固定 tag（发布时按 digest）。
2. **Worker 依赖**：需要 Node 22 + Python 3 + `python/requirements.txt`；`@xenova/transformers` 的 `sharp` 必须使用可用的预编译实现（`sharp@0.33.5` override，避免 postinstall 从 GitHub 拉 libvips）。
3. **模型文件**：不依赖容器内下载 HuggingFace；把 `models/`（至少 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`）挂载/预置为 `models` Volume；嵌入模型名/版本/维度写入索引元数据以便重建。
4. **SSE**：Caddy `reverse_proxy` 对上 SSE 的路径设置 `flush_interval -1`，并透传 `X-Accel-Buffering: no`。
5. **队列**：pg-boss 12.x 使用命名导出 `{ PgBoss }`，独立 schema（如 `pgboss`），由 `migrate` 或 worker 启动时初始化。
6. **无 venv 的宿主机**：不要依赖宿主机 Python 虚拟环境；Python 依赖只在 Worker 镜像构建期/运行时准备。
7. **网络限制**：CI/构建机应缓存 npm/pip/镜像层；测试不依赖访问外网模型服务（使用合成夹具/本地模型）。

## 复现命令摘要

```bash
# Node 22 基础镜像
docker pull node:22-bookworm-slim
docker run --rm node:22-bookworm-slim node -v   # v22.24.0

# PostgreSQL 18 + pgvector
docker run --rm -d --name pg-spike -e POSTGRES_PASSWORD=spike -e POSTGRES_DB=loginote pgvector/pgvector:pg18
docker exec pg-spike psql -U postgres -d loginote -c "CREATE EXTENSION vector;" -c "SELECT extversion FROM pg_extension WHERE extname='vector';"

# SSE 经 Caddy：node 容器内 500ms 发一次事件；Caddyfile reverse_proxy { flush_interval -1 }
curl -sN http://127.0.0.1:18080/events   # 事件逐条到达（非缓冲）

# pg-boss 12.42.1 on PG18（Node 22 容器）
# DATABASE_URL=postgres://postgres:spike@loginote-pg-boss:5432/loginote
# import { PgBoss } from 'pg-boss'; send/work 往返成功

# ONNX 依赖（Node 22 容器）
npm install --ignore-scripts onnxruntime-node@1.14.0 @xenova/transformers@2.17.2 sharp@0.33.5
# package.json overrides: { "sharp": "0.33.5" }

# Python 抽取/SymPy（python:3.12-slim 容器）
pip install -r python/requirements.txt
python python/pdf_extract.py /tmp/spike.pdf
echo '{"id":"ping-1","cmd":"ping","args":{}}' | python python/sympy_server.py
```

## 未在阶段 0 验证 / 进入阶段 1 的事项

- 带本地模型的真实向量推理与维度/耗时（需 `models/` 资产；本环境无法访问 HuggingFace 且仓库无模型文件）。
- `apps/web-api` 的完整镜像构建与尺寸、`docker compose up` 健康检查/迁移顺序（阶段 1 交付）。
- Python 3.11（Worker 实际基础镜像）与 `python/requirements.txt` 的完整兼容性复验。
- 真实桌面数据样本的导入 dry-run 执行（按 Q7 推迟到阶段 3+；本阶段只定契约，不触碰桌面数据）。
