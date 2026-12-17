# 《Web 平台基座、Compose 部署骨架与宿主构建》Phase 1 技术方案

## 1. 阶段目标

建立可部署、可迁移、可测试的 Web 平台底座：空环境按文档配置 `deploy/.env` 后可通过 `docker compose up` 启动 `gateway`、`api`、`worker`、`migrate`、`db` 五个服务；API 提供健康检查与统一响应/错误基础设施；前端产出仅含主入口的 Web 宿主构建，并以宿主适配层与能力白名单隔离 Electron 与未迁移功能；纯领域代码沉淀到 `packages/core`。本阶段服务运维与后续开发阶段，不交付业务功能。范围限定在基础设施、构建配置、共享契约与部署运维骨架，验收均可自动化，适合作为一次 `/goal`。

## 2. 范围边界

### 本阶段实现

- 新建 `packages/core` 与独立工程 `apps/web-api`（不引入 npm workspaces），提供 api/worker/migrate 三入口及 backup/restore 子命令骨架。
- 配置校验、PostgreSQL 连接/事务封装、版本化 SQL 迁移 runner（advisory lock + checksum）、结构化安全日志、统一响应包与安全响应头。
- Compose 五服务拓扑、Caddy 网关（静态资源、反向代理 `/api`、SSE `flush_interval -1`、请求体上限、可选 HTTPS 配置）、Dockerfile、`.dockerignore`、`deploy/.env.example` 与持久化卷。
- `/healthz`、`/readyz`；本地 BlobStore 适配器（路径安全、原子写、可写探测）。
- `backup`/`restore` 运维子命令（`pg_dump` + files 卷清单/快照 + 版本清单，不含模型 Key）。
- 前端 `src/host/` 宿主适配接口、构建期宿主目标 `web|electron`、Web 构建仅输出主入口、在线优先（禁用 IndexedDB/localStorage 数据回退）、能力白名单与未迁移入口隐藏骨架。
- 聚焦 Web 范围的 GitHub Actions CI 与独立 E2E 包骨架；根 `.env.example` 与桌面构建/脚本保持不变。

### 本阶段不实现

- 账号、激活码、会话、私有工作区与 `settings/profile/knowledge_lifecycle`（Phase 2）。
- 笔记读写、409 冲突处理与笔记 JSON 导入导出（Phase 3）。
- `.env` 模型配置解析、workflow 网关与配额（Phase 4）；资料上传/解析/检索（Phase 5–6）；教材与渐进学习（Phase 7）；学习闭环（Phase 8）；完整目录导入与归档（Phase 9）；迁移切换与运维演练（Phase 10）。
- Agent、STORM/联网研究、资源浏览器、本地 STT、H5P/S2 场景、社区联动（PRD 逐项立项，不在本计划内实施，仅由能力白名单隐藏）。

### 前置依赖

- PRD §3、§6、§7、§8 与阶段 0 契约：`docs/web-platform/api-contracts.md`、`env-reference.md`、`threat-model.md`、`spikes/README.md`。
- 现有仓库结构、`vite.config.ts`、`scripts/build-vite.mjs`、根 `package.json`。
- `apps/community-api` 的数据库/迁移/错误/备份模式作为参考实现。
- 需确认：数据库非超级用户应用角色的初始化方式；建议由 `deploy/db/init` 以管理员启用 `vector`/`pg_trgm` 并创建受限 `loginote` 角色，迁移以应用角色执行。

## 3. 架构方案

### 后端

