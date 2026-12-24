# LogiNote Web E2E（阶段 1 冒烟骨架）

独立的 Playwright 冒烟工程，不修改根工程依赖或 lockfile。使用 `playwright-core` 与系统 Chrome（默认 `/usr/bin/google-chrome`，可用 `CHROME_PATH` 覆盖），不下载浏览器二进制。

## 运行

本地一键（推荐；构造临时静态站点 + 本地 API + 临时 PostgreSQL 18）：

```bash
cd apps/web-api && npm ci && npm run build
cd ../.. && node scripts/build-web.mjs
cd apps/web-e2e && npm ci && npm run test:with-stack
```

或对已运行的服务（例如 `deploy/compose.yaml` 的 gateway 或任意提供 `/healthz`、`/readyz`、`/api/v1/*` 的地址）：

```bash
WEB_E2E_BASE_URL=http://127.0.0.1:8080 CHROME_PATH=/usr/bin/google-chrome npm test
```

## 覆盖范围

（阶段 2–8）完整链路：管理员登录 → 账号管理创建成员 → 激活码仅显示一次 → 退出后重新登录不显示激活码 → 成员激活并设置密码 → 保存设置/学习画像/知识点整理并刷新持久化 → 退出 → 重新登录；全程断言未写入 localStorage/IndexedDB，Web 设置页不出现本地目录/加密/云同步/模型 Key 编辑。阶段 3 追加：新建项目/知识笔记并自动保存与刷新持久、个人状态置顶/颜色、阅读位置保存、同浏览器标签经 BroadcastChannel 同步、跨浏览器上下文同时编辑触发 409 冲突对话框（草稿保留、另存副本、重新加载最新版本）、JSON 导出下载、导入预览/missing/replace 恢复、删除笔记。

阶段 5–7 追加：资料库上传/解析/索引/检索与重建索引；教材/渐进课程服务端任务（进度恢复、章节只读预览、浏览器端 Mermaid 图示渲染与无效源码回退、Markdown/JSON 导出、慢速任务停止后保留已完成章节、渐进课程进度持久化与导出）。阶段 8 追加：简测生成→作答→评估→确认写入（复习记录 + DSR）、复习对话→评分→确认写入、认知预览→确认（409 冲突后重新预览）、画像/掌握度读模型与报告下载；未迁移入口保持隐藏。

- Web 宿主静态站点加载成功，不出现未捕获页面错误。
- 状态页显示服务器就绪状态、迁移版本与存储可写。
- `GET /api/v1/unknown` 经同源返回 404 统一错误包（`ok:false, error.code=not_found`）。
- 服务器不可达时（伪造的离线端点）显示明确错误页，不写入 localStorage/IndexedDB 数据。

## CI 运行方式

`.github/workflows/web.yml` 的 `web` job 按以下顺序执行（与本地等价）：

```bash
node scripts/build-web.mjs && node scripts/check-web-bundle.mjs
cd apps/web-api && npm ci && npm run build && cd ../..
cd apps/web-e2e && npm ci
npx playwright-core install-deps chromium   # 安装系统依赖（需要 sudo）
npx playwright-core install chromium        # 下载 Playwright 自带的 Chromium
CHROME_PATH="$(node -e "const {chromium}=require('playwright-core'); console.log(chromium.executablePath())")" \
  bash apps/web-e2e/scripts/run-with-stack.sh
```

`run-with-stack.sh` 接受 `CHROME_PATH` 覆盖默认的 `/usr/bin/google-chrome`；CI 中 `playwright-core install chromium` 安装的浏览器即通过该变量传入。
