# 发布检查清单（Phase 10）

> 发布 Web 平台新镜像/新版本前逐项勾选。自动化项由 CI（`.github/workflows/web.yml`）与本地脚本覆盖；人工项由发布负责人确认。

## 1. 自动化门槛（CI 必过）

- [ ] `packages/core`：`npm run check` + `npm test`（共享领域语义）
- [ ] `apps/web-api`：`npm run check` + `npm run build`；`scripts/test-with-pg.sh` 全部通过（真实 PG18 + pgvector）
- [ ] `node scripts/build-web.mjs` + `node scripts/check-web-bundle.mjs`（仅 `index.html`、无 Electron/IndexedDB/localStorage/桌面入口/Key 模式）
- [ ] `node scripts/check-secrets.mjs dist-web` 与 `--diff <base>...HEAD` 0 findings
- [ ] `node scripts/check-capabilities.mjs`（Web 能力白名单只含阶段 1–10；Agent/社区/资源台/论证编辑器/场景/STT/H5P 全部隐藏且产物无入口）
- [ ] `node scripts/check-upgrade-safety.mjs`（迁移只追加、历史 checksum 未变、清单最新）
- [ ] `node scripts/check-log-safety.mjs --generate`（扫描器自检；含 UUID 不误报/激活码与 DB URL 凭证正例）
- [ ] CI 以 `LOGINOTE_E2E_KEEP=1` 跑 E2E 后执行 `node scripts/check-log-safety.mjs --dir <kept workdir>` 0 findings
- [ ] `apps/web-api/tests/phase10-ops.test.ts`（doctor/drill/upgrade/fixture）与 `phase10-authz-matrix.test.ts`（越权矩阵）通过
- [ ] `apps/web-e2e` 全链路冒烟（登录/激活→笔记冲突→导入导出→workflow→资料解析检索→教材/渐进→学习闭环→导出）
- [ ] 镜像层扫描：无 `.env`/Key 模式、api/worker 无测试文件与 source map（CI web 作业）
- [ ] `deploy/migrations-manifest.json` 已追加本次 release（如有新迁移）
- [ ] 根 `package.json`/`package-lock.json`/根 `.env.example` 未被 Web 改造误改；桌面构建回归（`node scripts/build-vite.mjs` 5 入口）通过

## 2. 安全与合规人工确认

- [ ] **CSP/HTML 清洗**：Web 不渲染服务端 HTML；Markdown/图表由客户端安全渲染，Mermaid 失败回退源码；H5P/场景 iframe 沙箱不在 Web 开启（能力隐藏）。`check-web-bundle` 禁止 `electronAPI`/`ipcRenderer`/`webSecurity` 等。
- [ ] **Cookie**：HTTPS 部署使用 `__Host-loginote_session`（`HttpOnly; SameSite=Lax; Secure; Path=/`）；HTTP 内网回退为 `loginote_session` 且无 `Secure`。由 `LOGINOTE_PUBLIC_URL` 协议决定（Phase 2 单测覆盖）。
- [ ] **错误/日志不泄露**：错误响应无堆栈/SQL/路径/Key/上游正文；`src/log.ts` 白名单 sanitizer + `check-log-safety` 抽样通过；`import_runs.report`/归档/备份不含 Key。
- [ ] **能力白名单**：`src/host/capabilities.ts` 的 `WEB_CAPABILITIES` 与 `check-capabilities.mjs` 的 `REQUIRED_WEB_CAPABILITIES` 一致；高级能力均在隐藏列表。
- [ ] **Key 扫描覆盖**：源码、`dist-web`、镜像层/文件系统（`--forbid-env-files`）、备份归档与工作区归档（`--archive`）、`import_runs.report`（verify 工具 + phase9 测试）。
- [ ] **`.env` 权限与 `.dockerignore`**：`deploy/.env` 600 且被 `.gitignore`/`.dockerignore` 排除；镜像内无 `.env`（CI `--forbid-env-files`）。
- [ ] **威胁模型 T1–T17**：按 [threat-model.md](./threat-model.md) 验收清单逐项复核并留存记录（越权矩阵、上传/SSRF/iframe、配额、导入/Job 租户隔离）。
- [ ] **运维前置**：`doctor` 在目标环境退出 0；升级前备份 + 恢复演练（isolated）通过；`/readyz` 200。

## 3. HTTPS Cookie 与反向代理自检

```bash
# 生产 HTTPS：响应 Set-Cookie 应为 __Host-loginote_session; Secure
curl -si -X POST https://<域名>/api/v1/auth/sign-in -H "Origin: https://<域名>" -H 'Content-Type: application/json' \
  -d '{"email":"...","password":"..."}' | grep -i '^set-cookie'
# HTTP 内网：loginote_session，无 Secure
curl -si -X POST http://<内网>:8080/api/v1/auth/sign-in -H "Origin: http://<内网>:8080" -H 'Content-Type: application/json' \
  -d '{"email":"...","password":"..."}' | grep -i '^set-cookie'
```

SSE 经 Caddy 需 `flush_interval -1`（已在 `deploy/caddy/Caddyfile`）；上传上限需网关 `request_body max_size` ≥ API 上限 + 1 MiB（`node scripts/check-gateway-limits.mjs` 可选复现）。

## 4. 发布记录

| 项 | 值 |
|---|---|
| 版本/tag/digest | |
| 迁移版本（最新） | |
| 发布负责人/日期 | |
| CI 运行链接 | |
| 已知限制（沿用 deployment.md §9） | |
| 回滚预案确认（upgrade-rollback.md） | |
