# 笔记读写契约：整库读取、增量写入、显式冲突

v1 保持现有前端保存管线：`GET /api/v1/notes` 返回合并个人状态后的整库 `NoteItem[]`（保留旧 note id、每篇带 `version`）；写入沿用现有 `VaultNotesDelta` 形态的增量端点，服务端在事务内按笔记版本条件更新，冲突返回 409（附冲突笔记 id 与当前版本）。分页与正文按需加载推迟到有性能证据时。冲突不做自动合并：前端暂停该笔记保存并提示重新加载或另存副本；同浏览器标签用 BroadcastChannel、跨设备靠聚焦刷新发现变更，v1 不引入变更推送 SSE（SSE 仅用于模型流与 Job 进度）。

- Status: accepted
- Considered Options:
  - per-note REST + 分页/按需正文（否决：需重写 `storage.ts` 保存队列与对账逻辑）
  - 字段级自动合并（否决：v1 无真实冲突数据支撑，风险高）
  - SSE 推送变更（否决：首版收益不足以抵消连接与重连复杂度）
- Consequences:
  - 服务端仍需维护每篇笔记独立 `version` 并做事务内条件更新
  - 前端 `storage.ts` 保存管线只替换宿主传输层与 409 处理
