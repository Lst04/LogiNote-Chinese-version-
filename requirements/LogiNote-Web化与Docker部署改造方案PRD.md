# LogiNote Web 化与 Docker Compose 部署改造需求方案

> **状态**：已确认需求方案（2026-12-17）。本方案已整合 grilling 确认的全部决策、需求表述优化、阶段 0 契约与 Spike 结论；**尚未开始阶段 1 代码实施**。
> **术语基线**：[GLOSSARY.md](../GLOSSARY.md)（工作区、笔记、学习项目、知识笔记、个人状态、资料、原件、资源、后台作业、学习任务、Agent 任务、AI 工作流、场景方案）。
> **决策记录**：[docs/adr/0001–0009](../docs/adr/)（架构级决策）与 [需求决策记录.md](./需求决策记录.md)（Q1–Q34 全部问答决议）。
> **阶段 0 契约产物**：[docs/web-platform/](../docs/web-platform/)（IPC 清单、数据映射、API 契约、环境变量、威胁模型、迁移 dry-run、Spike 结果）。

## 目录

- [一、背景、目标与范围](#一背景目标与范围)
- [二、现状与约束（事实校正）](#二现状与约束事实校正)
- [三、目标架构与技术选型](#三目标架构与技术选型)
- [四、领域模型与数据存储](#四领域模型与数据存储)
- [五、功能需求](#五功能需求)
- [六、接口与契约要求](#六接口与契约要求)
- [七、非功能需求](#七非功能需求)
- [八、配置、部署与运维要求](#八配置部署与运维要求)
- [九、桌面数据导入、导出与迁移](#九桌面数据导入导出与迁移)
- [十、分阶段实施计划与验收](#十分阶段实施计划与验收)
- [十一、风险与回滚](#十一风险与回滚)
- [十二、决策基线、假设与待验证事项](#十二决策基线假设与待验证事项)
- [附录 A：与原始方案推荐的主要差异](#附录-a与原始方案推荐的主要差异)

---

## 一、背景、目标与范围

### 1.1 目标

将 LogiNote 从 Electron 桌面应用扩展为**可自托管部署的 Web 形态**（Docker Compose，Linux 单机），同时让桌面端继续作为本地优先的主产品演进：

- 用户可通过浏览器访问自己的私有学习工作区（笔记、学习项目、资料、教材、复习与认知等）。
- 数据与服务端状态持久化在自托管服务器，关闭浏览器不中止长任务。
- 模型供应商与 API Key 只存在服务端，浏览器不接触 Key/baseURL，模型调用按业务工作流受控并计量。
- 多标签页、多设备、多用户场景下不静默丢失写入，账号之间数据隔离。
- 桌面端既有能力与构建回归不被破坏。

### 1.2 产品形态与版本关系

- **桌面端继续作为本地优先的主产品主线**：Web 是新增的部署形态，不是桌面端的替代品，也不冻结桌面端功能开发。
- 两端共用 React 前端与纯领域代码（`packages/core`），但**数据不互通、不做双向同步**：Web 服务器是 Web 数据的唯一权威；桌面数据只能通过一次性**单向导入**进入 Web，Web 只提供单向导出。
- 原先 `docs/mobile/multi-device-architecture.md` 中“桌面数据以本机为权威”的同步模型不适用于本方案，该文档已标注被 [ADR-0001](../docs/adr/0001-web-parallel-host-one-way-import.md) 取代；Android/移动端接入不在本次范围。
- 社区平台（`apps/community-api`、`apps/community-web`）继续独立演进，不并入本次镜像与数据库；Web 端不迁移桌面社区设备秘密与认证容器，不提供社区联动的首期实现。

### 1.3 用户模型与部署假设

- 目标为**单实例自托管**、Linux amd64 单机（Docker Desktop / WSL2 仅用于开发验证，v1 不承诺 arm64）；由运维人员掌管服务器与 `.env`。
- 首期用户规模为**小团队（个位数到十几人）**；默认关闭公开注册，账号由管理员创建并通过一次性激活码开通。
- v1 多用户语义：**每个账号恰有一个私有工作区**（界面显示「知识库」）；账号之间完全隔离；不建 `workspace_members`，不做共享工作区、实时协同编辑或多人长文共编。管理员只管理系统与账号，不通过 API 读取他人学习内容。
- 不要求端到端加密、高可用多副本、多实例横向扩容；浏览器端在线优先，不要求离线修改笔记。
- 模型供应商统一由实例管理员通过 `.env` 配置，所有用户共享同一套模型配置/Key；用户只能在服务端白名单内选择默认模型。若未来需要“每用户自带 Key”，需另立需求。

### 1.4 首个可部署版本与范围边界

- **首个可部署版本 = 阶段 1–2 垂直切片**：初始化/登录/激活、账号与私有工作区、笔记整库读写与 409 冲突、基础设置/画像聚合、笔记 JSON 导入导出、`.env` 模型配置与白名单元数据、计划生成/学习任务生成走服务端 workflow 端点与配额。
- 阶段 3（资料库/检索/异步任务）、阶段 4（教材/渐进学习）、阶段 5（简测/复习/认知/画像）在前一阶段验收后增量交付；不把阶段 0–5 绑成一个“首个可用”的一次性大交付。
- 阶段 6（Agent、STORM/联网研究、资源获取、本地 STT、H5P/S2 场景、社区联动等）**逐项单独立项与开关控制**；未立项/未迁移的能力在 Web 端按能力白名单隐藏，不注册路由，不显示假可用入口。
- 首个 Web 版本只构建主入口（`index.html`）；论证编辑器、资源工作台、认知、Mermaid 等其余 4 个 Vite 入口后续阶段改为路由页/抽屉/标签页。
- **明确不做/后置**：带认证的资源浏览器、服务端任意 URL 抓取（SSRF 风险）、STORM/网页研究、教材联网证据读取、本地 STT 首期实现、H5P/S2 场景首期实现、社区合并、桌面双向同步、公开注册、邮件找回、MFA、计费/价格表 UI、多实例横向扩容。

---

## 二、现状与约束（事实校正）

> 以下事实经 2026-12-17 核对代码库与阶段 0 静态提取确认；与原调研文档不一致处已在括号中校正。

### 2.1 技术栈与规模

- 前端：React 19 + TypeScript SPA，Vite 6 构建 5 个 HTML 入口（`index.html`、`argument-editor.html`、`resource-workbench.html`、`cognition.html`、`mermaid-renderer.html`），Tailwind CSS 4、Zustand、MDXEditor/CodeMirror、ECharts、Three.js、Mermaid、KaTeX。
- 桌面：Electron 35（内置 Node 22），主进程/preload/Worker 由 esbuild 打包为 CJS（`dist-electron/`）；`npm run electron` 依次构建前端、Electron 并启动；`electron-builder.yml` 仅配置 Windows NSIS 安装包。
- 规模：`src/` 约 1505 个文件，其中 `src/services/` 约 889、`src/components/` 约 272、`src/electron/` 约 170；`src/electron/main.ts` 3484 行。
- IPC 规模：字面 `ipcMain.handle/on` 注册 **225** 处，另有 **15** 处通过包装 `ipc.handle` 注册（`sceneInteractionPackIpc.ts`、`interactiveFigureSandbox.ts`、`h5pHost.ts`），**实际 handler 共 240 个**；`preload.ts` 另含 25 个无对应 handler 的事件通道（旧主进程→渲染进程推送）。
- `window.electronAPI` 直写字面出现在 14 个文件，但**渲染进程中有 82 个文件**通过 `(window as any).electronAPI` 或类型断言访问宿主能力（57 个在 `services`、20 个在 `components`、5 个入口文件）——宿主耦合比原调研估计更宽。
- 现有独立子工程：`apps/community-api`（Node + PostgreSQL **18** + 版本化 SQL 迁移；手写 `node:http` 路由；`node:crypto` scrypt、Cookie/CSRF/Origin/幂等/限流模式；`node --test` 串行测试）、`apps/community-web`、`apps/android`（Capacitor，本地使用，无账号/云同步）。
- 根 `package.json` 没有 `engines` 与 npm workspaces；无 `.github`/CI；无 Dockerfile/Compose；423 个 npm scripts、`scripts/` 下约 780 个专用检查脚本；Playwright 不是根 devDependency（部分浏览器脚本依赖本机 Chrome/Playwright）。
- 目标 Node 版本为 **22.18+**（README、community-api 一致）；当前开发机为 Node v26.14.0，仅可作纯 TS 开发，容器/CI 以 Node 22 为准。

### 2.2 渲染进程与主进程边界

- 渲染进程负责界面、编辑、图谱、交互状态和大量业务编排；主进程负责本地文件读写、模型供应商转发与流式响应、文档解析与 RAG、教材/渐进学习持久化、Agent 任务/审计、本地 STT、SymPy、Mermaid、H5P、交互图沙箱、社区连接、系统对话框、自动更新等。
- 主进程假定渲染进程可信：90 处 `event.sender`/窗口归属检查、单实例锁、单写者假设；没有登录、会话、跨用户授权。
- 模型调用现状：42 个 workflow（`src/workflows/workflowRegistry.ts`）的提示词、记忆/RAG 上下文组装、供应商/模型选择、输出预算、thinking 策略与工具续接主要在渲染进程（约 57 个渲染进程文件引用 LLM 服务层）；`LlmIpcRequest` 每次携带 `provider.apiKey/baseURL` 给主进程转发；主进程只做转发与开关校验。`apiType` 有 4 种：`openai-compatible`、`anthropic`、`gemini`、`ollama`。
- 浏览器回退模式存在：无 Electron 时笔记写 IndexedDB（`LogiNoteVaultDB`）、个人状态写 localStorage；主进程能力全部不可用。它不能当作 Web 后端基础，Web 构建将禁用该回退。
- `vaultFsService.ts`（52 行）与 `userStateService.ts`（291 行）中的序列化/校验是可复用的纯函数（无 DOM/Electron 依赖），提取到 `packages/core`。

### 2.3 数据存储现状

当前**没有数据库**，完全是 JSON + Markdown 文件：默认数据根为 Electron `userData`，可通过 `~/.logi-note/storage-config.json` 整体改路径（`src/electron/main.ts:656-757`）。

| 位置 | 内容 | 性质 |
|---|---|---|
| `vault/metadata.json` + `vault/notes/{noteId}.md` | 可分享笔记元数据白名单（`SHARABLE_NOTE_FIELDS`）+ 正文 Markdown | 核心笔记数据 |
| `vault/scene-skills/` | 场景 Skill 包 | 用户资产（阶段 6） |
| `user-state/` 顶层 22 个 JSON（`USER_STATE_FILES`）+ 子目录（`textbook-jobs/`、`progressive-learning/`、`progressive-derived/`、`learning-preparation/`、`h5p/`、`cognition-materials/`） | 个人笔记状态、画像、设置、模型配置、学习事件/复习记录、风格/词云、复盘统计、认知库与向量、资源状态、Agent 会话/任务/审计/检查点/操作/草稿、场景审计等 | 用户私有状态与生成任务 |
| 数据根 `documents/`、`rag-index/`（`manifest.json`、`chunks-{id}.json`、`structured-{id}.json`、`knowledge*.json`、`entity-catalog.json`、`knowledge-settings.json`、论证/实体图等） | 上传原件、资料清单、分块、结构化正文、知识/论证/实体图、网页快照 | 原始资料与生成结果混合体，**不能一律当缓存丢弃** |
| `note-embeddings.json`、`textbook-reference-embeddings.json`、`personal-cognition-vectors.json` | 向量索引 | 派生索引（记录模型/版本，可重建） |
| 数据根 `scene-interaction-packs/`、`h5p/packages/`、`user-state/h5p/`、交互图附件 | 已安装包、H5P 进度、交互图附件 | 用户资产（阶段 6） |
| `~/.logi-note/storage-config.json`、`vault-pending-snapshot.json`、`pending-note-index-cleanup.json`、`resource-auth-containers.json`、`community-device.json` 等 | 路径配置、事务/清理日志、认证容器、社区设备秘密 | 不迁移/废弃 |

- 核心数据模型以 `NoteItem` 为中心：`noteType` 为 `'project' | 'knowledge'`，通过 `parentId`、`tags/aliases/links/backlinks`、`planMeta/planOutcome/dueDates`、`resources`、`argumentDocs`、`textbook` 等字段表达学习项目、知识点、计划与教材清单；`NoteItem` 拆为可分享字段（`SHARABLE_NOTE_FIELDS`）与个人状态字段（`USER_STATE_FIELDS`，如 `pinned`、`isFavorite`、`color`、`dsrState`、`questions`、`learningReviewRecords`、`textbookReadingState` 等，以及 `argumentFlowStructures`）。
- 文档、分块、图结构、Agent 会话、认知条目、任务等各自是独立聚合，整文件 JSON 覆盖读写，没有跨实体事务、并发控制或权限边界。

### 2.4 密钥、配置与原生依赖

- 模型供应商配置与 API Key 以**明文**保存在 `user-state/llm.json` 并缓存到渲染进程 localStorage；`safeStorage` 只用于社区设备秘密；每次模型请求由渲染进程携带 `provider(apiKey/baseURL)` 经 IPC 发给主进程。
- 根 `.env.example` 当前是旧 Gemini/AI Studio 与桌面社区发布变量（`VITE_COMMUNITY_WEB_URL`、`VITE_COMMUNITY_RELEASE_ENABLED`、`LOGINOTE_COMMUNITY_API_URL`、`LOGINOTE_COMMUNITY_WEB_ORIGIN`、`GEMINI_API_KEY`、`APP_URL`）；`main.ts:1042` 读 `LOGINOTE_COMMUNITY_*`，README 要求桌面正式发布按 `.env.example` 配置——**不得直接覆盖**。
- 原生依赖：`@xenova/transformers` ^2.17.2 + `onnxruntime-node` 1.14.0（多语言 MiniLM）；Python 依赖见 `python/requirements.txt`（`sympy`、`antlr4-python3-runtime`、`PyMuPDF`、`pdfplumber`）；另有 `pdf_extract.py`、`material_visual.py`、`sympy_server.py`、`stt_server.py` 等。
- 桌面端单实例、单用户、窗口可信、单写者；没有多标签页写冲突、任务租约、幂等或重放保护。

---

## 三、目标架构与技术选型

### 3.1 目标架构

采用**模块化单体 API + 独立 Worker + PostgreSQL 18 + 文件对象存储（BlobStore）**，不拆微服务，不引入 Redis：

```text
浏览器（React SPA，构建期宿主目标 web，复用现有界面与领域类型）
   │ HTTPS（或内网 HTTP）：REST /api/v1 + SSE（模型流、Job 进度）
   ▼
Gateway（Caddy）
   ├─ 托管 SPA 静态资源
   └─ 反向代理 /api、SSE（flush_interval -1）、限制上传大小；可选自动 HTTPS
   ▼
API（Node 22 + TypeScript，Fastify + Zod + pg 原生 SQL，模块化单体）
   ├─ 初始化/认证/会话/激活码/账号管理
   ├─ 工作区、笔记（整库读 + 增量写/版本 409）、user-state 聚合
   ├─ 模型元数据与 workflow 网关、配额与 llm_usage
   ├─ 笔记 JSON 导入/导出、未来资料上传/下载
   └─ 入队 pg-boss 后台作业
   ▼
PostgreSQL 18 + pgvector（独立 loginote 库）     共享 files Volume（内容寻址原件/附件/生成物）
   ▲
Worker（Node 22 + Python 3 + ONNX，pg-boss 消费者）
   ├─ 文档解析/分块/向量化/RAG/论证与实体图
   ├─ 教材/渐进学习/计划等长任务
   ├─ 受限解析子进程（Python/SymPy/ONNX）与维护清理
   └─ 模型缓存 models Volume
```

- **服务端权威**：权限、审批、模型、关键状态和后台任务的权威在服务端；所有身份/工作区从会话推导，不信任客户端传来的 `ownerId/accountId/workspaceId/provider/key`。
- **不 import/不安装 Electron**：服务端与 Web 构建不得依赖 Electron；可复用的纯类型/纯函数迁入 `packages/core`，文件读写/IPC/窗口由新适配层替代。
- **AI 契约**：浏览器永不向服务端传 `systemPrompt`、供应商、`baseURL` 或 API Key。对外暴露的是按 `workflowId` + 类型化领域输入寻址的 workflow 端点（同步交互式）与服务端 Job/业务端点（长任务/改状态流程）（见 [ADR-0002](../docs/adr/0002-ai-workflow-contract.md)、[ADR-0006](../docs/adr/0006-web-model-governance.md)）。
- **不引入 Redis**：异步任务用 PostgreSQL 内的 pg-boss（独立 schema）；v1 单 Worker 实例，后续可按租约扩展。
- **在线优先**：所有用户状态与后台任务持久化在服务端；浏览器关闭不中止教材/资料索引等任务；交互式模型流可随连接取消，长任务必须支持重连、查询和停止。

### 3.2 技术选型基线（锁定）

| 项 | 选型 | 依据 / 说明 |
|---|---|---|
| 数据库 | **PostgreSQL 18 + pgvector**（`pgvector/pgvector:pg18`，已验证 `vector 1.0.0`） | 与仓库现有 community-api 的 PG18 运维经验对齐；独立 `loginote` 库与非超级用户角色，不与社区库/表混用 |
| 数据访问 | `pg` + 版本化 SQL 迁移 + 类型化 Repository；**不引入 ORM** | 与现有大量手写领域类型兼容 |
| API 层 | **Fastify + Zod**（Zod schema 放 `packages/core` 与前端共享） | 路由/上传/SSE/校验；数据库仍 `pg` 原生 SQL |
| 队列 | **pg-boss**（PostgreSQL 内，独立 schema；已验证 12.42.1 在 PG18/Node22 下可用） | 重试/租约/调度/归档开箱即用；不引入 Redis |
| 密码哈希 | **`node:crypto` scrypt**（沿用 `apps/community-api/src/security.ts` 的 OWASP 32MiB 配置） | 无原生依赖；偏离原方案的 Argon2id |
| 运行时 | API/Worker/CI 固定 **Node 22.18+**（`node:22-bookworm-slim` 已验证 v22.24.0）；Worker 另装 Python 3 与 `python/requirements.txt`；上游 ONNX 依赖见下 | 与 README/community-api/Electron 35 一致 |
| 嵌入运行时 | `onnxruntime-node@1.14.0` + `@xenova/transformers@^2.17.2`，Worker 侧以 `sharp@0.33.5` override 并提供本地模型（`models` Volume） | 阶段 0 Spike：原生栈可在 Node 22 Linux 加载；默认旧 `sharp` 的 install 会下载 libvips 失败；HuggingFace 不可达，不得依赖运行时下载 |
| 网关 | **Caddy**（`caddy:2-alpine`）；默认对外 8080 明文 HTTP，另提供可选自动 HTTPS 配置 | SSE 需 `flush_interval -1`（已验证）；适配 localhost/内网/已有反代 |
| 仓库布局 | 新建 `apps/web-api` 独立 npm 工程（自带 `package.json`/lockfile，提供 api/worker/migrate 三入口）与 `packages/core`（纯领域代码）；**不引入 npm workspaces** | 与 `apps/community-api` + `packages/community-contracts` 形态一致；不影响桌面打包与 423 个脚本（[ADR-0004](../docs/adr/0004-repo-layout-no-npm-workspaces.md)） |
| 前端宿主 | 同一 React 前端，构建期宿主目标 `web` / `electron`；`src/host/` 适配接口，Web 走 HTTP/SSE、Electron 走 IPC | Web 构建禁用 IndexedDB/localStorage 回退与 Electron 分支；桌面端不受影响（[ADR-0005](../docs/adr/0005-web-host-target-online-first.md)） |
| 路径策略 | 服务端只认 storage key，不接受任意本地路径；文件原件 SHA-256 内容寻址；BlobStore 抽象默认本地 Volume，后续可换 S3/MinIO | 多实例前必须完成对象存储与数据库会话设计；v1 不承诺横向扩容 |
| 数据备份 | `apps/web-api` 的 `backup`/`restore` 子命令：`pg_dump` + `files` 卷快照 + 版本清单；不内置调度与加密 | 归档不含模型 Key；运维负责目录权限/磁盘加密与 cron；见第八节 |
| 测试/CI | 聚焦 Web 范围的 GitHub Actions：类型检查 + `node --test` 集成（`pgvector/pgvector:pg18` service container）+ Playwright 冒烟 E2E + Key 扫描；桌面脚本仍本地/手动回归 | 不把 780 个桌面脚本塞进 CI |

### 3.3 路径选择说明

- 采用 **Web 原生分层迁移**：新建 API/Worker/PG/文件存储，抽取共享领域类型与纯函数，按垂直业务块迁移，前端复用现有 React 界面并替换宿主适配。
- 不采用“把 240 个 IPC 原样变成 HTTP/WS RPC 桥接”的兼容宿主方案：渲染进程可信假设被保留，且文件并发/认证/密钥隔离/任务租约仍需返工。
- 不在容器里跑 Electron + 远程桌面：不是真正 Web 应用，不满足移动/多人/可运维约束。

---

## 四、领域模型与数据存储

### 4.1 术语（详见 [GLOSSARY.md](../GLOSSARY.md)）

- **工作区 (Workspace)**：一个账号的私有学习数据容器，包含其全部笔记、资料、生成物与任务；v1 中每个账号恰有一个，界面显示为「知识库」。
- **笔记 (Note)**：工作区中的学习内容记录，分为**学习项目 (Project)** 与**知识笔记 (Knowledge Note)**（沿用 `noteType: 'project' | 'knowledge'`）。
- **个人状态 (UserState)**：用户附着在笔记/工作区上的私有学习状态（置顶、收藏、DSR 复习状态、问题、复述记录、阅读位置等），与可分享笔记内容分离。
- **资料 (Document)**：资料库中的来源条目，带元数据、解析状态和项目绑定；**原件 (Original File / Blob)** 是上传的不可变原始字节，按内容哈希寻址；**资源 (Resource)** 是挂在笔记上的引用（资料、网页或工作区产物）。
- **后台作业 (Job)**：服务端持久化、独立于浏览器运行、可重试与取消的异步执行单元；**学习任务 (StudyTask)** 是用户计划中可完成/改期/记录进度的事项；**Agent 任务 (Agent Task)** 是 Agent 执行、含工具调用与审批的任务。
- **AI 工作流 (Workflow)**：有固定标识与服务端定义的 AI 生成操作，持有提示词模板、供应商/模型绑定与预算，客户端只按标识传入类型化领域输入。
- **场景方案 (Scene Plan)**：S2 场景画布保存的完整设计（模板、内容、参数与连线），避免与「工作区」混淆。

### 4.2 工作区与租户隔离

- `workspaces(id, owner_user_id, name, created_at, updated_at)`；v1 不建 `workspace_members` / 角色成员表，后续若立项共享工作区再迁移增加。
- 所有租户数据表必须带 `workspace_id`（必要时同时带 `user_id`）；唯一约束、列表、搜索、下载、任务结果、事件流与按 id 读取都必须包含租户过滤；不信任客户端提交的 owner/account/workspace 字段。
- 管理员默认只管账号与系统，不通过 API 读取他人学习内容。

### 4.3 核心表结构（核心实体规范化 + 嵌套对象 JSONB）

| 分组 | 表 | 关键内容 |
|---|---|---|
| 账号与租户 | `users`、`sessions`、`workspaces`、`user_settings` | 密码哈希（scrypt）、状态、会话 token 哈希、CSRF、到期/撤销；工作区所有者；按 `(user_id, workspace_id, kind)` 的 versioned JSONB 聚合 |
| 笔记 | `notes` | 主键 `(workspace_id, id)`，保留旧 note id；`title`、`content`、`note_type`、`parent_id`、`created_at`、`updated_at`、`version`、`deleted_at`、`schema_version`、`data jsonb`、`legacy jsonb` |
| 个人笔记状态 | `note_user_states` | `(workspace_id, note_id, user_id, data jsonb, version, updated_at)`；保存 `USER_STATE_FIELDS` 与 `argumentFlowStructures` |
| 学习与认知 | `learning_episodes`、`review_records`、`cognition_items`、`cognition_relations`、`learning_events` | 追加型学习事件/复习记录/流统计；认知条目与关系（保留 id/revision）；需要统计/检索的单独落表 |
| Agent | `agent_sessions`、`agent_messages`、`agent_tasks` 等（阶段 6） | 会话、消息序号、工具调用与审批状态、增量追加 |
| 文件与资料 | `files`、`documents`、`document_note_bindings` | 文件校验和、大小、MIME、存储 key；资料清单/分类/解析状态/项目绑定 |
| 检索 | `document_chunks`、`note_chunks` | 精确片段、原文定位 `locator jsonb`、向量（pgvector）、嵌入模型名/版本/维度、源版本；重建按版本隔离 |
| 生成物 | `generated_artifacts` | 教材正文、渐进课程页面、结构化资料、论证图/实体图、教材/渐进/场景产物等：`kind` + `schema_version` + JSONB 或文件引用 |
| 任务与运维 | `jobs`（pg-boss schema）、`llm_usage`、`import_runs`、`audit_logs` | 幂等键、状态、重试/租约/进度；按用户/工作区/workflow/provider/model/输入输出 token/状态/延迟/requestId 记录用量；导入来源指纹与回执；关键操作审计 |

### 4.4 笔记字段映射

- `notes` 表列：`workspace_id`、`id`、`title`、`content`（来自 `vault/notes/{id}.md`）、`note_type`、`parent_id`、`created_at`、`updated_at`、`version`、`deleted_at`、`schema_version`、`data`、`legacy`。
- `data` 保留其余可分享字段：`generatedContentBlocks`、`textbook`、`projectRole`、`tags`、`aliases`、`links`、`backlinks`、`dueDates`、`planMeta`、`planOutcome`、`resources`、`referenceSources`、`argumentDocs`（不重复存放已提升为列的高频查询字段）。
- `legacy` 保存导入时不认识的旧字段，后续写入不得丢失；完整字段映射见 [docs/web-platform/data-mapping.md](../docs/web-platform/data-mapping.md)。

### 4.5 `user-state` 三类落库（[ADR-0008](../docs/adr/0008-user-state-persistence-model.md)）

1. **追加型事件/记录**（学习事件、复习记录、流统计事件、Agent 审计等）：append-only 表 + 客户端稳定事件 id 做幂等，不覆盖历史。
2. **可共享设定/聚合**（profile、settings、风格分析 `style_raw`/`style_snapshot`/`style_trend`、wordcloud、resource_state、knowledge_lifecycle、Agent 检查点/草稿等）：`user_settings` 按 `(user_id, workspace_id, kind)` 一行 JSONB + `version`，条件更新，冲突 409。
3. **笔记级个人状态**：`note_user_states`，随笔记读取合并返回，按笔记维度带 `version`。
- **LLM 供应商配置与 Key 不进入用户状态/数据库**：来自 `.env`；用户设置最多保存白名单内的默认模型偏好（`llm_preference`）；`user-state:save-llm` 与供应商编辑在 Web 端废弃/隐藏。

### 4.6 文件、向量与任务数据

- 文件原件按 SHA-256 内容寻址存入 `files` Volume（BlobStore 抽象），DB 保存引用与元数据；删除走延迟 GC，避免误删共享内容；原件校验和导入后保持不变。
- 向量与分块记录嵌入模型名/版本/维度与源版本；可重建索引按新模型重排。`structured-*`、论证/实体图、教材/课程、场景包等可能包含人工审阅或昂贵生成结果的内容作为 `generated_artifacts` 版本化保留，**不能静默丢弃**。
- 计划/截止日期继续保留 `YYYY-MM-DD` 日期语义并存用户时区；服务端判定“今天/到期”必须使用用户时区，不能用服务器本地时间。
- 中文全文检索：不假设默认 `tsvector` 分词效果；初版延续语义向量检索，并用 `pg_trgm` 做标题/关键词匹配。
- 现有 note id、document id、项目绑定、认知条目 id 原样保留；`[[标题]]` 链接语义不变。

### 4.7 并发与一致性

- 所有可写实体（笔记、笔记个人状态、user-state 聚合、设置）都有服务端维护的 `version`；写入必须在事务内按 `expectedVersion`/`baseVersions` 条件更新，不匹配返回 **409 `version_conflict`**（带冲突 id 与当前版本）。
- 批量保存必须按工作区、用户事务化，并保留 `Idempotency-Key`；设置幂等键后同一请求重试返回首次结果，不重复写入/计费。
- 禁止整库快照覆盖写、字段级自动合并或静默 last-write-wins；前端冲突处理见 §5.3。
- 后台任务带幂等键、租约/心跳、重试上限与取消状态；同一文档/模型版本/提示词版本不重复计费。
- 删除笔记为软删除（`deleted_at`）；导入/Job 等操作记录 `import_runs`/审计日志。

---

## 五、功能需求

> 标记说明：**必须（MUST）** 为验收硬要求；“应（SHOULD）”为默认必须实现但允许在阶段验收时说明例外；阶段编号对应第十节。

### 5.1 FR-1 账号、初始化与认证（阶段 1）

- **初始化**：空库启动时，仅当 `LOGINOTE_BOOTSTRAP_ADMIN_EMAIL` 与 `LOGINOTE_BOOTSTRAP_ADMIN_PASSWORD` 均存在时创建管理员及其私有工作区；已有用户后忽略这些变量并打印警告；**绝无默认密码/默认账号**。
- **账号开通**：默认关闭公开注册。管理员在后台创建账号（pending 状态），生成**一次性激活码**返回（仅显示一次；32 随机字节、只存哈希、默认 7 天过期、使用一次即失效）；用户在激活页提交激活码并设置自己的密码（12–128 字符）后完成激活并登录。
- **找回/重置**：v1 不做邮件找回；管理员可为账号重新生成激活码（撤销旧码）用于重置密码；停用账号立即撤销其全部会话；支持重新启用。
- **登录/会话**：本地账号（email + 密码），密码用 `node:crypto` scrypt（同 community-api OWASP 32MiB 配置）；登录/激活/敏感写接口限流；失败统一返回 `401 authentication_failed`，不暴露账号是否存在。
- **会话安全**：Cookie `__Host-loginote_session`（HTTPS，`HttpOnly; SameSite=Lax; Secure; Path=/`）或 `loginote_session`（HTTP localhost/内网，不设 Secure），由 `LOGINOTE_PUBLIC_URL` 协议决定；会话 token 只存 SHA-256 哈希；默认 30 天绝对过期（`LOGINOTE_SESSION_TTL_DAYS` 可调）；每会话一个 CSRF token（`X-CSRF-Token`）；所有非 GET 请求校验 `Origin`，已认证变更请求校验 CSRF。
- **角色**：`admin` 与 `member`；管理员 API 只管理账号与系统，不提供读取他人学习内容的接口。

### 5.2 FR-2 工作区与用户状态（阶段 1–5）

- 每个账号自动拥有一个私有工作区（创建账号/激活时创建），v1 无多工作区切换 UI。
- 版本化聚合提供 `GET/PUT /api/v1/user-state/:kind`（`kind` 为 `settings`、`profile`、`knowledge_lifecycle` 等，按阶段开放）：`{ kind, value, version }`；`PUT { value, expectedVersion }` 条件更新，冲突 409；不存在时返回默认值与 `version: 0`。
- 写入/读取 `settings` 时服务端剥离 `localOnly`、`enableEncryption`、`encryptionPassword`、`cloudSyncEnabled`，不接受 Web 端持久化这些字段。
- 追加型记录（学习事件、复习记录、流统计、Agent 审计）在对应阶段提供 append 端点，以客户端稳定事件 id 幂等。
- 新用户的首个工作区可写入欢迎/引导笔记（可选，不创建演示账号）；`migrate` 不创建演示账号。

### 5.3 FR-3 笔记读写、并发与导入导出（阶段 1）

- **读取**：`GET /api/v1/notes` 返回当前用户工作区所有未删除笔记，合并当前用户 `note_user_states`（语义同桌面 `mergeNote`），保留现有字段名与旧 id，每篇带 `version`；可同时返回 knowledge lifecycle。v1 **不做**分页/正文按需加载（待有性能证据后再引入）。
- **增量写**：`POST /api/v1/notes/delta`（`Idempotency-Key` 必填）沿用现有 `VaultNotesDelta` 形态（`upserts`/`removed`/`derivedLinks`/`knowledgeMerges`），补充 `baseVersions`（每个涉及 id 的期望版本；`null` 表示期望不存在）。服务端在单事务内校验全部基版本：任一不匹配整体不写入并返回 `409 version_conflict`；成功则拆分可分享/个人字段、写入/软删除、递增版本并返回新版本映射。
- **个人状态补丁/阅读位置**：提供 `POST /api/v1/notes/personal-state` 与 `POST /api/v1/notes/reading-positions`（语义对应桌面 `vault:save-personal-state`、`vault:save-reading-positions`），写入当前用户的 `note_user_states` 并带版本条件更新。
- **冲突 UX**：不自动字段合并、不静默覆盖；收到 409 时暂停该笔记自动保存并弹窗，提示“重新加载最新版本（可先将本地草稿复制/另存为副本）”或“另存为副本”；同浏览器标签页通过 `BroadcastChannel` 通知刷新，跨设备靠窗口聚焦/可见时重新拉取；v1 不引入变更推送 SSE（SSE 只用于模型流与 Job 进度）。
- **笔记 JSON 导出/导入（阶段 1）**：沿用桌面 `NoteBackupPanel` 格式（`NoteItem[]`，≤50MB，1–10,000 篇，重复 id 拒绝；`parseNoteJsonBackup`/`noteBackupPreview` 在 `packages/core` 复用）。服务端提供导入预览与事务恢复端点：`mode: 'missing'`（默认，只补缺失 id）或 `'replace'`（显式确认后覆盖同 id）；请求带 `Idempotency-Key`；拆分可分享字段入 `notes`、个人字段入当前用户 `note_user_states`，保留旧 id 与链接/父子引用，未知旧字段入 `legacy`，返回 `{ added, replaced, skipped }`。只能导入到用户自己的私有工作区。
- 所有笔记/导入接口必须做租户过滤与越权测试。

### 5.4 FR-4 模型配置、AI workflow 与用量配额（阶段 2）

- **服务端配置**：供应商、baseURL、API Key、模型白名单、默认模型与 workflow 绑定全部来自服务端 `.env`（或等价环境注入）；支持 4 种 `apiType`（`openai-compatible` / `anthropic` / `gemini` / `ollama`）；workflow 无显式绑定时回落默认供应商/默认模型；启动时校验格式与互引用；模型配置缺失/无效时只禁用 AI 能力并在界面明确提示，不阻塞笔记使用。
- **非敏感元数据**：`GET /api/v1/llm/config` 只返回 `available`、`defaultProvider`、`providers[{id,name,models,defaultModel,visionModels}]`、`workflows`、`defaultModelWhitelist`、`missingReason`；**绝不返回 Key/baseURL/原始配置**。Web 设置页移除供应商编辑与 Key 输入，只保留白名单内默认模型选择（`llm_preference`）。
- **workflow 网关**：`POST /api/v1/ai/workflows/:workflowId/stream`（`Idempotency-Key` 必填，需 CSRF/Origin，SSE）。请求体为该 workflow 的类型化领域输入（由 `packages/core` schema 校验），**不接受** `systemPrompt`、`provider`、`baseURL`、`apiKey`、任意 `model`；服务端负责读取上下文/记忆、渲染提示词模板、供应商/模型选择、预算与输出上限、配额、用量记录与错误映射。
- **阶段 2 开放范围**：仅已迁移 workflow（计划生成 `plan-generation`、学习任务生成 `study-task-generation`）；其余 `workflowId` 返回 404 且 Web UI 隐藏入口。不暴露通用 `llm:request` 代理。
- **SSE 协议**：首个事件 `stream` 返回 `{ streamId }`，后续 `chunk`（沿用现有 `StreamChunk` 语义：`content`/`diagnostics`/`activity`/`response`）、`end`、`error`；心跳每 15s；取消用 `POST /api/v1/ai/streams/:streamId/cancel` 或断开连接；取消后在下个检查点停止上游调用，不继续计费。
- **用量与配额**：每次模型调用写一条 `llm_usage`（user/workspace/workflow/provider/model/input tokens/output tokens/状态/延迟/requestId）；阶段 2 起实施每用户并发上限、每用户请求速率上限与每用户月度 token 配额（`.env` 可配，默认保守值；0=不限）；超限返回明确的 `429 quota_exceeded`（带 `Retry-After`）；同一请求重试不重复扣费；v1 不做价格表/计费/账单 UI。
- **服务端 Job**：长任务/改状态流程通过业务端点创建 Job（阶段 2 预留，后续阶段使用）：`GET /api/v1/jobs/:id`、`POST /api/v1/jobs/:id/cancel`；Job 带幂等键、租约/心跳、重试上限与取消状态；同一业务幂等键不重复调用/计费；进度查询/SSE 见阶段 3+。

### 5.5 FR-5 资料库、检索与异步任务（阶段 3）

- 浏览器文件上传/下载（流式；单文件默认 200 MiB、单工作区总配额默认 5 GiB，均可由 `.env` 配置，超限 413；网关 body 上限与 API 校验一致；MIME/magic bytes 校验）；服务端只认 storage key，不接受任意本地路径；原 `loginote-document://` 改为鉴权文件内容/预览接口（防路径穿越，按工作区校验）。
- 资料清单、分类、项目绑定（`documents`/`document_note_bindings`）；上传原件 SHA-256 内容寻址，导入/复制后校验和不变。
- 解析 → 分块 → 向量化 → 检索为持久后台作业：上传后返回 Job；任务状态、重试、取消、恢复可查询；API/Worker 重启后任务可恢复或明确标记失败；取消后不再调用模型；检索引用可定位原文（`locator`）；跨工作区不可见；向量记录嵌入模型/版本/维度；旧 `rag-index` 可重建索引重建，结构化正文/论证图/实体图按 `generated_artifacts` 保留（见 [data-mapping.md](../docs/web-platform/data-mapping.md)）。
- 解析在受限 Worker 子进程中执行（超时/内存/并发限制；解压炸弹/路径穿越校验）；上传解析不与 API 进程同权限/同生命周期。

### 5.6 FR-6 教材与渐进学习（阶段 4）

- 教材/渐进课程生成 Worker 化、任务持久化、停止/继续、生成物存储（`generated_artifacts`）；关闭页面后任务继续；重新打开能看到进度与结果；停止后不继续调用模型；服务重启不重复生成已完成章节；进行中的桌面任务导入为「已中断/待确认」，不自动续跑。
- 教材/渐进学习数据与产品包迁移、只读预览与导出；交互图/H5P/S2 等浏览器沙箱能力未就绪前不启用；教材联网证据读取/外部 URL 抓取不在本期范围（入口隐藏）。
- Mermaid 改前端渲染（不依赖服务端渲染服务/HTTP 接口）。

### 5.7 FR-7 核心学习闭环（阶段 5）

- 简测生成与作答、复述与复习、DSR 排期、认知块/关系及“预览 → 确认写入”、画像/掌握度读模型；确认前不落库；多标签下复习记录/学习事件不重复累计。
- 导入对应桌面状态（`personal-cognition.json`、`learning-episodes.json`、`mastery-timeline.json`、`flow-review-statistics.json`、`style-*.json`、`style-wordcloud.json` 等），导入后已有复习进度不丢失；无权限/越权场景被拒绝。
- 报告导出改为浏览器下载（Blob），不再使用系统保存对话框。

### 5.8 FR-8 Agent 与高级能力（阶段 6，按价值逐项取舍）

- Agent、STORM/联网研究、资源获取/资源浏览器、本地 STT、H5P/S2 场景、交互图沙箱、社区联动均不在首个浏览器版本；每项需单独立项、功能开关与安全评审后才开启。
- 开启后的 Agent 必须服务端执行会话/工具/审批/预算：工具调用和写入由服务端做权限检查，用户确认不能被提示词绕过，后台任务和审批跨刷新持久化。
- **SSRF 约束**：任何服务端 URL 抓取/研究能力必须禁止私网、回环、链路本地与云元数据地址，防 DNS 重绑定与重定向绕过，并使用出站代理白名单；默认关闭，安全评审后再开。v1 不实现任何服务端 URL 抓取。
- **插件/代码执行隔离**：Markdown/富文本/交互图/H5P/S2 按不可信 HTML/JS 处理；使用 CSP、转义/清洗与**独立源 sandbox iframe**（不授予应用会话 Cookie 或同源访问权）；服务端只做结构与哈希校验，**绝不执行插件 JS**。
- 本地 STT 后续改为浏览器录音上传识别（不部署本地 STT 服务）；社区保持独立平台，Web 端不迁移桌面设备秘密，后续重新绑定/登录。

### 5.9 FR-9 前端宿主、能力门禁与设置（阶段 1 起）

- 构建期宿主目标（`web` / `electron`）：`src/host/` 定义宿主适配接口，Web 实现走 HTTP/SSE，Electron 实现走现有 IPC；桌面构建不变。逐步把 82 个引用 `electronAPI` 的渲染进程文件迁到适配层，不在 Web 构建包含 Electron 分支。
- Web 构建禁用 IndexedDB/localStorage 浏览器回退：服务器不可达时明确报错，不静默写本地；在线优先，不做离线编辑。
- 首版 Web 只构建主入口；其余 4 个 Vite 入口后续阶段改为路由页/抽屉/标签页。
- 能力白名单/构建期功能开关：只显示当前阶段已迁移的能力，未迁移入口隐藏且不注册路由（直接访问返回 404/重定向）；不显示假可用按钮。
- Web 设置页清理：
  - 移除本地数据目录操作（打开数据目录、修改路径、扫描恢复、重置）；
  - 移除模型供应商编辑与 API Key 输入（只读供应商/模型白名单 + 白名单内默认模型选择）；
  - `localOnly`、`enableEncryption`、`encryptionPassword`、`cloudSyncEnabled` 不显示、不持久化，服务端 DTO 剥离/忽略；
  - 保留笔记 JSON 导出/恢复；文案改为“自托管服务端存储”，并说明调用云端模型时的数据流向；不再宣称 Web 端“纯本地/本地优先”。
- 桌面端 UI 与原有语义保持不变。

### 5.10 FR-10 桌面数据导入、导出与迁移

- 桌面数据只能**单向导入** Web；导入 ≠ 同步；Web 端不提供桌面格式的反向同步/状态重建。
- 首个里程碑（阶段 1–2）只提供笔记 JSON 导入/导出（见 FR-3），不阻塞在完整目录导入器上。
- 完整桌面目录导入器（阶段 3+ 实现，阶段 0 已定契约）：
  - 由 `apps/web-api` 一次性入口/子命令执行（`docker compose run --rm` + 只读挂载桌面数据副本），支持 `--source`、`--user`/`--workspace`、`--dry-run`、`--report`、`--mode add|replace`；
  - 源数据**永不改写**；先 dry-run 输出 JSON 报告（数量、哈希核对、冲突、未知字段、敏感文件跳过、预计写入行数），再分批事务导入；`import_runs` 记录来源指纹并保证幂等；已有数据工作区再次导入必须显式 `add`/`replace`，默认拒绝覆盖；
  - 保留旧 note id/document id/项目绑定/认知 id；未知字段入 `legacy`；可重建索引按新模型重建；结构化/论证/实体/教材/课程等作为版本化生成物保留；未知字段/未映射内容先补映射表；
  - 不导入 `llm.json` Key、社区设备秘密、`resource-auth-containers.json`、Electron Cookie/localStorage/IndexedDB、`storage-config.json`、事务/清理日志、缓存/日志、`models/`、`python/`；进行中任务导入为「已中断/待确认」不自动续跑；导入后按 data-mapping/migration-dry-run 的校验清单核验。
- 用户级完整工作区归档（数据库逻辑导出 + 文件清单/文件、**不含任何模型 Key**）与恢复命令后置到阶段 3+；运维级备份见第八节。
- 具体字段与文件映射见 [docs/web-platform/data-mapping.md](../docs/web-platform/data-mapping.md) 与 [migration-dry-run.md](../docs/web-platform/migration-dry-run.md)。

---

## 六、接口与契约要求

完整契约见 [docs/web-platform/api-contracts.md](../docs/web-platform/api-contracts.md)，要点如下：

- **基础**：API 前缀 `/api/v1`（网关反代到内部 api 端口）；健康检查 `GET /healthz`（存活）与 `GET /readyz`（数据库连接/迁移版本/存储可写），不在 `/api/v1` 且不要求登录。
- **响应包**（沿用 community-api）：
  - 成功 `{ "ok": true, "value": <payload>, "requestId": "<uuid>" }`
  - 失败 `{ "ok": false, "error": { "code": "...", "message": "...", "retryable": false, "retryAfterSeconds"?: n, "details"?: {...} }, "requestId": "..." }`
  - 统一响应头：`X-Request-Id`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Vary: Origin`。
- **校验与共享类型**：请求/响应 DTO、Zod schema 与纯领域逻辑放 `packages/core`，前端与 API 共用；保留现有 `NoteItem` 等字段名；不接受声明外字段。
- **幂等**：`Idempotency-Key` 必须用于笔记 delta 写、导入/恢复、激活码生成、模型 workflow 启动及后续 Job 创建；服务端按 `(user_id, operation, idempotency_key)` 保存结果（建议 ≥24h）；同 key 不同请求体返回 `409 idempotency_conflict`。
- **版本并发**：条件更新带 `baseVersions`/`expectedVersion`；不匹配返回 `409 version_conflict` 且 `error.details.conflicts = [{ id, expectedVersion, currentVersion }]`。
- **认证/授权头**：非 GET 请求必须带允许的 `Origin`；已认证变更请求带 `X-CSRF-Token`；未认证统一 401，越权返回 403/404 且不枚举资源存在性。
- **SSE**：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`；网关关闭 SSE 路径缓冲；事件格式 `event: <name>\ndata: <JSON>\n\n`，心跳注释每 15s；事件名 `stream`/`chunk`/`end`/`error`。
- **错误码**：`authentication_required`、`authentication_failed`、`origin_forbidden`、`csrf_invalid`、`forbidden`、`not_found`、`invalid_request`、`validation_failed`、`invalid_json`、`payload_too_large`、`unsupported_media_type`、`idempotency_required`、`idempotency_conflict`、`version_conflict`、`activation_invalid`、`account_disabled`、`rate_limited`、`quota_exceeded`、`llm_not_configured`、`llm_upstream_error`、`job_not_found`、`internal_error` 等（完整表见 api-contracts §7）。
- **端点分组摘要**：
  - 认证：`POST /auth/sign-in`、`POST /auth/sign-out`、`POST /auth/activate`、`GET /auth/session`；
  - 管理：`GET/POST /admin/users`、`POST /admin/users/:id/activation-code`、`POST /admin/users/:id/disable|enable`、`PATCH /admin/users/:id`；
  - user-state：`GET/PUT /user-state/:kind`（`settings`、`profile`、`knowledge_lifecycle` 等按阶段开放）；
  - 笔记：`GET /notes`、`GET /notes/knowledge-lifecycle`、`POST /notes/delta`、`POST /notes/personal-state`、`POST /notes/reading-positions`、`POST /notes/import/preview`、`POST /notes/import/restore`；
  - 模型：`GET /llm/config`、`POST /ai/workflows/:workflowId/stream`、`POST /ai/streams/:streamId/cancel`；
  - Job（阶段 2 预留/阶段 3+）：`GET /jobs/:id`、`POST /jobs/:id/cancel`、`GET /jobs/:id/events`；
  - 阶段 3+ 预留：`/documents` 上传/列表/详情/内容下载/更新/删除/重建索引、`/rag/search`、`/cognition/*`、`/review/*` 等。
- 所有 API 必须做越权测试；错误响应不得包含堆栈、SQL、文件路径、Key、上游原始响应或其他账号资源是否存在的信息。

---

## 七、非功能需求

### 7.1 安全需求

- 完整威胁模型见 [docs/web-platform/threat-model.md](../docs/web-platform/threat-model.md)（T1–T17）。核心安全底线：
  - 认证：scrypt 密码哈希；会话 token/激活码只存哈希；登录/激活限流；统一失败响应；停用即撤销会话。
  - 会话/CSRF：`HttpOnly` + `SameSite=Lax` + HTTPS 下 `__Host-`/`Secure`；每会话 CSRF token；非 GET 校验 Origin；不把 token 存 localStorage。
  - 授权：所有查询/约束带 `workspace_id`；用户/工作区从会话解析；按 id 读取同样校验；越权不枚举。
  - 密钥隔离：模型 Key/数据库密码/会话密钥只在服务端 `.env`/进程环境；变量名绝不以 `VITE_` 开头；不进前端构建、镜像层、日志、错误响应、备份归档；`.dockerignore` 排除 `.env*`；CI 对 Web 产物与镜像层做 Key 模式扫描。
  - 共享 Key 治理：不暴露通用 LLM 代理；workflow 网关 + 白名单 + 预算 + 并发/速率限制 + 月度 token 配额 + `llm_usage`；超限 429。
  - 错误状态：未配置模型时 AI 仅显示不可用；未认证统一 401；越权统一 403/404；日志不记录正文、完整提示词/模型输出、密码、Key、激活码。
  - 上传/解析：大小/MIME/magic bytes/解压炸弹/路径校验；解析在受限 Worker 子进程；内容寻址不直接使用用户文件名作为路径。
  - SSRF/插件：v1 不做服务端 URL 抓取；未来若启用必须做 SSRF 防护；插件 JS 在浏览器独立源 sandbox iframe，服务端绝不执行。
  - 禁止在 Web 端继续宣传“纯本地/本地优先/所有数据只在本机”；UI/README 改为自托管服务端存储并说明云端模型数据流向。

### 7.2 并发、一致性与幂等

- 笔记/聚合按版本条件更新与 409（§4.7）；幂等键覆盖所有非平凡变更；事务边界按笔记/批次/工作区/用户；不静默覆盖、不重复计费。
- 多标签/多设备：同浏览器 BroadcastChannel、跨设备聚焦刷新；409 弹窗不丢写；不做自动合并。
- 后台任务：幂等键 + 租约/心跳 + 重试上限 + 取消；重启恢复或显式失败；取消后停止后续模型调用；导入的进行中任务标记为已中断。

### 7.3 性能与容量

- API 镜像不装 Python/模型；Worker 独立镜像/扩容；大文件流式上传；笔记 v1 整库加载（后续有性能证据再分页/按需正文）；单文件默认 ≤200 MiB，单工作区默认 ≤5 GiB（`.env` 可配，0=不限）。
- Worker 并发/超时/内存限制；模型缓存/模型文件走 `models` Volume（不依赖运行时外网下载）；`onnxruntime-node`/`@xenova/transformers` 兼容问题在 Worker 侧用 `sharp@0.33.5` override 与本地模型处理。
- 限制 Worker 同时解析/嵌入数量，防止资源耗尽；网关限制请求体与上传大小。

### 7.4 可运维性

- 健康检查 `/healthz`、`/readyz`；结构化安全日志（requestId/路由模板/状态/耗时/错误码，不记敏感正文）；备份/恢复脚本与演练；镜像固定 tag/digest；容器非 root、最小权限；数据库仅内部网络不暴露宿主端口。
- 升级遵循“先扩展、后收缩”的数据库迁移，保留回退上一镜像能力；部署前自动备份；不承诺 v1 多实例横向扩容。

### 7.5 测试与 CI

- 每阶段核心路径必须有自动化集成测试与至少一条浏览器端到端测试；所有 API 做越权测试；每次发布前做镜像/前端 Key 扫描；桌面端旧构建回归通过，不因 Web 改造破坏。
- 新增聚焦 Web 范围的 GitHub Actions workflow：`packages/core` + `apps/web-api` 类型检查；`node --test` 集成测试（`pgvector/pgvector:pg18` service container 跑真实 PostgreSQL，参考 community-api 的串行测试模式）；Web 构建的 Playwright 冒烟 E2E；Web 产物与镜像层 Key 模式扫描。Playwright 放独立 E2E 包 devDependency，不改根桌面依赖；桌面 780 个检查脚本/423 个 npm script 仍本地/手动回归，不进 CI。
- CI/容器测试使用 Node 22；不依赖访问外网模型服务（使用合成夹具/本地模型）。

### 7.6 兼容性与仓库约束

- 桌面端构建、安装包与原有脚本不得因本次改造被破坏；新代码不得引入 Electron 到服务端；`packages/core` 必须保持无 DOM、无 Electron 依赖。
- 不引入根级 npm workspaces；不替换根 `.env.example`（保留给桌面/社区发布变量）；不改动既有 note id/字段语义；不修改源桌面数据。

---

## 八、配置、部署与运维要求

### 8.1 Compose 服务拓扑

核心 5 个服务（另有可选 profile：如需要 Ollama/MinIO/备份任务时按需启用，不进入默认核心路径）：

| 服务 | 职责 | 对外 / 健康检查 |
|---|---|---|
| `gateway`（Caddy） | 托管 SPA 静态资源、TLS（可选自动 HTTPS）、反代 `/api` 与 SSE、限制上传大小 | 默认暴露 `8080`（生产可选 80/443）；HTTP 健康检查；SSE 路径 `flush_interval -1`、长超时 |
| `api` | 认证/会话/账号、业务 API、workflow 网关/SSE、上传、入队 | 仅内部网络；`/healthz` 存活，`/readyz` 检查数据库迁移版本与存储可写 |
| `worker` | pg-boss 消费、文档解析/分块/向量化/RAG、教材/渐进学习长任务、Python/ONNX 子进程 | 仅内部网络；心跳/内部健康，不作为公网入口 |
| `migrate` | 一次性版本化迁移/空库初始化；advisory lock 防并发 | 退出码 0 才允许 api/worker 启动；`depends_on: service_completed_successfully/healthy` |
| `db` | PostgreSQL 18 + pgvector（独立 `loginote` 库，非超级用户账号） | 仅内部网络，不暴露宿主端口；`pg_isready` |

- 持久化 Volume：`pgdata`（数据库）、`files`（原件/附件/生成物/导入临时区，api/worker 共享同一 UID/GID）、`models`（嵌入模型缓存/模型文件）、`caddy_data`/`caddy_config`。不 bind mount 仓库或 `.env`。
- 镜像/运行时：api/worker/migrate 用 `node:22-bookworm-slim`（Node 22.18+；已验证 v22.24.0）；Worker 另装 Python 3 + `python/requirements.txt`（PyMuPDF/pdfplumber/sympy 已验证）；`db` 用 `pgvector/pgvector:pg18`（PG 18.7 + vector 1.0.0 已验证）；`gateway` 用 `caddy:2-alpine`。发布镜像固定 tag/digest。

### 8.2 配置与秘密

- 新增 `deploy/.env.example`（与 `deploy/compose.yaml` 同目录）作为 Compose 示例；**保留根 `.env.example`** 给桌面/社区发布变量（可顺手清理过时 `GEMINI_API_KEY/APP_URL`）；更新 README 与 `.gitignore`（已忽略 `.env*` 且保留 `.env.example`）。
- 变量命名与清单见 [docs/web-platform/env-reference.md](../docs/web-platform/env-reference.md)：
  - 应用：`LOGINOTE_PUBLIC_URL`、`LOGINOTE_SESSION_SECRET`（≥32 字节随机值）、可选 `LOGINOTE_BOOTSTRAP_ADMIN_EMAIL/PASSWORD`、`LOGINOTE_SESSION_TTL_DAYS`（默认 30）、`LOGINOTE_ACTIVATION_TTL_HOURS`（默认 168）、`LOGINOTE_MAX_UPLOAD_BYTES`（默认 200 MiB）、`LOGINOTE_WORKSPACE_QUOTA_BYTES`（默认 5 GiB，0=不限）；
  - 数据库：`POSTGRES_DB`、`POSTGRES_USER`、`POSTGRES_PASSWORD`；`DATABASE_URL` 由 Compose 在 api/worker/migrate 内部组装，不重复写进 `.env`；
  - 模型：`LLM_PROVIDERS`、`LLM_DEFAULT_PROVIDER`、`LLM_<ID>_TYPE/NAME/BASE_URL/API_KEY/MODELS/DEFAULT_MODEL/VISION_MODELS`、`LLM_WORKFLOW_BINDINGS_JSON`、`LLM_USER_MONTHLY_TOKEN_QUOTA`、`LLM_USER_MAX_CONCURRENT_STREAMS`、`LLM_USER_REQUESTS_PER_MINUTE`；
  - 绝不使用 `VITE_` 前缀保存服务端秘密。
- 注入方式：v1 只用 `.env` + Compose `env_file`；`env_file` 只给 `api`/`worker`；`db` 只通过 Compose 插值拿 `POSTGRES_*`；`gateway` 不接任何应用秘密；不使用 `ARG`/`ENV` 构建参数；v1 不引入 Docker secrets/Vault；`.dockerignore` 排除 `.env*`。
- 轮换：模型 Key 修改 `.env` 后 `docker compose up -d api worker`；会话秘密轮换后重启使旧会话失效；数据库密码轮换同步更新 `.env` 与 PG 角色；迁移桌面 `llm.json` 时不导入 Key，由运维写入 `.env` 并建议轮换。
- 启动校验：数据库/公共地址/会话秘密配置错误拒绝启动；AI 配置缺失仅禁用 AI 并明确提示。

### 8.3 首次启动、升级与备份

- **首次启动**：空库时按 `.env` 的 `LOGINOTE_BOOTSTRAP_ADMIN_*` 创建管理员与其私有工作区；`migrate` 不创建演示账号；无默认密码、无公开注册。
- **备份/恢复**：`apps/web-api` 提供 `backup`/`restore` 子命令（经 `docker compose run --rm` 调用），产出带时间戳的单归档：`pg_dump` 逻辑导出 + `files` 卷一致快照 + 应用/迁移版本清单，写入宿主机挂载的备份目录；恢复命令校验后写入；**不内置定时调度与加密**——文档给出 cron 建议，归档不含模型 Key，由运维控制备份目录权限/宿主机磁盘加密或外层用 age/restic；`pg_dump` 与文件快照共同构成备份单元，备份/恢复必须演练；文档醒目提示 `docker compose down -v` 会删除数据。
- **升级**：部署前自动/手工备份；数据库迁移遵循“先扩展、后收缩”，保留回退上一镜像能力；镜像固定 tag/digest；各阶段回滚顺序为“停写 → 回退镜像 → 必要时恢复数据库/文件快照”；单功能未验收先通过功能开关隐藏入口并保留数据。
- **数据保留/迁移**：备份归档/工作区导出永不含模型 Key；生产环境 `LOGINOTE_PUBLIC_URL` 为 HTTPS 时 Cookie 启用 Secure/`__Host-` 前缀；非 HTTPS 的 localhost/内网使用非 `__Host-` Cookie 名与 Secure=false 回退。

---

## 九、桌面数据导入、导出与迁移

- **原则**：桌面端与 Web 端不双向同步；导入是单向、一次性/可重复幂等操作；切换前冻结一端写入；源数据永不改写；导入后桌面端不会自动出现 Web 新数据；回滚以“恢复 Web 备份”为准，不承诺回到桌面端最新数据。
- **阶段 1–2**：仅笔记 JSON 导出/导入恢复（FR-3）；桌面端 `NoteBackupPanel` 导出格式兼容；服务端校验/预览/事务/幂等/409 语义；不含完整个人状态与资料。
- **阶段 3+**：完整目录导入器（只读副本、`--dry-run` 报告、`import_runs` 幂等、`add`/`replace`、未知字段 `legacy`、敏感与运行环境跳过、进行中任务中断、校验清单）；用户级完整工作区归档导出/恢复（数据库逻辑导出 + 文件清单/文件，不含任何 Key）。
- **映射与校验**：见 [docs/web-platform/data-mapping.md](../docs/web-platform/data-mapping.md)（`vault/`、`user-state/` 22 个文件及子目录、`documents/`、`rag-index/`、包/附件 → 表；`SHARABLE_NOTE_FIELDS`/`USER_STATE_FIELDS`；不导入项清单）与 [migration-dry-run.md](../docs/web-platform/migration-dry-run.md)（dry-run JSON 报告、幂等与导入后校验步骤）。
- **迁移顺序**：完全退出桌面端 → 备份实际数据目录 → 在副本上操作 → dry-run 输出报告 → 导入到新/空工作区（已有工作区必须显式 `add`/`replace`）→ 校验数量/正文哈希/链接/文件校验和/抽样检索/聚合反序列化 → 记录 `import_runs`。

---

## 十、分阶段实施计划与验收

> 阶段 0 已完成契约与 Spike 产物（见 `docs/web-platform/`）。**首个可部署版本 = 阶段 1–2**；阶段 3–5 按顺序增量交付；阶段 6 逐项立项。工期参考：阶段 1–2 约 1–2 人月；阶段 0–5 累计约 4–8 人月（1–2 名熟悉代码库的工程师粗估，阶段 6 取决于选取的高级能力）。

| 阶段 | 范围 | 主要验收标准 |
|---|---|---|
| **0. 契约与可行性验证（已完成契约/部分 Spike）** | IPC 去向分类（240 个 handler）、数据文件→表/字段映射、API/DTO/错误/并发约定、`.env` 清单、威胁模型、Spike（ONNX/Sharp、Python、PG18+pgvector、pg-boss、SSE 经 Caddy、Linux 基础镜像）、迁移 dry-run 契约 | 产物见 `docs/web-platform/`；核心能力去向明确；PG18+pgvector、SSE、pg-boss、Python 抽取/SymPy、Node22 基础镜像已验证；ONNX 原生栈加载已验证、模型推理待带本地模型文件补验；**不改动桌面数据** |
| **1. 平台、账号与笔记（首个可部署里程碑）** | `apps/web-api`（api/worker/migrate）+ `packages/core`；Web 构建期宿主目标与主入口；Compose 基础服务；初始化/登录/激活/账号管理；私有工作区；user-state 聚合（settings/profile）；笔记整库读/delta 写/409/冲突 UX；笔记 JSON 导入导出；健康检查、备份/恢复脚本；GitHub Actions Web CI | 空环境按 README 配置后 `docker compose up` 可用；管理员由 `.env` 初始化并通过激活码开通成员；浏览器完成登录 → 创建项目/笔记 → 自动保存 → 退出；重启/重建镜像数据仍在；双标签冲突返回 409 不丢写；笔记 JSON 导入/导出通过；跨用户读写被拒；Web 产物与镜像无 Electron/Key；备份可恢复；桌面旧构建回归通过 |
| **2. 模型配置与计划生成（首个可部署里程碑）** | `.env` 模型配置校验与 4 种 apiType；`GET /llm/config` 白名单只读；workflow 网关/SSE/取消/错误映射/限流/用量与月度配额；计划生成与学习任务生成迁移；用户模型偏好 | 浏览器网络请求与源码中永远看不到 Key/baseURL；首字节与取消行为正确；workflow 绑定生效、无绑定回落默认；供应商失效给出明确错误；超配额 429；同一请求重试不重复扣费；未迁移 workflow 返回 404 且入口隐藏 |
| **3. 资料库、检索与异步任务** | 上传/下载鉴权与大小/配额限制；资料清单/分类/项目绑定；解析→分块→向量化→检索持久 Job 与状态/重试/取消/恢复；桌面资料导入与重排 | 上传 PDF/DOCX/PPTX/TXT 等并最终可检索；API/Worker 重启后任务可恢复或明确失败；取消后不再调用模型；检索引用可定位原文；跨工作区不可见；原件 SHA-256 不变；导入后数量/绑定与 dry-run 一致 |
| **4. 教材与渐进学习** | 教材/渐进课程生成 Worker 化、任务持久化、停止/继续、生成物存储；桌面相关 JSON/包迁移；只读预览与导出；Mermaid 前端渲染 | 关闭页面后任务继续；重开可见进度与结果；停止后不再调用模型；服务重启不重复生成已完成章节；桌面教材/课程迁移后章节与来源可读 |
| **5. 核心学习闭环** | 简测生成/作答、复述/复习、DSR 排期、认知块/关系“预览→确认写入”、画像/掌握度读模型、追加型事件幂等；桌面学习状态导入 | 浏览器端项目→资料→生成教材→简测/复习→确认写入认知路径跑通；多标签下学习/复习记录不重复累计；确认前不落库；导入后已有进度不丢失；无权限/越权被拒 |
| **6. Agent 与高级能力（按价值取舍）** | 服务端 Agent 会话/工具/审批/后台任务与预算；画像计算；STORM/联网研究、资源获取、本地 STT、H5P/S2 场景、交互图沙箱、社区连接。每项单独立项与开关 | 工具调用/写入由服务端执行权限检查；用户确认不能被提示词绕过；后台任务与审批跨刷新持久化；联网抓取通过 SSRF 测试；插件隔离/Cookie 隔离测试通过；未实现入口隐藏而非假可用 |
| **7. 全量迁移与切换** | 完整导入演练（笔记/资料/生成物/学习状态）；升级与回滚演练；备份恢复；监控/告警；文档与运维手册；冻结桌面端写路径（如需切换） | 在脱敏真实数据集上 dry-run、正式导入、校验通过；从零恢复备份通过抽样核验；上一版本可回滚；确认迁移后不再双端同时写；用户/运维签收 |

**每阶段通用门槛**：

- 核心路径有自动化集成测试与至少一条浏览器 E2E；所有 API 做越权测试；每次发布前镜像/前端 Key 扫描；桌面旧构建回归通过。
- 未迁移能力在 Web 构建中隐藏（能力白名单），不保留假可用入口；离线/不可用时明确报错，不回退写浏览器本地。
- 阶段 1–2 验收通过作为“首个可部署版本”门槛；阶段 3–5 按阶段验收增量解锁。

---

## 十一、风险与回滚

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| 范围失控（完整学习产品而非笔记 CRUD） | 长期无法交付可用 Web 版 | 首个可部署里程碑限定阶段 1–2；阶段 3–5 增量；未迁移能力隐藏；阶段 6 逐项取舍 |
| 宿主边界耦合被低估（82 个渲染进程文件引用 `electronAPI`，240 个 IPC，渲染进程大量业务编排） | 迁移工作量超预期 | `src/host/` 适配层 + 构建期宿主目标；服务端 workflow/Job 承接长任务与受控 AI；分阶段迁移；不承诺 240 个 IPC 一比一 HTTP 化 |
| 桌面数据迁移丢失或失真 | 笔记/学习历史/资料受损 | 只读副本 dry-run；`import_runs` 幂等与来源指纹；未知字段入 `legacy`；源数据不改；向量/索引可重建；生成物版本化保留；导入前全量备份；导入后校验 |
| 多标签/多设备并发覆盖 | 静默丢内容 | 版本条件更新 + 409；不自动合并；幂等键；事务；BroadcastChannel/聚焦刷新；冲突测试 |
| 后台任务重复执行/重复计费 | 费用与结果不一致 | pg-boss 幂等键、租约/心跳、重试上限、取消检查点；`llm_usage` 去重；进行中任务导入不续跑 |
| 密钥外泄或共享 Key 滥用 | 费用/合规风险 | Key 只在 `.env`；不进前端/镜像/备份/日志；workflow 网关非通用代理；白名单、预算、速率/并发限制、月度配额；CI 扫描；无公开注册 |
| 服务端抓取/插件/解析被攻击 | SSRF/XSS/容器逃逸 | v1 不做服务端 URL 抓取；未来 SSRF 防护与安全评审；插件独立源 sandbox iframe、服务端不执行插件 JS；上传校验 + 受限 Worker 子进程；CSP/清洗 |
| Node 22 / Linux 原生依赖不兼容 | 文档解析/嵌入不可用 | 阶段 0 Spike 已验证 PG18+pgvector、pg-boss、Python 抽取/SymPy、SSE、Node22；`sharp@0.33.5` override 解决 libvips 安装失败；模型文件走 `models` Volume（不依赖 HuggingFace 下载）；失败时仅允许升级 Worker 侧依赖或迁 Python 侧 |
| 双端并行造成数据分叉 | 两边不一致、无法合并 | 明确导入≠同步；只做单向导入/导出；切换前冻结写端；不做双向同步（除非单独立项） |
| 性能与资源占用（模型/大笔记/Python 镜像） | 启动慢、内存超限 | API 不装 Python/模型；Worker 独立镜像/扩缩容；上传/任务限制与流式处理；笔记 v1 整库加载，后续按证据优化；模型缓存 Volume；单 Worker 起步 |
| 备份/恢复不可用或权限失控 | 数据无法恢复/泄露 | `backup`/`restore` 脚本 + 恢复演练；归档不含 Key；宿主机权限/磁盘加密；`docker compose down -v` 警告；升级前备份 |

**回滚原则**：

- 源数据在导入时永不被改写；每个阶段都能回到桌面端继续使用原数据（但 Web 端新数据不会回到桌面端）。
- 版本化迁移 + 扩展/收缩式变更；部署前逻辑备份 + 文件快照；镜像按 digest 固定；回滚顺序：停写 → 回退镜像 → 必要时恢复数据库/文件快照。
- 单功能未通过验收时先通过功能开关隐藏 Web 入口并保留数据，不急着回滚整个数据库。
- 全量切换前验证 Web 导出可用，并将回滚方案明确为“恢复 Web 备份”，而非口头承诺回到桌面端。

---

## 十二、决策基线、假设与待验证事项

### 12.1 已确认决策基线

完整问答记录（Q1–Q34，含选项与理由）见 [requirements/需求决策记录.md](./需求决策记录.md)。架构级决策见 ADR：

- [ADR-0001](../docs/adr/0001-web-parallel-host-one-way-import.md)：Web 是桌面并行宿主，数据单向导入，服务端权威，旧多端文档被取代
- [ADR-0002](../docs/adr/0002-ai-workflow-contract.md)：AI 请求契约：workflow 网关 + 服务端 Job，浏览器不传 prompt/Key/provider
- [ADR-0003](../docs/adr/0003-web-backend-stack.md)：PostgreSQL 18+pgvector、Fastify+Zod、pg-boss、scrypt、独立 loginote 库
- [ADR-0004](../docs/adr/0004-repo-layout-no-npm-workspaces.md)：`apps/web-api` 独立工程 + `packages/core`，不引入 npm workspaces
- [ADR-0005](../docs/adr/0005-web-host-target-online-first.md)：构建期宿主目标 web/electron；Web 禁用浏览器回退、在线优先、仅主入口首版
- [ADR-0006](../docs/adr/0006-web-model-governance.md)：共享 Key/白名单/4 种 apiType/用量与配额、无计费 UI
- [ADR-0007](../docs/adr/0007-notes-concurrency-contract.md)：整库读取 + VaultNotesDelta 增量写 + 显式 409 冲突（无自动合并/无变更 SSE）
- [ADR-0008](../docs/adr/0008-user-state-persistence-model.md)：user-state 三类落库（追加事件 / versioned JSONB 聚合 / `note_user_states`）
- [ADR-0009](../docs/adr/0009-deployment-and-ops-baseline.md)：Caddy/8080 HTTP + 可选 HTTPS、`.env`/`env_file`、Node 22、备份不内置调度加密、`deploy/.env.example`

### 12.2 假设

1. 目标是单机自托管的小团队实例（个位数到十几人），由运维人员掌管服务器，接受服务端保存学习数据；不要求端到端加密或高可用多副本。
2. 桌面端继续作为本地优先主线；Web 是并行部署形态；同一时间只由一端写入，不做双向同步。
3. 浏览器端在线优先，不要求离线编辑；首期不做多人实时协同。
4. 模型供应商统一由管理员用 `.env` 配置、所有用户共享 Key；模型只能在白名单选择；服务器能访问对应模型服务。
5. 部署目标为 Linux 容器（amd64 单机），不要求保持 Electron 窗口行为、系统级能力和本地文件路径兼容；`localOnly`/本地加密/云同步表述按新架构清理。
6. 社区平台继续独立演进，不并入核心镜像/数据库；移动端/Android 不在本次范围。

### 12.3 待验证/阶段 0 遗留（非待决取舍）

- ONNX 真实向量推理（需 `models/Xenova/paraphrase-multilingual-MiniLM-L12-v2/` 资产；阶段 0 已验 Node 22 原生栈加载与 `sharp@0.33.5` 导入，HuggingFace 不可达，模型必须由 Volume 预置；阶段 1 镜像带模型后补验）。
- Worker 实际基础镜像（Node 22 + Python 3.11 vs spike 的 Python 3.12）下 `python/requirements.txt` 兼容性与镜像构建尺寸。
- 完整 `api`/`worker`/`migrate` 镜像构建、`docker compose up` 健康检查顺序、迁移 advisory lock 的集成测试（阶段 1 交付）。
- 真实脱敏桌面数据导入 dry-run 与字段映射核对（阶段 3+；阶段 0 只定契约，不改动桌面数据）。
- 威胁模型中阶段 6 能力（Agent 工具、联网研究、H5P/S2 插件）的安全评审与 SSRF/沙箱验收。

---

## 附录 A：与原始方案推荐的主要差异

> 对应 [需求决策记录.md](./需求决策记录.md) 的 Q1–Q34；以下为相对原始调研稿推荐的关键变更，避免旧表述继续误导实施。

1. **桌面/Web 关系**：由“Web 为主、桌面冻结只读旧版”改为“**桌面主线 + Web 并行宿主**，单向导入，不双向同步”（ADR-0001）。
2. **多用户/工作区**：明确小团队私有实例，每账号一个私有工作区；**不建 `workspace_members`**，不做共享/协作，管理员不读内容。
3. **首个里程碑**：由阶段 0–5 绑成“首个可用”改为**首个可部署版本 = 阶段 1–2**；阶段 3–5 增量。
4. **AI 契约**：由“严格业务动作端点”改为 **workflow 网关 + 服务端 Job/业务端点**；未迁移 AI 入口隐藏；支持 4 种 apiType；用户只能在白名单选默认模型。
5. **IPC 事实**：字面 `ipcMain.*` 225 处，另有 15 处包装注册，**实际 240 个 handler**；82 个渲染进程文件引用 `electronAPI`（不止 14 个字面文件）；25 个 preload 事件通道改为 SSE/轮询/前端状态。
6. **数据库**：PostgreSQL **18** + pgvector（非 16）；独立 `loginote` 库；不建 `workspace_members`；不使用 ORM；队列用 pg-boss。
7. **密码与认证**：复用 community-api 的 **`node:crypto` scrypt**（非 Argon2id）；`.env` 初始化管理员（无 `/setup` 一次性口令页）；管理员发**一次性激活码**（7 天）；会话 30 天绝对过期；不建邮件找回。
8. **笔记读写**：保持**整库读取 + `VaultNotesDelta` 兼容增量写 + 每篇 `version`/409**（非 per-note REST/分页）；不自动合并；变更推送 SSE 后置；笔记 JSON 导入沿用 `missing`/`replace` 语义并由服务端事务/幂等执行。
9. **user-state**：明确三类落库（追加事件 / versioned JSONB 聚合 / `note_user_states`）；LLM Key 不入用户状态。
10. **配置/仓库/部署**：**保留根 `.env.example`**，新增 `deploy/.env.example`；`.env` + `env_file` 只给 api/worker；不引入 npm workspaces；新建 `apps/web-api` 独立工程与 `packages/core`；Node 22.18+；Caddy + 默认 8080 HTTP + 可选自动 HTTPS；备份不内置调度/加密；上传限制可配（默认 200 MiB / 5 GiB）。
11. **前端**：构建期宿主目标 `web|electron`；Web 禁用 IndexedDB/localStorage 回退、在线优先、不做离线编辑；首版只构建主入口；按能力白名单隐藏未迁移入口；设置页清理 `localOnly`/`enableEncryption`/`cloudSyncEnabled` 与目录操作。
12. **测试/CI**：新增聚焦 Web 范围的 GitHub Actions（node:test + PG18 service container + Playwright 冒烟 + Key 扫描）；桌面 780 脚本不进 CI。
13. **文档基线**：新增 [GLOSSARY.md](../GLOSSARY.md)、[docs/adr/](../docs/adr/)、[docs/web-platform/](../docs/web-platform/) 与 [需求决策记录.md](./需求决策记录.md)；[docs/mobile/multi-device-architecture.md](../docs/mobile/multi-device-architecture.md) 标注被 ADR-0001 取代。
