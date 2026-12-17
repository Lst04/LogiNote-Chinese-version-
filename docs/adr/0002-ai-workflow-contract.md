# AI 请求契约：workflow 网关与服务端 Job

浏览器永远不向服务端传递提示词模板、供应商、baseURL 或 API Key。服务端持有提示词模板、上下文读取、模型与供应商绑定、预算与配额：同步交互式 AI 通过以 workflowId 和类型化领域输入寻址的 workflow 端点执行；长任务或改变状态的流程通过服务端 Job/业务端点执行。未迁移到该契约的 AI 入口在 Web 端隐藏，不暴露通用 `llm:request` 代理。

- Status: accepted
- Considered Options:
  - 严格业务动作端点（否决：42 个 workflow 全部逐个改造成独立业务端点的首版成本过高）
  - 通用 LLM 代理（否决：浏览器可传任意 systemPrompt/provider/apiKey，无法守住共享 Key 与配额）
  - 混合：同步交互走 workflow 网关，长任务走服务端 Job/业务端点（采纳）
- Consequences:
  - 首版只开放已迁移的工作流 UI；其余 AI 功能在 Web 端隐藏
  - 提示词模板与上下文组装逐步从渲染进程迁到服务端共享核心
