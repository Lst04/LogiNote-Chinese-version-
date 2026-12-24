# 桌面构建回归清单（Phase 10）

> Web 改造不得破坏桌面应用与既有构建。每次发布前在本地（或专用机器）执行；本仓库 CI 只覆盖 Web 范围（Q21），桌面回归为人工/发布门槛。

## 1. 命令

```bash
# 依赖（已在开发环境安装时跳过）
npm ci --ignore-scripts

# 桌面构建：默认配置不变，输出 5 个 HTML 入口到 dist/
node scripts/build-vite.mjs
ls dist/index.html dist/argument-editor.html dist/resource-workbench.html dist/cognition.html dist/mermaid-renderer.html

# 类型检查（已知仅剩 8 个与本次 Web 无关的既有错误，见 §3）
npm run lint

# 关键数据/行为脚本（离线合成输入，不访问网络/不写生产数据）
node --require ./scripts/node-os-userinfo-fallback.cjs --import tsx scripts/check-vault-startup.ts
node scripts/run-tsx-safe.cjs scripts/check-legacy-mastery-migration-io.ts
node scripts/run-tsx-safe.cjs scripts/check-knowledge-maintenance.ts
node scripts/run-tsx-safe.cjs scripts/check-note-json-backup.ts        # 若存在
node scripts/run-tsx-safe.cjs scripts/check-flow-question-answer.tsx
node scripts/run-tsx-safe.cjs scripts/check-teachable-acceptance.mjs   # 编号按仓库实际脚本
```

> 脚本清单以仓库 `package.json` 中 `check:*` 为准；发布时至少覆盖 vault 启动、legacy mastery 迁移、knowledge maintenance、笔记 JSON 备份/导入导出、flow 相关检查与 `build-vite`。Electron 安装包构建（`compileElectron`/electron-builder）需在具备 Windows/打包环境的机器执行，本仓库 CI 不跑。

## 2. 通过标准

- `build-vite.mjs` 退出 0，5 个入口全部生成，体积与上一版本相比无异常膨胀。
- `npm run lint` 的错误集合与 §3 基线完全一致（无新增错误）。
- 上面列出的检查脚本全部 PASS。
- 桌面端手工冒烟（可选）：打开应用 → 创建项目/知识点 → 保存/重开 → 笔记 JSON 导出/导入 → 设置读取（本地优先行为不变）。

## 3. 既有基线（不计入本次回归）

`npm run lint` 仅剩以下 8 个与 Web 改造无关的模块解析错误（仓库既有，需各自工程安装依赖后修复）：

```
apps/android/src/native-platform.ts: @capacitor/app, @capacitor/camera, @capacitor/core, @capacitor/keyboard
apps/android/capacitor.config.ts
apps/community-api/src/db.ts: pg
apps/community-api/src/mailer.ts: nodemailer
apps/community-api/src/newsFeed.ts: fast-xml-parser
```

本次 Phase 10 记录的本地结果：`build-vite.mjs` 0，5 入口；`lint` 同上 8 个既有错误；`check-vault-startup`、`check-legacy-mastery-migration-io`、`check-knowledge-maintenance` PASS。
