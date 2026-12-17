# 仓库布局：独立 apps/web-api 工程与 packages/core，不引入 npm workspaces

Web 服务端新建 `apps/web-api` 独立 npm 工程（自带 `package.json` 与 lockfile，提供 api/worker/migrate 三个入口），与 `apps/community-api` 形态一致；根 SPA 与 `apps/web-api` 共享的纯领域代码放到 `packages/core` 并以相对路径引用。不引入根级 npm workspaces，避免改动 Electron 打包与 423 个桌面脚本。

- Status: accepted
- Considered Options:
  - 根级 npm workspaces（否决：会波及现有 Electron 构建与大量根脚本）
  - api/worker 拆成两个工程（否决：共享代码与部署配置重复）
- Consequences:
  - `packages/core` 必须保持无 DOM、无 Electron 依赖
  - 两端各维护 TypeScript 配置与依赖版本，需要在 CI 中同时检查