- 新建 `packages/core`（无 DOM、无 Electron、无 Node 专属依赖）：先迁入可复用纯函数/常量（`SHARABLE_NOTE_FIELDS`、`USER_STATE_FIELDS`、`splitSharableFields`、`splitUserStateFields`、`mergeNote`、`parseNoteJsonBackup`、`noteBackupPreview`、`prepareNoteBackupRestore` 及基础 DTO/错误码常量）。根项目 `src/services/userStateService.ts`、`src/services/noteJsonBackup.ts` 改为从相对路径引用并重导出，桌面行为不变。
- 新建 `apps/web-api`（自有 `package.json`/lockfile，Node ≥22.18）：`src/config.ts`（启动校验 `LOGINOTE_PUBLIC_URL`、`LOGINOTE_SESSION_SECRET` ≥32 字节、`DATABASE_URL`、上传/容量默认值；格式错误拒绝启动）、`src/db.ts`（`pg` Pool 与 `transaction`）、`src/errors.ts`（`ApiError`/`requireValue`）、`src/http.ts`（Fastify 实例、requestId、安全响应头、成功/失败响应包、JSON 体积上限）、`src/migrations.ts` + `src/migrate.ts`（继承 community-api 的 checksum + `pg_advisory_xact_lock` 模式）、`src/main.ts`（API 入口，仅注册健康路由）、`src/worker.ts`（校验配置与数据库连接、信号处理、空闲运行，后续阶段挂载 pg-boss 消费者）、`src/storage/blobStore.ts`（local volume 实现：`sha256` 内容寻址、临时文件写入后原子 rename、拒绝路径穿越）、`src/backup.ts`（backup/restore）。
- Caddy 配置：托管 Web 构建静态资源，`/api` 反代 API，SSE 相关路径（后续 `/api/v1/ai/`、`/api/v1/jobs/*/events`）关闭缓冲；请求体上限与 `LOGINOTE_MAX_UPLOAD_BYTES` 保持一致；另提供可选自动 HTTPS 配置示例。
- 镜像与 Compose：api/migrate 基于 `node:22-bookworm-slim` 且仅装生产依赖、不装 Python/模型；worker 镜像同基础镜像并安装 Python 3 与 `python/requirements.txt`（阶段 0 Spike 结论，模型文件通过 `models` 卷后续阶段挂载）；gateway 用 `caddy:2-alpine`；全部容器非 root 运行。`migrate` 作为一次性服务并以 `service_completed_successfully` 阻塞 api/worker；`api` 依赖 db 健康检查。持久化卷 `pgdata`、`files`、`models`、`caddy_data`、`caddy_config`；不 bind mount 仓库或 `.env`。
- 秘密注入：仅 api/worker 使用 `env_file`，db 只通过 Compose 插值获取 `POSTGRES_*`，gateway 不接任何应用秘密；`DATABASE_URL` 由 Compose 在 api/worker/migrate 内部组装；`.dockerignore` 排除 `.env*`。保留根 `.env.example`，新增 `deploy/.env.example`。

### 前端

- `src/host/` 定义宿主适配接口与构建期宿主标识：Electron 实现委托现有 `window.electronAPI`；Web 实现基于 `fetch`（`credentials: 'include'`）与 SSE 读取器。本阶段只交付接口、Web HTTP 基础客户端与占位实现，具体能力在各业务阶段接入。
- Vite 配置按 `LOGINOTE_HOST_TARGET=web`（或独立 `web` mode）切换：Web 构建仅将主入口 `index.html` 纳入 `rollupOptions.input`，输出 `dist-web`，注入构建期常量；桌面默认配置与 5 个入口保持原样，不改根构建脚本行为。
- 在线优先：Web 目标下禁用 `storage.ts` 的 IndexedDB 回退与 `electronUserState.ts`/`llmStorage.ts` 的 localStorage 数据权威，服务器不可达时显示明确错误页，不静默写本地；通过静态检查确认 Web 产物不含 Electron 分支与数据回退路径。
- 能力白名单 `src/host/capabilities.ts`：按宿主目标列出已迁移能力，未迁移入口（AI、资料、教材、认知、Agent、社区、资源工作台、论证编辑器等）在 Web 构建隐藏且不可达；当前阶段 Web 仅显示平台状态/占位页，不显示假可用入口。其余 4 个 Vite 入口后续阶段再改为路由/抽屉。
- 设置页的本地目录/加密/云同步/模型供应商编辑清理在 Phase 2 随登录与设置接入完成；本阶段只预留宿主判断。

### 数据库

- 使用 `pgvector/pgvector:pg18`，独立 `loginote` 库；Compose db 初始化脚本启用 `vector`、`pg_trgm` 扩展，并确保应用角色非超级用户且拥有业务 schema 权限。
- `migrate` 通过 `schema_migrations(name, checksum, applied_at)` 与 advisory lock 实现幂等迁移；本阶段不创建业务表，仅建立迁移框架与扩展基线（解释：领域表随 Phase 2 起各业务能力引入，避免提前建模）。

### API

| 方法 | 路径 | 用途 | 请求要点 | 响应要点 | 权限 | 错误场景 |
|---|---|---|---|---|---|---|
| GET | `/healthz` | 存活检查 | 无 | 200 响应包 `value:{status:"alive"}` | 匿名 | 进程异常时连接失败 |
| GET | `/readyz` | 就绪检查 | 无，短时缓存结果 | 200 `value:{status:"ready", migrationVersion, storage:"writable"}` | 匿名 | 数据库不可达、迁移版本不符、files 卷不可写 → 503，不泄露路径/堆栈 |

