# IPC 去向清单（阶段 0）

> 状态：阶段 0 契约产物。基于 2026-12-17 仓库代码静态提取。

## 事实基线

- 直接 `ipcMain.handle/on` 注册：**225** 处（`src/electron/main.ts` 217、`mermaidProcess.ts` 4、`dataCenter/handlers.ts` 4）。
- 通过包装 `ipc.handle` 注册：**15** 处（`sceneInteractionPackIpc.ts` 4、`interactiveFigureSandbox.ts` 7、`h5pHost.ts` 4）——原方案文档只统计了字面 `ipcMain.*`，实际注册 handler 总数是 **240**。
- `preload.ts` 中出现但无对应 handler 的通道共 **25** 个（主要是主进程→渲染进程事件与少数由 ipc 包装注册的通道；后者已在 240 内）：需改写为 SSE / 轮询 / 前端状态，见文末。
- `preload.ts` 暴露约 260 个通道名；本清单按「注册处」分类，而不是按 225/240 原样暴露为 HTTP。

## 汇总（按去向）

| 去向 | 通道数 | 说明 |
|---|---|---|
| 阶段 1 | 10 | 平台/账号/笔记/设置 — 首个可部署里程碑（Q4） |
| 阶段 2 | 6 | 模型配置与计划/学习任务生成 — workflow 网关 + 服务端 Job（ADR-0002/0006） |
| 阶段 3 | 48 | 资料库、检索与异步任务 |
| 阶段 4 | 13 | 教材与渐进学习 |
| 阶段 5 | 20 | 核心学习闭环（简测/复习/认知/画像） |
| 阶段 6 | 69 | Agent 与高级能力（按价值逐项立项；首版隐藏） |
| 前端替代 | 5 | 纯前端可完成，不经过服务端 HTTP |
| 废弃/浏览器替代 | 23 | Electron 壳能力/本地数据目录/自动更新，Web 端不存在 |
| 不做（本期范围外） | 46 | 明确不做或只保留桌面端 |
| **合计** | **240** | |

## 按前缀分组

| 前缀 | 通道数 | 去向 | 去向说明 |
|---|---|---|---|
| `agent:` | 4 | 阶段 6 | Agent 数据查询/读模型（服务端 Agent 阶段） |
| `ai:` | 1 | 前端替代 | 纯前端 markdownAutoLink（无网络），无需服务端 |
| `analysis:` | 1 | 阶段 5 | 报告导出改为浏览器下载（Blob） |
| `application:` | 1 | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `argument-context:` | 6 | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:` | 6 | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference:` | 5 | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference-rag:` | 5 | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `cognition-manager:` | 2 | 阶段 5 | 认知独立窗口改为路由页/抽屉 |
| `community:` | 15 | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `concept-research:` | 2 | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `data:` | 1 | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `h5p:` | 4 | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:` | 8 | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `learning-preparation:` | 2 | 阶段 4 | 渐进学习/学习准备：服务端 Job + 生成物 |
| `llm:` | 5 | 阶段 2 | 改为服务端 stream/job 取消端点；改为服务端模型元数据（白名单、可用状态）；改为 workflow 网关/SSE（浏览器不传 prompt/Key/provider；ADR-0002） |
| `mermaid:` | 2 | 前端替代 | Mermaid 改前端渲染/独立 Worker，无需 HTTP |
| `mermaid-worker:` | 2 | 前端替代 | Mermaid 改前端渲染/独立 Worker，无需 HTTP |
| `noteRag:` | 9 | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `open-external:` | 1 | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `plan-research:` | 2 | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `progressive-learning:` | 2 | 阶段 4 | 渐进学习/学习准备：服务端 Job + 生成物 |
| `ragDocs:` | 29 | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragKnowledge:` | 7 | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `resource:` | 2 | 不做（本期范围外） / 阶段 3 | 外部资源健康检查（URL 抓取）不做；改为浏览器上传 + 内容寻址存储 |
| `resource-browser:` | 9 | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-download:` | 5 | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-workbench:` | 5 | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `scene-compute:` | 2 | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-interaction-packs:` | 4 | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:` | 8 | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `storage:` | 5 | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `storm-research:` | 2 | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `stt:` | 2 | 不做（本期范围外） | 本地 STT 后置；后续浏览器录音上传 |
| `textbook:` | 9 | 不做（本期范围外） / 阶段 4 | 联网读取/证据抓取：SSRF 风险，v1 不做；教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbookRag:` | 3 | 阶段 4 | 教材引用检索 |
| `updater:` | 4 | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `user-state:` | 43 | 阶段 6 / 废弃/浏览器替代 / 阶段 5 / 阶段 2 / 阶段 1 / 阶段 3 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍）；无本地数据目录概念；学习事件/复习/画像/认知：追加事件表或 versioned 聚合；改为只读模型元数据接口（GET /llm/config）；Web 无供应商/Key 编辑；versioned JSONB 聚合（profile / settings），带 version 条件更新；资料/资源状态：versioned 聚合（resource-state）；场景交互/装配审计：场景能力后置；Web 端不提供供应商与 Key 编辑（Q19） |
| `vault:` | 7 | 废弃/浏览器替代 / 阶段 1 | 无本地数据目录概念；笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `window:` | 8 | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |

