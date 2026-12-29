# 系统状态页重构设计（方案 A：零迁移实时聚合排障台）

- 日期：2026-12-29
- 分支：`refactor/status-page-monitoring`（基于 `main`）
- 目标：精简掉噪音元素，以「**任务列表看全貌与真实进度 → 点击进入详情看耗时拆解与逐环节排障**」的清晰主从结构，让问题所在既对人一眼可读，也便于直接定位代码根因。

---

## 1. 设计原则与删减清单

1. **移除主屏噪音**
   - 移除 4 个大号指标卡（`接口返回 / 命中 / 入库 / 可投递`），主屏只突出真正有意义的「新增（可投递）」数，完整漏斗收纳进详情页「任务信息」Tab。
   - 移除 `TwexAPI 预计消耗积分` 提示。
   - 移除全宽黄色 `X 有 N 次检索未确认完整覆盖` Banner，降级为 X 来源行内的次要诊断标注。
   - 移除任务历史表中每行重复的 `范围` 独立列（仅在“指定部分分组”时于时间旁轻标范围名）。
   - 移除首屏「当前任务 + 任务历史」上下重复堆叠，改为**任务列表页 ↔ 任务详情页**单焦点切换。
2. **零数据库迁移（方案 A）**
   - 不新增表或列，全部基于现有 `runs`、`batches`、`run_events`、`rate_events`、`email_log` 实时只读聚合，立即可用于回看历史任务，且不触碰采集热路径。

---

## 2. 后端只读观测增强

### 2.1 `src/monitoring/run-view.ts` 新增纯函数
- `parseResumeSummary(raw: string | null | undefined)`: 只读解析 `batches.resume_json`，提取 `{ step, parkedCount, pendingItems }`，绝不下发原始 `records` 数组。
- `effectiveBatchQueriesDone(batch)`:
  - `batch.status === 'done'` → `queries_total`。
  - 未完成时若存在 `parkedCount > 0` → `Math.max(0, Math.min(queries_total - 1, Math.max(queries_done, step) - parkedCount))`。
  - 未完成但 `queries_done >= queries_total`（例如最后一个搁置步出队后正在排空 `pendingPage / pendingX`）→ 封顶为 `queries_total - 1`，确保未完成来源绝不虚报 100%。
  - 否则取 `Math.min(queries_done, queries_total)`（当 `queries_total > 0`）。
- `batchDurationSeconds(batch, now)`: `Math.max(0, floor(((batch.finished_at ?? now) - batch.created_at) / 1000))`。
- `runCollectionDurationSeconds(run, batches, now)`:
  - 若存在 `queued` 或 `running` 批次，按 `now - run.started_at` 计算；
  - 否则取所有批次最晚的 `finished_at`（无批次时回退 `run.finished_at ?? now`）减 `run.started_at`，消除邮件重发不断覆写 `runs.finished_at` 导致的 77h/53h 假时长。
- `buildBatchDiagnostic(batch, rateLimits)`: 统一生成单行可读诊断（合并 `error`、最近一次 `batch retry` 错误、`stuckReason`、`waitReason`、当前 `step` 与检索词、`defer_count`、`429/503` 计数）。
- `buildRunIssueSummary(run, batches, emailFailedCount)`: 生成任务列表单行故障摘要，按环节（来源失败/无进展 → AI 异常 → 邮件失败）输出清晰短句，正常时返回 `null`。

### 2.2 `src/http/app.ts` 接口增强（完全向后兼容）
- `attachRunProgress`（用于 `/api/runs`、`/api/status`、`/api/runs/:id`）：
  - `progress.queriesDone` 改用 `effectiveBatchQueriesDone` 汇总后的真实已完成检索数。
  - 每条 `run` 新增：`collection_duration_sec`（真实采集耗时秒数）、`collection_ended_at`、`email_failed_count`、`issue_summary`。
- `GET /api/runs/:id`：
  - 每个 `batch` 新增：`effective_queries_done`、`duration_sec`、`defer_wait_sec`、`checkpoint`（`{ step, parkedCount, pendingItems }`）、`rate_limits`（按 `[run.started_at, collectionEndedAt ?? now]` 聚合 `rate_events` 的 `{ status, count, delaySec }[]`）、`last_retry_error`（从 `run_events` 取该 batch 最近一次 `batch retry` 的错误，如 `TwexAPI HTTP 403`）、`diagnostic`。
  - `run` 新增 `email_failed_count`、`collection_duration_sec`、`collection_ended_at`、`issue_summary`。
- `GET /api/runs/:id/events`：
  - 支持可选查询参数 `source`（`x` / `google_news` / `gdelt` / `run`，其中 `run` 匹配 `source IS NULL`），便于在详情页按来源筛选日志。

