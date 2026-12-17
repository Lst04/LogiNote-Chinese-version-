# Web 后端技术栈：PostgreSQL 18、Fastify + Zod、pg-boss、scrypt

Web API 使用独立的 `loginote` PostgreSQL 数据库（与社区库分离、账号独立），部署在 PostgreSQL 18 + pgvector 上，沿用 `pg` 原生 SQL 与版本化 SQL 迁移，不引入 ORM；HTTP 层使用 Fastify + Zod（校验 schema 与 `packages/core` 共享）；后台队列使用 PostgreSQL 内的 pg-boss，不引入 Redis 或自建任务表；密码哈希与会话/CSRF/限流沿用 `apps/community-api` 的 `node:crypto` scrypt 与既有模式，不引入原生 Argon2 依赖。

- Status: accepted
- Considered Options:
  - SQLite（否决：多用户 + 独立 Worker + 任务队列场景）
  - 手写 `node:http` 路由（否决：新 API 表面积远大于 community-api）
  - 自建 `jobs` 表（否决：租约/重试/取消/清理的正确性成本高于引入 pg-boss）
  - Argon2id（否决：需要原生依赖，且与仓库已有 scrypt 实现不一致）
- Consequences:
  - 依赖 `pgvector/pgvector:pg18` 镜像；阶段 0 Spike 需验证
  - 密码哈希与文档原提法（Argon2id）不同，以本 ADR 为准