## 全量清单（240）

| 通道 | 注册位置 | 去向 | 去向说明 |
|---|---|---|---|
| `agent:data-version` | `src/electron/dataCenter/handlers.ts:7` | 阶段 6 | Agent 数据查询/读模型（服务端 Agent 阶段） |
| `agent:query-mastery` | `src/electron/dataCenter/handlers.ts:9` | 阶段 6 | Agent 数据查询/读模型（服务端 Agent 阶段） |
| `agent:query-profile` | `src/electron/dataCenter/handlers.ts:8` | 阶段 6 | Agent 数据查询/读模型（服务端 Agent 阶段） |
| `agent:review-queue` | `src/electron/dataCenter/handlers.ts:10` | 阶段 6 | Agent 数据查询/读模型（服务端 Agent 阶段） |
| `ai:auto-link` | `src/electron/main.ts:1306` | 前端替代 | 纯前端 markdownAutoLink（无网络），无需服务端 |
| `analysis:export` | `src/electron/main.ts:1320` | 阶段 5 | 报告导出改为浏览器下载（Blob） |
| `application:exit-ready` | `src/electron/main.ts:3338` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `argument-context:freeze-question` | `src/electron/main.ts:2014` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-context:get-environment` | `src/electron/main.ts:2006` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-context:read` | `src/electron/main.ts:2010` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-context:read-question` | `src/electron/main.ts:2023` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-context:read-question-propositions` | `src/electron/main.ts:2028` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-context:verify-question` | `src/electron/main.ts:2019` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:close` | `src/electron/main.ts:1395` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:delete` | `src/electron/main.ts:1384` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:open` | `src/electron/main.ts:1361` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:open-note` | `src/electron/main.ts:1708` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:save` | `src/electron/main.ts:1374` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-editor:write-applied` | `src/electron/main.ts:1394` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference-rag:cancel` | `src/electron/main.ts:2083` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference-rag:get-environment` | `src/electron/main.ts:2064` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference-rag:prepare` | `src/electron/main.ts:2069` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference-rag:run` | `src/electron/main.ts:2077` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference-rag:status` | `src/electron/main.ts:2073` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference:cancel` | `src/electron/main.ts:2056` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference:get-environment` | `src/electron/main.ts:2035` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference:prepare` | `src/electron/main.ts:2041` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference:run` | `src/electron/main.ts:2049` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `argument-reference:status` | `src/electron/main.ts:2045` | 阶段 6 | 论证编辑器多窗口/论证 RAG：后续路由页，首版隐藏；argumentDocs 仍随笔记存储 |
| `cognition-manager:busy` | `src/electron/main.ts:3039` | 阶段 5 | 认知独立窗口改为路由页/抽屉 |
| `cognition-manager:open` | `src/electron/main.ts:3019` | 阶段 5 | 认知独立窗口改为路由页/抽屉 |
| `community:activate` | `src/electron/main.ts:1069` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:catalog` | `src/electron/main.ts:1061` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:choose-file` | `src/electron/main.ts:1065` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:connect` | `src/electron/main.ts:1056` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:disconnect` | `src/electron/main.ts:1057` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:focus` | `src/electron/main.ts:1058` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:open-link` | `src/electron/main.ts:1064` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:prepare` | `src/electron/main.ts:1062` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:prepare-link` | `src/electron/main.ts:1063` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:publish` | `src/electron/main.ts:1066` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:receive` | `src/electron/main.ts:1067` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:references` | `src/electron/main.ts:1059` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:snapshot` | `src/electron/main.ts:1060` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:state` | `src/electron/main.ts:1055` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `community:templates` | `src/electron/main.ts:1068` | 不做（本期范围外） | 社区平台独立演进，不并入核心部署 |
| `concept-research:cancel` | `src/electron/main.ts:1428` | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `concept-research:search` | `src/electron/main.ts:1433` | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `data:open-folder` | `src/electron/main.ts:1309` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `h5p:import` | `src/electron/h5pHost.ts:68` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `h5p:list` | `src/electron/h5pHost.ts:46` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `h5p:open` | `src/electron/h5pHost.ts:103` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `h5p:restart` | `src/electron/h5pHost.ts:50` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:artifact` | `src/electron/main.ts:3306` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:bounds` | `src/electron/interactiveFigureSandbox.ts:523` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:close` | `src/electron/interactiveFigureSandbox.ts:527` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:diagnose` | `src/electron/interactiveFigureSandbox.ts:511` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:open` | `src/electron/interactiveFigureSandbox.ts:500` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:portable` | `src/electron/interactiveFigureSandbox.ts:517` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:preflight` | `src/electron/interactiveFigureSandbox.ts:505` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `interactive-figure:visible` | `src/electron/interactiveFigureSandbox.ts:524` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `learning-preparation:command` | `src/electron/main.ts:1158` | 阶段 4 | 渐进学习/学习准备：服务端 Job + 生成物 |
| `learning-preparation:materials` | `src/electron/main.ts:1172` | 阶段 4 | 渐进学习/学习准备：服务端 Job + 生成物 |
| `llm:cancel` | `src/electron/main.ts:1257` | 阶段 2 | 改为服务端 stream/job 取消端点 |
| `llm:models` | `src/electron/main.ts:1252` | 阶段 2 | 改为服务端模型元数据（白名单、可用状态） |
| `llm:probe` | `src/electron/main.ts:1248` | 阶段 2 | 改为服务端模型元数据（白名单、可用状态） |
| `llm:request` | `src/electron/main.ts:1227` | 阶段 2 | 改为 workflow 网关/SSE（浏览器不传 prompt/Key/provider；ADR-0002） |
| `llm:stream-start` | `src/electron/main.ts:1265` | 阶段 2 | 改为 workflow 网关/SSE（浏览器不传 prompt/Key/provider；ADR-0002） |
| `mermaid-worker:ready` | `src/electron/mermaidProcess.ts:98` | 前端替代 | Mermaid 改前端渲染/独立 Worker，无需 HTTP |
| `mermaid-worker:reply` | `src/electron/mermaidProcess.ts:102` | 前端替代 | Mermaid 改前端渲染/独立 Worker，无需 HTTP |
| `mermaid:cancel` | `src/electron/mermaidProcess.ts:93` | 前端替代 | Mermaid 改前端渲染/独立 Worker，无需 HTTP |
| `mermaid:render` | `src/electron/mermaidProcess.ts:69` | 前端替代 | Mermaid 改前端渲染/独立 Worker，无需 HTTP |
| `noteRag:delete` | `src/electron/main.ts:2920` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:delete-many` | `src/electron/main.ts:2921` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:editing` | `src/electron/main.ts:2876` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:flow-review-status` | `src/electron/main.ts:2960` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:flush-pending` | `src/electron/main.ts:2874` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:index` | `src/electron/main.ts:2886` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:index-all` | `src/electron/main.ts:2898` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:search` | `src/electron/main.ts:2923` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `noteRag:status` | `src/electron/main.ts:2956` | 阶段 3 | 笔记向量索引：服务端自动/Job；editing/flush 语义由服务端取代 |
| `open-external` | `src/electron/main.ts:1224` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `plan-research:cancel` | `src/electron/main.ts:1940` | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `plan-research:search` | `src/electron/main.ts:1945` | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `progressive-learning:command` | `src/electron/main.ts:2609` | 阶段 4 | 渐进学习/学习准备：服务端 Job + 生成物 |
| `progressive-learning:derived` | `src/electron/main.ts:2594` | 阶段 4 | 渐进学习/学习准备：服务端 Job + 生成物 |
| `ragDocs:argument-v5-bridges` | `src/electron/main.ts:2761` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:argument-v5-view` | `src/electron/main.ts:2729` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:choose-files` | `src/electron/main.ts:2469` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:commit-argument-v5` | `src/electron/main.ts:2747` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:commit-document-graph` | `src/electron/main.ts:2767` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:delete` | `src/electron/main.ts:2691` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:graph-candidates` | `src/electron/main.ts:2776` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:list` | `src/electron/main.ts:2486` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:maintain` | `src/electron/main.ts:2498` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:material-catalog` | `src/electron/main.ts:2524` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:material-image` | `src/electron/main.ts:2528` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:material-list` | `src/electron/main.ts:2518` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:material-prepare` | `src/electron/main.ts:2519` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:material-read` | `src/electron/main.ts:2525` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:material-search` | `src/electron/main.ts:2526` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:open` | `src/electron/main.ts:2714` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:prepare-argument-v5` | `src/electron/main.ts:2741` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:prepare-document-graph` | `src/electron/main.ts:2735` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:preview` | `src/electron/main.ts:2662` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:processing-context` | `src/electron/main.ts:2496` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:read-argument-evidence` | `src/electron/main.ts:2781` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:reading-source` | `src/electron/main.ts:2703` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:record-argument-v5-response` | `src/electron/main.ts:2755` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:reset-argument-v5` | `src/electron/main.ts:2723` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:retry` | `src/electron/main.ts:2681` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:search` | `src/electron/main.ts:2788` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:set-category` | `src/electron/main.ts:2488` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:status` | `src/electron/main.ts:2672` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragDocs:upload` | `src/electron/main.ts:2483` | 阶段 3 | 资料库/RAG 业务 API + 后台作业（上传/清单/解析/检索/材料/论证 V5 等） |
| `ragKnowledge:commit-batch` | `src/electron/main.ts:2839` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `ragKnowledge:get-pending-batch` | `src/electron/main.ts:2827` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `ragKnowledge:get-settings` | `src/electron/main.ts:2802` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `ragKnowledge:get-status` | `src/electron/main.ts:2823` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `ragKnowledge:mark-batch-failed` | `src/electron/main.ts:2849` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `ragKnowledge:retry-document` | `src/electron/main.ts:2864` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `ragKnowledge:set-enabled` | `src/electron/main.ts:2804` | 阶段 3 | 文档知识抽取批次（追加/状态表） |
| `resource-browser:auth-list` | `src/electron/main.ts:1647` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:auth-open` | `src/electron/main.ts:1651` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:auth-remove` | `src/electron/main.ts:1654` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:auth-resolve` | `src/electron/main.ts:1648` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:authorize` | `src/electron/main.ts:1636` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:close` | `src/electron/main.ts:1671` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:download` | `src/electron/main.ts:1676` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:scan` | `src/electron/main.ts:1447` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-browser:search` | `src/electron/main.ts:1418` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-download:cancel` | `src/electron/main.ts:1222` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-download:execute` | `src/electron/main.ts:1209` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-download:execute-automatic` | `src/electron/main.ts:1213` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-download:prepare` | `src/electron/main.ts:1201` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-download:release` | `src/electron/main.ts:1223` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-workbench:commit` | `src/electron/main.ts:1489` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-workbench:commit-applied` | `src/electron/main.ts:1616` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-workbench:decision` | `src/electron/main.ts:1465` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-workbench:download-toggle` | `src/electron/main.ts:1478` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource-workbench:navigate` | `src/electron/main.ts:1451` | 不做（本期范围外） | 带认证资源浏览器 / URL 下载：v1 不做 |
| `resource:check-health` | `src/electron/main.ts:1411` | 不做（本期范围外） | 外部资源健康检查（URL 抓取）不做 |
| `resource:choose-local-files` | `src/electron/main.ts:1402` | 阶段 3 | 改为浏览器上传 + 内容寻址存储 |
| `scene-compute:run` | `src/electron/main.ts:2154` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-compute:status` | `src/electron/main.ts:2164` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-interaction-packs:import` | `src/electron/sceneInteractionPackIpc.ts:15` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-interaction-packs:list` | `src/electron/sceneInteractionPackIpc.ts:12` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-interaction-packs:load` | `src/electron/sceneInteractionPackIpc.ts:13` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-interaction-packs:read-material` | `src/electron/sceneInteractionPackIpc.ts:14` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:delete-scene` | `src/electron/main.ts:2132` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:get-dir` | `src/electron/main.ts:2096` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:load-manifest` | `src/electron/main.ts:2098` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:load-roles` | `src/electron/main.ts:2138` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:load-scene` | `src/electron/main.ts:2117` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:save-manifest` | `src/electron/main.ts:2112` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:save-roles` | `src/electron/main.ts:2148` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `scene-skills:save-scene` | `src/electron/main.ts:2127` | 阶段 6 | 场景/H5P/交互图沙箱：后续阶段按价值取舍；首版隐藏 |
| `storage:choose-folder` | `src/electron/main.ts:1351` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `storage:get-root` | `src/electron/main.ts:1346` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `storage:recover-documents` | `src/electron/main.ts:1978` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `storage:reset` | `src/electron/main.ts:1774` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `storage:set-root` | `src/electron/main.ts:1716` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `storm-research:cancel` | `src/electron/main.ts:1959` | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `storm-research:search` | `src/electron/main.ts:1964` | 不做（本期范围外） | 联网研究/STORM：SSRF 风险，v1 不做 |
| `stt:get-port` | `src/electron/main.ts:2464` | 不做（本期范围外） | 本地 STT 后置；后续浏览器录音上传 |
| `stt:status` | `src/electron/main.ts:2461` | 不做（本期范围外） | 本地 STT 后置；后续浏览器录音上传 |
| `textbook:cancel-web-read` | `src/electron/main.ts:2634` | 不做（本期范围外） | 联网读取/证据抓取：SSRF 风险，v1 不做 |
| `textbook:command` | `src/electron/main.ts:2642` | 阶段 4 | 教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbook:figure-approval` | `src/electron/main.ts:2636` | 阶段 4 | 教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbook:list` | `src/electron/main.ts:2660` | 阶段 4 | 教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbook:read-bound-url` | `src/electron/main.ts:2632` | 不做（本期范围外） | 联网读取/证据抓取：SSRF 风险，v1 不做 |
| `textbook:read-web-evidence` | `src/electron/main.ts:2635` | 不做（本期范围外） | 联网读取/证据抓取：SSRF 风险，v1 不做 |
| `textbook:request-stop` | `src/electron/main.ts:2624` | 阶段 4 | 教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbook:source-hash` | `src/electron/main.ts:2659` | 阶段 4 | 教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbook:supplement` | `src/electron/main.ts:2633` | 阶段 4 | 教材任务/查询/停止/补充/图示审批（服务端 Job + 生成物） |
| `textbookRag:rebuild` | `src/electron/main.ts:2981` | 阶段 4 | 教材引用检索 |
| `textbookRag:search` | `src/electron/main.ts:2967` | 阶段 4 | 教材引用检索 |
| `textbookRag:status` | `src/electron/main.ts:2975` | 阶段 4 | 教材引用检索 |
| `updater:check` | `src/electron/main.ts:2994` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `updater:download` | `src/electron/main.ts:3003` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `updater:get-version` | `src/electron/main.ts:2992` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `updater:quit-and-install` | `src/electron/main.ts:3012` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `user-state:agent-task-scope` | `src/electron/main.ts:2397` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:get-root` | `src/electron/main.ts:2459` | 废弃/浏览器替代 | 无本地数据目录概念 |
| `user-state:load-agent-audit` | `src/electron/main.ts:2333` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:load-agent-checkpoints` | `src/electron/main.ts:2347` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:load-agent-operations` | `src/electron/main.ts:2377` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:load-agent-sessions` | `src/electron/main.ts:2371` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:load-agent-tasks` | `src/electron/main.ts:2401` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:load-agent-workflow-drafts` | `src/electron/main.ts:2359` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:load-cognition` | `src/electron/main.ts:2167` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-flow-statistics` | `src/electron/main.ts:2266` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-learning-episodes` | `src/electron/main.ts:2256` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-llm` | `src/electron/main.ts:2231` | 阶段 2 | 改为只读模型元数据接口（GET /llm/config）；Web 无供应商/Key 编辑 |
| `user-state:load-mastery-timeline` | `src/electron/main.ts:2245` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-profile` | `src/electron/main.ts:2208` | 阶段 1 | versioned JSONB 聚合（profile / settings），带 version 条件更新 |
| `user-state:load-resource-state` | `src/electron/main.ts:2323` | 阶段 3 | 资料/资源状态：versioned 聚合（resource-state） |
| `user-state:load-scene-assembly-audit` | `src/electron/main.ts:2445` | 阶段 6 | 场景交互/装配审计：场景能力后置 |
| `user-state:load-scene-interaction-audit` | `src/electron/main.ts:2431` | 阶段 6 | 场景交互/装配审计：场景能力后置 |
| `user-state:load-settings` | `src/electron/main.ts:2219` | 阶段 1 | versioned JSONB 聚合（profile / settings），带 version 条件更新 |
| `user-state:load-style-raw` | `src/electron/main.ts:2281` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-style-snapshot` | `src/electron/main.ts:2290` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-style-trend` | `src/electron/main.ts:2301` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:load-wordcloud` | `src/electron/main.ts:2312` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:mutate-cognition` | `src/electron/main.ts:2188` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:record-flow-statistics` | `src/electron/main.ts:2272` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:save-agent-audit` | `src/electron/main.ts:2343` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:save-agent-checkpoints` | `src/electron/main.ts:2353` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:save-agent-operations` | `src/electron/main.ts:2383` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:save-agent-sessions` | `src/electron/main.ts:2389` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:save-agent-tasks` | `src/electron/main.ts:2411` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:save-agent-workflow-drafts` | `src/electron/main.ts:2365` | 阶段 6 | Agent 会话/任务/审计/检查点：服务端 Agent 聚合（按价值取舍） |
| `user-state:save-learning-episodes` | `src/electron/main.ts:2263` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:save-llm` | `src/electron/main.ts:2240` | 废弃/浏览器替代 | Web 端不提供供应商与 Key 编辑（Q19） |
| `user-state:save-mastery-timeline` | `src/electron/main.ts:2252` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:save-profile` | `src/electron/main.ts:2215` | 阶段 1 | versioned JSONB 聚合（profile / settings），带 version 条件更新 |
| `user-state:save-resource-state` | `src/electron/main.ts:2329` | 阶段 3 | 资料/资源状态：versioned 聚合（resource-state） |
| `user-state:save-scene-assembly-audit` | `src/electron/main.ts:2455` | 阶段 6 | 场景交互/装配审计：场景能力后置 |
| `user-state:save-scene-interaction-audit` | `src/electron/main.ts:2441` | 阶段 6 | 场景交互/装配审计：场景能力后置 |
| `user-state:save-settings` | `src/electron/main.ts:2227` | 阶段 1 | versioned JSONB 聚合（profile / settings），带 version 条件更新 |
| `user-state:save-style-raw` | `src/electron/main.ts:2286` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:save-style-snapshot` | `src/electron/main.ts:2297` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:save-style-trend` | `src/electron/main.ts:2308` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:save-wordcloud` | `src/electron/main.ts:2319` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `user-state:search-cognition` | `src/electron/main.ts:2172` | 阶段 5 | 学习事件/复习/画像/认知：追加事件表或 versioned 聚合 |
| `vault:get-root` | `src/electron/main.ts:1917` | 废弃/浏览器替代 | 无本地数据目录概念 |
| `vault:knowledge-lifecycle` | `src/electron/main.ts:1870` | 阶段 1 | 笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `vault:load` | `src/electron/main.ts:1809` | 阶段 1 | 笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `vault:save` | `src/electron/main.ts:1829` | 阶段 1 | 笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `vault:save-delta` | `src/electron/main.ts:1875` | 阶段 1 | 笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `vault:save-personal-state` | `src/electron/main.ts:1908` | 阶段 1 | 笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `vault:save-reading-positions` | `src/electron/main.ts:1820` | 阶段 1 | 笔记 API：整库读 + VaultNotesDelta 兼容写 + 个人状态/阅读位置/知识生命周期（ADR-0007） |
| `window:close` | `src/electron/main.ts:3065` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:get-bounds` | `src/electron/main.ts:3073` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:is-maximized` | `src/electron/main.ts:3069` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:maximize-toggle` | `src/electron/main.ts:3058` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:minimize` | `src/electron/main.ts:3054` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:set-bounds` | `src/electron/main.ts:3078` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:theme-get` | `src/electron/main.ts:3042` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |
| `window:theme-update` | `src/electron/main.ts:3043` | 废弃/浏览器替代 | 窗口/自动更新/数据目录/本地对话框由浏览器或容器镜像取代 |

## 需改造的事件通道（preload 中无 handler，共 25）

这些通道在旧架构里是主进程→渲染进程的推送/通知（也有少量是 `ipc` 包装注册之外的引用）。Web 端统一改为 SSE（模型流 / Job 进度）或聚焦/轮询刷新；同浏览器标签页变更用 BroadcastChannel（ADR-0007）。

- `agent:data-changed`
- `application:exit-request`
- `argument-editor:data`
- `argument-editor:deleted`
- `argument-editor:saved`
- `argument-reference:changed`
- `argument-reference:invalidated`
- `community:notes-changed`
- `interactive-figure:failure`
- `learning-preparation:changed`
- `llm:stream-chunk`
- `llm:stream-end`
- `llm:stream-error`
- `progressive-learning:changed`
- `progressive-learning:knowledge`
- `rag-docs:changed`
- `resource-browser:candidate-decision`
- `resource-browser:closed`
- `resource-workbench:committed`
- `resource-workbench:state`
- `textbook:stop-requested`
- `updater:status`
- `user-state:cognition-changed`
- `window:maximized-changed`
- `window:theme-changed`

## 说明与遗留

- `user-state:*` 的 43 个通道按 ADR-0008 三类拆分：事件追加、versioned JSONB 聚合、`note_user_states`；其中 `user-state:save-llm` 废弃，`user-state:load-llm` 改为阶段 2 的服务端模型元数据。
- `llm:*` 的 5 个 IPC 不再原样暴露；阶段 2 提供 `GET /llm/config` 与 workflow 网关/SSE（ADR-0002/0006）。
- 阶段 6 / 本期范围外能力在 Web 构建中按能力白名单隐藏（Q34），不注册路由。
- 分类中的阶段编号对应原方案 §7 的阶段，但首个可部署里程碑已缩为阶段 1–2（Q4）。