---

## 3. 前端页面结构（`admin/src/pages/StatusPage.tsx`）

严格遵循 Astryx 规范（仅用 `@astryxdesign/core` 组件，零原生 `<div>`/`<span>`、零 `className=`、零 `style={{…}}`）。

### 3.1 视图 1：任务列表页（`/status`，无 `run` 参数时）
- **页头**：`系统状态` ｜ 右侧：更新时间 · 自动刷新开关 · `刷新` · `环境`
- **列表头**：`任务列表`（附总任务数） ｜ 右侧：状态筛选 `Selector`（全部状态 / 执行中 / 需要关注 / 已完成 / 已取消）
- **任务表（7 列）**：
  1. `开始`：开始时间（若为“指定部分分组”附紧凑副标题）
  2. `采集`：`StatusDot` + 采集状态（执行中 / 已完成 / 未完成 / 失败 / 已取消 / 收尾中）
  3. `邮件`：`StatusDot` + 邮件状态（已发送 / 发送失败 (N次) / 待发送 / 未发送）
  4. `真实进度`：`ProgressBar` + `done / total`（及百分比；如 `1000 / 2000` 精确占一半）
  5. `新增`：可投递新增数（若有 AI 失败附轻标）
  6. `采集用时`：基于 `collection_duration_sec` 格式化
  7. `问题摘要`：`issue_summary`（无问题显示 `—`）
  8. `操作`：`详情` 按钮（切换 URL 为 `/status?run=<id>`）
- **底部分页**：`共 N 个任务` + `上一页` / `下一页`。

### 3.2 视图 2：任务详情页（`/status?run=<id>`）
- **页头**：`← 返回任务列表` 按钮 + 任务标题（如 `2026-12-29 10:00 定时任务`）｜ 右侧：按需显示 `恢复`、`补发日报`、`取消`，以及 `自动刷新` / `刷新`
- **紧凑一行总览**（4 栏 `Grid`）：
  - 采集状态 + 真实采集用时
  - 整体真实进度（`done / total` + 百分比）
  - 可投递新增（及 AI 异常数）
  - 日报邮件状态（含失败次数）
  - 下方配一条整体真实进度 `ProgressBar`
- **当前异常区块**（仅存在任何异常时渲染）：
  - 按 `[邮件]`、`[X]`、`[Google News]`、`[GDELT]`、`[AI]` 逐条列出具体错误与停滞步骤/检索词，邮件失败附 `补发日报` 快捷按钮。
- **来源进度与耗时表（5 列）**：
  - `来源` ｜ `状态`（含下次唤醒时间）｜ `真实进度`（进度条 + `done / total`，有搁置/页内待续时附注）｜ `耗时 / 等待`（来源独立耗时 + 延后次数/等待时长 + `429/503` 计数）｜ `产出与诊断`（`+新增` + 具体报错/当前词条/未满页轻量提示）
- **底部 3 个直接展开的排障 Tab**（去掉旧版全屏弹窗嵌套）：
  - `执行记录`：支持按来源筛选（`全部 / X / Google News / GDELT / 任务`）+ 翻页；
  - `异常与等待`：来源报错 + 429/503 限流明细 + 邮件错误 + AI 失败明细；
  - `任务信息`：任务 ID、触发方式、范围、采集窗口、采集耗时 vs 结束时间、接口返回/命中/去重/过滤漏斗、完整说明 `notes`。

---

## 4. 测试与验证计划
1. 后端单元测试（[test/run-observability.test.ts](file:///Users/zangjiaao/skyeyes-monitor/test/run-observability.test.ts)）：
   - `effectiveBatchQueriesDone` 覆盖：已完成、`parkedSteps` 扣减、`queries_done >= queries_total` 但未完成（`pendingPage` 排空中）封顶 `total - 1`；
   - `runCollectionDurationSeconds` 覆盖：重发邮件导致 `runs.finished_at` 晚于 `batches.finished_at` 时仍返回真实采集耗时；
   - `/api/runs` 返回 `collection_duration_sec`、`email_failed_count`、`issue_summary` 及真实 `queriesDone`；
   - `/api/runs/:id` 返回每个来源的 `effective_queries_done`、`duration_sec`、`defer_wait_sec`、`checkpoint`、`rate_limits`、`last_retry_error`、`diagnostic`；
   - `/api/runs/:id/events?source=x` 按来源过滤正确。
2. 全量 `npm test`、`npm run typecheck`、`npm run build`。
3. Astryx 规则自检（确认零 raw `<div>`/`<span>`/`className=`/`style=`/raw hex/px）。
