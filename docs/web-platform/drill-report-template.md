# 迁移演练报告模板（Phase 9–10）

> 复制本模板为 `drills/<YYYY-MM-DD>-<env>.md`，填写后随切换申请归档。**默认输入必须是合成夹具或脱敏副本**；真实生产数据切换的最终签收不在此模板之内（见 cutover-runbook.md）。

## 1. 输入与环境

| 项 | 值 |
|---|---|
| 日期 / 执行人 | |
| 环境 | 本地 / 隔离 Compose / 预生产 |
| 镜像 tag / digest | `loginote-web-api:p1` … |
| 数据库版本 / 迁移版本 | PostgreSQL 18.x + pgvector / `010_import.sql` |
| 输入数据 | `node dist/src/cli/drill.js`（合成夹具）或 真实脱敏副本路径 + 指纹 |
| 命令 | `docker compose -f compose.yaml run --rm api node dist/src/cli/drill.js --report /reports/drill.json` |
| 报告文件 | 路径 + sha256 + 权限（应为 0600） |

## 2. 结果

| 步骤 | 结果 | 计数/备注 |
|---|---|---|
| doctor | | DB/迁移/卷/模型/备份目录 |
| dry-run | 退出码 0/2/1 | blocking / warnings |
| import（add） | | notes / note_user_states / documents / artifacts / skipped |
| verify | 通过/失败 | 失败项 |
| backup→restore（隔离库） | | 各表计数一致 |
| 工作区归档 export→restore | | 行数/Blob/ID/版本/修订一致 |
| 检索抽样 | | 命中数（fake 或生产模型） |
| 日志安全扫描 | | `check-log-safety` 行数/发现 |
| 敏感文件跳过 | | llm.json/community/Cookies 等 |
| Key 扫描（源码/产物/归档/报告） | | 0 findings |

## 3. 已知限制与结论

- 合成夹具与真实数据差异（未知字段/格式）：列出并在正式切换前用真实副本补跑 dry-run。
- 演练耗时（为切换窗口估算）：dry-run __s，import __s，全文校验 __s。
- 结论：通过 / 有条件通过（条件）/ 不通过；后续动作与负责人。
- 运维/用户签收：姓名、日期、备注（**真实生产切换前必须签字**）。
