# 模型治理：共享 Key、白名单与配额

Web 端所有模型调用统一经服务端 LLM 网关：供应商、baseURL、API Key、模型白名单与工作流绑定只来自 `.env`，支持 `openai-compatible` / `anthropic` / `gemini` / `ollama` 四种 apiType；workflow 未显式绑定时回落默认供应商/默认模型；用户只能在白名单内选择自己的默认模型，不能增删供应商或修改 Key/baseURL。每次调用写入 `llm_usage`，阶段 2 起执行每用户并发/速率限制与月度 token 配额（`.env` 配置，超限返回 429）；v1 不做计费或价格表。

- Status: accepted
- Considered Options:
  - 只支持 `openai-compatible`（否决：现有 `apiHandlers.ts` 已有四种适配，迁移成本低）
  - 每用户自带 Key（否决：改变本轮约束）
  - 只记录用量不硬性拦截（否决：共享 Key 下无法防费用失控）
- Consequences:
  - Web 设置页移除供应商编辑与 Key 输入，只保留白名单内默认模型选择
  - 共用实例 Key，配额是唯一的费用闸门
