# 用户状态按事件、聚合、笔记级状态三类落库

桌面 `user-state/` 的二十多个整文件 JSON 在 Web 端分三类落库：追加型事件/记录（学习事件、复习记录、流统计事件、Agent 审计）进 append-only 表并以客户端稳定事件 id 幂等；可共享设定与聚合（profile、settings、风格分析、词云、resource-state、Agent 草稿/检查点）按 `(user_id, workspace_id, kind)` 存带 `version` 的行并做条件更新；笔记级个人状态（pinned、收藏、DSR 复习状态、问题、复述等）进 `note_user_states`，随笔记读取合并返回、带 `version`。LLM 供应商与 Key 不进入用户状态，用户设置最多保存模型白名单偏好。

- Status: accepted
- Considered Options:
  - 全部整块 JSONB + 版本号（否决：追加型记录失去幂等与可统计性）
  - 全部整文件 last-write-wins（否决：多标签/多设备会静默丢数据）
- Consequences:
  - 导入器与桌面 `user-state/` 文件的映射必须按类别拆分
  - 桌面与 Web 对同一聚合的写入是两套独立数据，不做同步