统一响应头：`X-Request-Id`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Vary: Origin`。日志仅记录 requestId、方法、路由模板、状态码、耗时、错误码，不记录请求体、密码、Key。

### 权限

- 本阶段无业务权限点；仅健康检查匿名开放，其余未定义路由返回 404 统一错误包。
- 网络边界由 Compose 保证：仅 gateway 暴露宿主 8080；api/worker/db 仅内部网络；db 不暴露宿主端口。
- 容器非 root、最小权限；秘密仅存在于 `.env`/进程环境，`VITE_` 前缀禁止承载服务端配置；CI 扫描 Web 产物与镜像层 Key 模式。

## 4. 代码依据

| 类型 | 文件/模块 | 参考点 | 本阶段如何复用或改造 |
|---|---|---|---|
| 后端 | `apps/community-api/src/migrations.ts` | `applyMigrations` checksum + advisory lock | 复用相同迁移器模式到 `apps/web-api/src/migrations.ts` |
| 后端 | `apps/community-api/src/db.ts` | `createDatabase` 连接池与 `transaction` | 复用为 `apps/web-api/src/db.ts` 基础 |
| 后端 | `apps/community-api/src/errors.ts`、`http.ts` | `ApiError`、响应包、安全头、requestId、Cookie/Origin 模式 | 复用响应/错误/安全头约定于 `http.ts` |
| 后端 | `apps/community-api/src/config.ts`、`backup.ts` | 配置校验与 pg_dump/pg_restore 子命令 | 改造为 web-api 配置校验与五卷备份/恢复 |
| 后端 | `apps/community-api/package.json` | 独立 npm 工程、`engines >=22.18`、脚本形态 | 作为 `apps/web-api/package.json` 模板 |
| 后端 | `packages/community-contracts/src/index.ts` | 独立共享契约包先例 | 参照建立 `packages/core` |
| 领域纯函数 | `src/services/userStateService.ts:28-154` | 可分享/个人字段与 `split/merge` | 迁入 `packages/core`，根项目重导出，桌面兼容 |
| 领域纯函数 | `src/services/noteJsonBackup.ts:4-110` | 备份解析/预览/恢复纯逻辑 | 迁入 `packages/core` 供服务端与 Web 复用 |
| 前端 | `vite.config.ts:45-55`、`scripts/build-vite.mjs` | 5 个 Vite 入口与构建启动器 | 增加 Web 目标条件输入与 `dist-web`，默认桌面配置不变 |
| 前端 | `src/services/storage.ts`、`src/services/electronUserState.ts`、`src/services/llmStorage.ts` | IndexedDB/localStorage 回退 | 通过宿主目标禁用 Web 回退，接入 `src/host/` |
| 前端 | `src/types.ts:506` | `ViewMode` 视图集合 | 能力白名单据此控制视图可达性 |
| 产物 | `docs/web-platform/api-contracts.md`、`env-reference.md`、`spikes/README.md` | API/环境变量/镜像与 SSE 验证结论 | 直接作为本阶段实现契约 |
| 约束 | `.gitignore`、`.env.example` | `.env*` 忽略与根示例保留 | 新增 `deploy/.env.example`，根示例不改 |

## 5. Coding Agent 执行计划

| 顺序 | 任务 | 涉及模块/文件 | 完成标准 |
|---|---|---|---|
| 1 | 创建 `packages/core` 并迁入纯领域字段/备份工具与基础类型 | `packages/core/`、`src/services/userStateService.ts`、`src/services/noteJsonBackup.ts` | core 无 DOM/Electron 导入；根项目重导出；`node --test` 单元测试通过，桌面 typecheck 通过 |
| 2 | 搭建 `apps/web-api` 工程与配置、数据库、错误、HTTP 基础层 | `apps/web-api/package.json`、`tsconfig.json`、`src/{config,db,errors,http,main}.ts` | 非法配置启动失败；统一响应包/安全头/requestId 生效；类型检查通过 |
| 3 | 实现迁移 runner 与数据库初始化脚本 | `src/migrations.ts`、`src/migrate.ts`、`deploy/db/init/` | 并发执行迁移下 advisory lock 生效；checksum 变更被拒绝；`vector`/`pg_trgm` 可用 |
| 4 | 实现健康检查与 BlobStore 本地适配器 | `src/routes/health.ts`、`src/storage/blobStore.ts` | `/healthz` 200；db/迁移/存储故障时 `/readyz` 503；路径穿越与原子写测试通过 |
| 5 | 编写 Dockerfile、Compose、Caddy 配置与示例环境 | `deploy/compose.yaml`、`deploy/.env.example`、`deploy/caddy/`、`apps/web-api/Dockerfile*`、`.dockerignore` | 空环境 `docker compose up` 按 migrate→api/worker 顺序健康；SSE 路径配置存在；`.env*` 不进镜像 |
| 6 | 实现 backup/restore 子命令 | `src/backup.ts` | 生成含 pg_dump/files/版本清单的单归档且不含环境变量/Key；恢复到隔离库校验通过 |
| 7 | 建立前端宿主接口、Web 构建目标、在线优先与能力白名单 | `src/host/`、`vite.config.ts`、`scripts/build-web.mjs`、`src/App.tsx` | Web 构建仅含主入口且无 Electron/IndexedDB 数据回退；未迁移入口不可达；桌面构建产物不变 |
| 8 | 建立 Web CI 与独立 E2E 包骨架 | `.github/workflows/web.yml`、`apps/web-e2e/`、密钥扫描脚本 | CI 使用 Node 22 + `pgvector/pgvector:pg18` 服务跑类型检查/集成测试/Web 构建/Key 扫描/冒烟 E2E |
| 9 | Compose 与桌面回归验证、部署文档初稿 | `docs/web-platform/`、README 相关章节 | 重启/重建容器后数据仍在；桌面 `npm run build` 通过；无 Key 与 Electron 依赖进入 Web 产物 |

## 6. 验收标准与风险

### 验收标准

- [ ] `packages/core`、`apps/web-api` 迁移与配置校验符合设计，非法数据库/公共地址/会话秘密配置会拒绝启动。
- [ ] `/healthz`、`/readyz` 正常与故障场景符合预期，错误响应不泄露路径、SQL、堆栈与密钥。
- [ ] 空环境按 README 配置后 `docker compose up` 可启动全部 5 个服务，migrate 先于 api/worker 成功退出。
- [ ] Web 构建仅产出主入口页面，静态资源经 gateway 可访问；未迁移能力入口隐藏且无假可用按钮。
- [ ] 权限与网络边界符合预期：api/worker/db 不暴露宿主端口，容器非 root，无默认口令或 Key 进入前端产物与镜像层。
- [ ] backup 归档可用于恢复到隔离空库/空卷，归档内不含 `.env` 与模型 Key。
- [ ] 未提前实现 Phase 2–10 的账号、笔记、模型、资料、学习等业务接口。
- [ ] 桌面现有构建、打包配置与根 `.env.example` 未被破坏。
- [ ] 自动化测试（core 单测、web-api 集成测试、CI 冒烟）与手动 `docker compose up` 验证通过。

### 风险与待确认

| 问题/风险 | 影响 | 建议默认处理 |
|---|---|---|
| PostgreSQL 非超级用户应用角色与扩展创建权限 | 迁移无法启用 `vector`/`pg_trgm` 或权限过度 | db 初始化阶段由管理员创建扩展并降权应用角色；在集成测试验证应用角色 DDL 权限；不确定处记为需确认 |
| Worker 镜像 Debian Python 版本（3.11）与 `python/requirements.txt` 兼容性 | 阶段 5/6 解析与嵌入依赖无法运行 | 本阶段构建并验证 worker 镜像可导入 PyMuPDF/pdfplumber/sympy；失败则固定安装 Python 3.12 |
| 修改 `vite.config.ts` 误伤桌面 5 入口构建 | Electron 打包回归 | Web 目标用独立 mode/参数分支，默认路径保持原输入；CI 同时跑桌面 build 检查 |
| Caddy 请求体上限需读取环境变量 | 与 API 限制不一致 | Caddyfile 使用环境占位符并由 Compose 注入同一 `LOGINOTE_MAX_UPLOAD_BYTES`，集成测试验证 413 |
| Playwright 加入根依赖污染桌面依赖 | 根 lockfile 与桌面脚本变化 | 放独立 `apps/web-e2e` 工程维护 devDependency |
| 本地模型资产未随仓库提供 | 后续检索阶段失败 | 本阶段仅声明 `models` 卷与文档，不下载模型；Phase 6 前由运维预置并用健康检查提示缺失 |
