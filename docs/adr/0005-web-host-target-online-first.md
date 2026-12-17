# Web 前端使用构建期宿主目标并保持在线优先

Web 与 Electron 共用同一套 React 前端，但以构建期宿主目标（`web` / `electron`）切换：`src/host/` 定义宿主适配接口，Web 实现走 HTTP/SSE，Electron 实现走 IPC。Web 构建禁用 IndexedDB/localStorage 回退与 Electron 分支，服务器不可达时明确报错而不是静默写本地；在线优先，首版不做离线编辑。首版 Web 只构建主入口，其余 4 个 Vite 入口（论证编辑器、资源工作台、认知、Mermaid）后续改为路由页。

- Status: accepted
- Considered Options:
  - 运行时检测 `window.electronAPI` 并保留浏览器 IndexedDB 回退（否决：Web 端会出现与服务器分叉的本地数据）
  - 另起 `apps/web` 前端 fork（否决：UI 与领域代码重复维护）
- Consequences:
  - 所有写路径在 Web 目标下必须经服务器；本地回退只在 Electron 目标存在
  - `window.electronAPI` 的 82 个间接引用文件需要逐步迁到宿主适配层
