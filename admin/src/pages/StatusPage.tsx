import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { Grid } from "@astryxdesign/core/Grid";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, VStack } from "@astryxdesign/core/Layout";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { Table, pixel, proportional } from "@astryxdesign/core/Table";
import { Heading, Text } from "@astryxdesign/core/Text";
import { api, formatTime } from "../api";

const STATUS: Record<string, string> = {
  running: "执行中", partial: "部分失败", failed: "失败", cancelled: "已取消",
  completed: "已完成", incomplete: "未完成", finalizing: "收尾中",
};
const SOURCE: Record<string, string> = { x: "X", google_news: "Google News", gdelt: "GDELT" };
const EMAIL: Record<string, string> = { sent: "已发送", failed: "发送失败", skipped: "未发送", sending: "发送中" };
const EVENTS: Record<string, string> = {
  "run started": "任务开始", "batch started": "开始或恢复来源", "source query request": "请求上游",
  "source query response": "收到响应", "source query wait": "接口等待", "source query result": "命中校验",
  "source page stored": "保存本页", "source query cached": "复用查询", "source query skipped": "跳过检索",
  "source query error": "请求失败", "batch deferred": "延后续跑", "batch retry": "错误重试",
  "batch failed": "来源失败", "batch done": "来源完成", "run cancelled": "取消任务", "run finalized": "任务结束",
  "daily email resent": "补发日报",
};
const REASONS: Record<string, string> = {
  global_duplicate: "与已有内容重复", page_duplicate_or_invalid: "页内重复或格式无效", insert_conflict: "已存在相同记录",
  "time:out_of_window": "超出采集窗口", "time:unknown": "发布时间不明", relevance: "相关度不足",
  "rule:short": "正文过短", "rule:word": "命中排除词", "rule:blocked": "账号被屏蔽",
  "rule:retweet": "转发", "rule:ad": "广告", "rule:followers": "粉丝数不足", "rule:account_age": "账号年龄不足",
  missing_attribution: "缺少命中目标", record_error: "条目处理异常",
};

const isActive = (status: string) => ["running", "partial", "finalizing"].includes(status);
const canResendEmail = (run: Run) => !isActive(run.status) && run.email_status !== "sent";

interface Progress {
  estimatedCredits: number;
  incompleteQueries: number;
  pending: number;
  enqueued: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
  received: number;
  fetched: number;
  deduped: number;
  filtered: number;
  added: number;
  queriesDone: number;
  queriesTotal: number;
  calls: number;
}
interface Run extends Record<string, unknown> {
  id: string;
  trigger: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  deadline_at: string;
  window_start: string;
  window_end: string;
  batches_total: number;
  records_added: number;
  translation_failed: number;
  relevance_failed: number;
  email_status: string | null;
  email_error: string | null;
  email_failed_count: number;
  collection_ended_at: string | null;
  collection_duration_sec: number | null;
  issue_summary: string | null;
  notes: string | null;
  scope: { mode: string; countries: Array<{ id: string; name: string }>; targetCount: number } | null;
  progress: Progress;
}
interface Query {
  countryName?: string;
  targetName?: string;
  terms?: string[];
  query?: string;
  step?: number;
  page?: number;
  estimatedCredits?: number;
  truncated?: boolean;
  edition?: string;
  rawItems?: number;
  matchedItems?: number;
  inserted?: number;
  added?: number;
  storeOnly?: number;
  deduped?: number;
  filtered?: number;
  providerFiltered?: number;
  status?: number;
  error?: string;
  reason?: string;
  reasons?: Record<string, number>;
  deferred?: boolean;
  deferReason?: string;
  nextStep?: number;
  nextPage?: number;
  delaySeconds?: number;
  unprocessed?: number;
}
interface RateLimitBucket {
  status: number;
  count: number;
  delaySec: number;
}
interface Batch extends Record<string, unknown> {
  id: string;
  source: string;
  status: string;
  phase?: string | null;
  queries_done: number;
  effective_queries_done: number;
  queries_total: number;
  incomplete_queries?: number;
  items_received: number;
  items_fetched: number;
  items_deduped: number;
  items_filtered: number;
  items_added: number;
  calls: number;
  attempts: number;
  defer_count: number;
  defer_wait_sec: number;
  duration_sec: number | null;
  next_wake_at: string | null;
  error: string | null;
  last_retry_error: string | null;
  diagnostic: string | null;
  checkpoint: { step: number | null; parkedCount: number; pendingItems: number };
  rate_limits: RateLimitBucket[];
  activity: { label: string; stuckReason: string | null; lastActivityAt: string | null };
  query: Query | null;
  waitReason?: string | null;
}
interface Event extends Record<string, unknown> {
  id: number;
  created_at: string;
  source: string | null;
  batch_id: string | null;
  type: string;
  details: Query;
}
interface Detail {
  run: Run;
  stallReason: string | null;
  batches: Batch[];
  records: { stored: number; deliverable: number; translationFailed: number; relevanceFailed: number };
  issues: Array<Record<string, unknown> & {
    id: string;
    source: string;
    matched_target: string;
    translation_error: string | null;
    relevance_error: string | null;
  }>;
}
interface Overview {
  timezone: string;
  utcOffset: string;
  nextRun: string | null;
  scheduleHour: number;
  windowHours: number;
  stuckBatches: number;
  runs: Run[];
  countries: Array<Record<string, unknown> & { id: string; name: string; today: number; yesterday: number; total: number }>;
  sources: Record<string, Record<string, unknown> & {
    label: string;
    enabled: boolean;
    configured: boolean;
    lastStatus: string | null;
    lastError: string | null;
  }>;
}
interface History { runs: Run[]; total: number; pageSize: number }
interface EventPage { events: Event[]; nextBefore: number | null }

function scopeLabel(run: Run): string {
  if (!run.scope) return "历史任务";
  const names = run.scope.countries.map((country) => country.name).join("、");
  return run.scope.mode === "all" ? `全部分组 · ${run.scope.countries.length}` : names || "指定分组";
}

function partialScopeHint(run: Run): string | null {
  if (!run.scope || run.scope.mode === "all") return null;
  return scopeLabel(run);
}

function formatProgress(done: number, total: number): string {
  if (total <= 0) return "—";
  const pct = Math.min(100, Math.floor((done / total) * 100));
  return `${done.toLocaleString()} / ${total.toLocaleString()} (${pct}%)`;
}

function formatDurationSec(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

function durationBetween(start: string, end?: string | null): string {
  const startMs = Date.parse(start);
  const endMs = end ? Date.parse(end) : Date.now();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "—";
  return formatDurationSec(Math.floor((endMs - startMs) / 1000));
}

function preciseTime(value: string | null | undefined, zone: string): string {
  if (!value || Number.isNaN(Date.parse(value))) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(new Date(value));
}

function eventSummary(event: Event): string {
  const d = event.details;
  if (event.type === "run finalized") {
    if (d.reason === "preempt") return "已到下一次定时运行，按已有结果结束";
    if (d.reason === "deadline") return "采集长时间没有进展，按已有结果结束";
    return "采集完成，汇总结束";
  }
  if (event.type === "source query response") return `HTTP ${d.status ?? "—"}`;
  if (event.type === "source query result") return `上游返回 ${d.rawItems ?? 0} → 命中 ${d.matchedItems ?? 0}${d.truncated ? " · 未满页" : ""}`;
  if (event.type === "source query cached") return `复用同一查询 · 命中 ${d.matchedItems ?? 0}`;
  if (event.type === "source query skipped") return d.reason ?? "跳过";
  if (event.type === "source page stored") {
    const reasons = Object.entries(d.reasons ?? {}).map(([reason, count]) => `${REASONS[reason] ?? reason} ${count}`).join("；");
    return `入库 ${d.inserted ?? 0} · 可投递 ${d.added ?? 0}${d.storeOnly ? ` · 仅留档 ${d.storeOnly}` : ""}${reasons ? `；${reasons}` : ""}${d.deferred ? `；剩余 ${d.unprocessed ?? 0} 条待续` : ""}`;
  }
  if (event.type === "batch deferred" || event.type === "source query wait") return `${d.reason ?? "等待续跑"}；${d.delaySeconds ?? 0} 秒后唤醒`;
  return d.error ?? d.query ?? d.reason ?? "—";
}

function runState(run: Run) {
  const label = STATUS[run.status] ?? run.status;
  const variant = run.status === "failed" ? "error"
    : ["partial", "incomplete"].includes(run.status) ? "warning"
      : run.status === "completed" ? "success"
        : isActive(run.status) ? "accent" : "neutral";
  return (
    <HStack gap={2} align="center">
      <StatusDot variant={variant} label={label} />
      <Text type="body">{label}</Text>
    </HStack>
  );
}

function emailState(run: Run) {
  const status = run.email_status;
  if (!status && isActive(run.status)) {
    return (
      <HStack gap={2} align="center">
        <StatusDot variant="neutral" label="待发送" />
        <Text type="body" color="secondary">待发送</Text>
      </HStack>
    );
  }
  if (status === "sent") {
    return (
      <HStack gap={2} align="center">
        <StatusDot variant="success" label="已发送" />
        <Text type="body">已发送</Text>
      </HStack>
    );
  }
  if (status === "failed") {
    const label = run.email_failed_count > 1 ? `失败 ×${run.email_failed_count}` : "发送失败";
    return (
      <HStack gap={2} align="center">
        <StatusDot variant="error" label={label} tooltip={run.email_error ?? undefined} />
        <Text type="body">{label}</Text>
      </HStack>
    );
  }
  if (status === "sending") {
    return (
      <HStack gap={2} align="center">
        <StatusDot variant="accent" label="发送中" />
        <Text type="body">发送中</Text>
      </HStack>
    );
  }
  const label = EMAIL[status ?? ""] ?? "未发送";
  return (
    <HStack gap={2} align="center">
      <StatusDot variant="neutral" label={label} />
      <Text type="body" color="secondary">{label}</Text>
    </HStack>
  );
}

function batchLabel(batch: Batch): string {
  if (batch.activity.stuckReason) return "无进展";
  return ({
    "处理翻译、评分和入库": "处理内容",
    "按计划等待续跑": "等待续跑",
    "等待请求间隔或限流重试": "接口等待",
    "读取响应并校验命中": "校验结果",
    "查询上游接口": "查询中",
    "已入队，等待执行": "排队中",
  })[batch.activity.label] ?? batch.activity.label;
}

function progressVariant(status: string, hasError: boolean): "success" | "error" | "warning" | "accent" | "neutral" {
  if (status === "completed" || status === "done") return "success";
  if (status === "failed" || hasError) return "error";
  if (status === "incomplete" || status === "partial") return "warning";
  if (status === "cancelled") return "neutral";
  return "accent";
}

function rateSummary(limits: RateLimitBucket[]): string {
  if (!limits || limits.length === 0) return "";
  return limits.map((item) => `${item.status} ×${item.count} (${formatDurationSec(item.delaySec)})`).join(" · ");
}

export function StatusPage() {
  const [params, setParams] = useSearchParams();
  const selectedId = params.get("run") ?? "";
  const [overview, setOverview] = useState<Overview | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [eventPage, setEventPage] = useState<EventPage | null>(null);
  const [eventCursor, setEventCursor] = useState<number | null>(null);
  const [eventTrail, setEventTrail] = useState<Array<number | null>>([]);
  const [eventSource, setEventSource] = useState("all");
  const [detailTab, setDetailTab] = useState("events");
  const [historyPage, setHistoryPage] = useState(1);
  const [filter, setFilter] = useState("all");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [resendId, setResendId] = useState<string | null>(null);
  const [environmentOpen, setEnvironmentOpen] = useState(false);

  function openRun(id: string) {
    setDetail(null);
    setEventPage(null);
    setDetailError("");
    setEventCursor(null);
    setEventTrail([]);
    setEventSource("all");
    setDetailTab("events");
    setParams({ run: id });
  }

  function backToList() {
    setDetail(null);
    setEventPage(null);
    setDetailError("");
    setParams({});
  }

  useEffect(() => {
    let alive = true;
    let inflight = false;
    async function reload() {
      if (inflight) return;
      inflight = true;
      try {
        const [status, runs] = await Promise.all([
          api<Overview>("/api/status"),
          selectedId ? Promise.resolve(null) : api<History>(`/api/runs?page=${historyPage}&status=${filter}`),
        ]);
        if (alive) {
          setOverview(status);
          if (runs) setHistory(runs);
          setError("");
          setUpdatedAt(new Date().toISOString());
        }
      } catch (reason) {
        if (alive) setError(reason instanceof Error ? reason.message : "刷新失败");
      } finally {
        inflight = false;
      }
    }
    void reload();
    const timer = autoRefresh ? window.setInterval(() => { if (!document.hidden) void reload(); }, 10000) : null;
    return () => { alive = false; if (timer !== null) window.clearInterval(timer); };
  }, [selectedId, historyPage, filter, autoRefresh, refreshKey]);

  useEffect(() => {
    if (!selectedId) return;
    let alive = true;
    let inflight = false;
    async function reload() {
      if (inflight) return;
      inflight = true;
      try {
        const eventQuery = new URLSearchParams();
        if (eventCursor !== null) eventQuery.set("before", String(eventCursor));
        if (eventSource !== "all") eventQuery.set("source", eventSource);
        const querySuffix = eventQuery.toString() ? `?${eventQuery.toString()}` : "";
        const [result, events] = await Promise.all([
          api<Detail>(`/api/runs/${encodeURIComponent(selectedId)}`),
          detailTab === "events"
            ? api<EventPage>(`/api/runs/${encodeURIComponent(selectedId)}/events${querySuffix}`)
            : Promise.resolve(null),
        ]);
        if (alive) {
          setDetail(result);
          if (events) setEventPage(events);
          setDetailError("");
          setUpdatedAt(new Date().toISOString());
        }
      } catch (reason) {
        if (alive) setDetailError(reason instanceof Error ? reason.message : "详情读取失败");
      } finally {
        inflight = false;
      }
    }
    void reload();
    const timer = autoRefresh ? window.setInterval(() => { if (!document.hidden) void reload(); }, 10000) : null;
    return () => { alive = false; if (timer !== null) window.clearInterval(timer); };
  }, [selectedId, eventCursor, eventSource, detailTab, autoRefresh, refreshKey]);

  async function action(type: "requeue" | "cancel" | "resend", runId?: string) {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError("");
    try {
      const path = type === "cancel"
        ? `/api/runs/${runId}/cancel`
        : type === "resend"
          ? `/api/runs/${runId}/email`
          : runId ? `/api/runs/${runId}/requeue` : "/api/runs/requeue";
      const result = await api<{ batches?: number; cancelledBatches?: number; warning?: string | null; recipients?: string[] }>(path, { method: "POST" });
      setCancelId(null);
      setResendId(null);
      const resent = result.recipients?.length ? `已补发日报给 ${result.recipients.join("、")}` : "已补发日报";
      setNotice(result.warning ?? (
        type === "cancel"
          ? `已取消 ${result.cancelledBatches ?? 0} 个未完成来源`
          : type === "resend"
            ? resent
            : `已重新入队 ${result.batches ?? 0} 个采集来源`
      ));
      if (result.warning) setActionError(result.warning);
      setRefreshKey((key) => key + 1);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "操作失败");
    } finally {
      setActionBusy(false);
    }
  }

  const zone = overview?.timezone ?? "Asia/Shanghai";
  const time = (value?: string | null) => formatTime(value, zone);
  const activityTime = (value?: string | null) => preciseTime(value, zone);
  const clock = (value?: string | null) => value
    ? new Intl.DateTimeFormat("zh-CN", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(value))
    : "—";
  const historyPages = Math.max(1, Math.ceil((history?.total ?? 0) / 20));

  const run = detail?.run ?? null;
  const batches = detail?.batches ?? [];
  const problemBatches = batches.filter((item) => item.status === "failed" || item.status === "cancelled" || Boolean(item.activity.stuckReason));
  const aiIssues = (detail?.records.translationFailed ?? 0) + (detail?.records.relevanceFailed ?? 0);
  const canRecover = Boolean(
    run && ["running", "partial", "failed"].includes(run.status) && batches.some((batch) =>
      batch.activity.stuckReason
      || (batch.status === "queued" && !batch.next_wake_at)
      || (batch.status === "failed" && batch.error?.startsWith("未入队"))),
  );
  const rateSummaryRows = batches.flatMap((batch) =>
    (batch.rate_limits ?? []).map((bucket) => ({
      id: `${batch.id}-${bucket.status}`,
      source: SOURCE[batch.source] ?? batch.source,
      status: `HTTP ${bucket.status}`,
      count: bucket.count,
      delay: formatDurationSec(bucket.delaySec),
    })),
  );

  return (
    <VStack gap={5}>
      {!selectedId ? (
        <>
          <HStack justify="between" align="center" wrap="wrap" gap={3}>
            <Heading level={1}>系统状态</Heading>
            <HStack gap={3} align="center" wrap="wrap">
              <Text type="supporting" color="secondary">{clock(updatedAt)}</Text>
              <CheckboxInput label="自动刷新" value={autoRefresh} onChange={setAutoRefresh} />
              <Button label="刷新" variant="secondary" size="sm" onClick={() => setRefreshKey((key) => key + 1)} />
              <Button label="环境" variant="ghost" size="sm" onClick={() => setEnvironmentOpen(true)} />
            </HStack>
          </HStack>
          {error ? <Banner status="error" title="刷新失败" description={error} /> : null}
          {notice ? <Banner status="success" title={notice} isDismissable onDismiss={() => setNotice("")} /> : null}
          {actionError ? <Banner status="error" title="操作失败" description={actionError} /> : null}

          <VStack gap={3}>
            <HStack justify="between" align="center" gap={3} wrap="wrap">
              <HStack gap={2} align="center">
                <Heading level={2}>任务列表</Heading>
                {history ? <Text type="supporting" color="secondary">{`共 ${history.total} 个任务`}</Text> : null}
              </HStack>
              <Selector
                label="任务状态"
                isLabelHidden
                value={filter}
                onChange={(value) => { setFilter(value); setHistoryPage(1); }}
                options={[
                  { value: "all", label: "全部状态" },
                  { value: "active", label: "执行中" },
                  { value: "attention", label: "需要关注" },
                  { value: "completed", label: "已完成" },
                  { value: "cancelled", label: "已取消" },
                ]}
              />
            </HStack>

            <Table
              density="balanced"
              idKey="id"
              data={history?.runs ?? []}
              columns={[
                {
                  width: pixel(152),
                  key: "started_at",
                  header: "开始",
                  renderCell: (row) => {
                    const hint = partialScopeHint(row);
                    return (
                      <VStack gap={1}>
                        <Text type="body">{time(row.started_at)}</Text>
                        {hint ? <Text type="supporting" color="secondary">{hint}</Text> : null}
                      </VStack>
                    );
                  },
                },
                { width: pixel(108), key: "status", header: "采集", renderCell: runState },
                { width: pixel(116), key: "email", header: "邮件", renderCell: emailState },
                {
                  width: proportional(2, { minWidth: 200 }),
                  key: "progress",
                  header: "真实进度",
                  renderCell: (row) => (
                    <ProgressBar
                      label="检索进度"
                      isLabelHidden
                      value={row.progress.queriesDone}
                      max={Math.max(1, row.progress.queriesTotal)}
                      hasValueLabel
                      isIndeterminate={isActive(row.status) && row.progress.queriesTotal === 0}
                      formatValueLabel={() => formatProgress(row.progress.queriesDone, row.progress.queriesTotal)}
                      variant={progressVariant(row.status, row.progress.failed > 0)}
                    />
                  ),
                },
                {
                  width: pixel(84),
                  key: "records_added",
                  header: "新增",
                  renderCell: (row) => {
                    const warn = row.relevance_failed > 0 || row.translation_failed > 0;
                    return (
                      <HStack gap={1} align="center">
                        <Text type="body">{row.records_added.toLocaleString()}</Text>
                        {warn ? <Icon icon="warning" color="warning" size="sm" label="AI 处理异常" /> : null}
                      </HStack>
                    );
                  },
                },
                {
                  width: pixel(112),
                  key: "duration",
                  header: "采集用时",
                  renderCell: (row) => row.collection_duration_sec != null
                    ? formatDurationSec(row.collection_duration_sec)
                    : durationBetween(row.started_at, row.finished_at),
                },
                {
                  width: proportional(2, { minWidth: 200 }),
                  key: "issue_summary",
                  header: "问题摘要",
                  renderCell: (row) => (
                    <Text type="supporting" color={row.issue_summary ? "primary" : "secondary"}>
                      {row.issue_summary ?? "—"}
                    </Text>
                  ),
                },
                {
                  width: pixel(76),
                  key: "actions",
                  header: "操作",
                  renderCell: (row) => <Button label="详情" variant="ghost" size="sm" onClick={() => openRun(row.id)} />,
                },
              ]}
            />

            <HStack justify="between" align="center" gap={2}>
              <Text type="supporting" color="secondary">{`${history?.total ?? 0} 个任务`}</Text>
              <HStack gap={2} align="center">
                <Button label="上一页" variant="ghost" size="sm" isDisabled={historyPage <= 1} onClick={() => setHistoryPage((page) => page - 1)} />
                <Text type="supporting">{`${historyPage} / ${historyPages}`}</Text>
                <Button label="下一页" variant="ghost" size="sm" isDisabled={historyPage >= historyPages} onClick={() => setHistoryPage((page) => page + 1)} />
              </HStack>
            </HStack>
          </VStack>
        </>
      ) : (
        <>
          <HStack justify="between" align="center" wrap="wrap" gap={3}>
            <HStack gap={2} align="center" wrap="wrap">
              <Button label="← 返回列表" variant="ghost" size="sm" onClick={backToList} />
              <Heading level={1}>
                {run ? `${time(run.started_at)} ${run.trigger === "manual" ? "手动任务" : "定时任务"}` : "任务详情"}
              </Heading>
              {run && partialScopeHint(run) ? <Text type="supporting" color="secondary">{partialScopeHint(run)}</Text> : null}
            </HStack>
            <HStack gap={2} align="center" wrap="wrap">
              <Text type="supporting" color="secondary">{clock(updatedAt)}</Text>
              <CheckboxInput label="自动刷新" value={autoRefresh} onChange={setAutoRefresh} />
              <Button label="刷新" variant="secondary" size="sm" onClick={() => setRefreshKey((key) => key + 1)} />
              {run && canResendEmail(run) ? (
                <Button label="补发日报" variant="primary" size="sm" isDisabled={actionBusy} onClick={() => setResendId(run.id)} />
              ) : null}
              {run && canRecover ? (
                <Button label="恢复" variant="primary" size="sm" isDisabled={actionBusy} onClick={() => { void action("requeue", run.id); }} />
              ) : null}
              {run && (isActive(run.status) || run.status === "failed") ? (
                <Button label="取消" variant="ghost" size="sm" isDisabled={actionBusy} onClick={() => setCancelId(run.id)} />
              ) : null}
            </HStack>
          </HStack>

          {notice ? <Banner status="success" title={notice} isDismissable onDismiss={() => setNotice("")} /> : null}
          {actionError ? <Banner status="error" title="操作失败" description={actionError} /> : null}
          {detailError ? <Banner status="error" title="任务读取失败" description={detailError} /> : null}

          {!detail || !run ? (
            <Text type="body" color="secondary">加载中…</Text>
          ) : (
            <VStack gap={5}>
              <Grid columns={4} gap={4}>
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">采集状态</Text>
                  {runState(run)}
                  <Text type="supporting" color="secondary">
                    {`采集用时 ${run.collection_duration_sec != null ? formatDurationSec(run.collection_duration_sec) : durationBetween(run.started_at, run.finished_at)}`}
                  </Text>
                </VStack>
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">真实进度</Text>
                  <Text type="large" weight="semibold">{formatProgress(run.progress.queriesDone, run.progress.queriesTotal)}</Text>
                  <Text type="supporting" color="secondary">{`来源完成 ${run.progress.done} / ${run.batches_total}`}</Text>
                </VStack>
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">可投递新增</Text>
                  <Text type="large" weight="semibold">{`${(detail.records.deliverable ?? run.records_added).toLocaleString()} 条`}</Text>
                  <Text type="supporting" color="secondary">{aiIssues > 0 ? `AI 异常 ${aiIssues} 条` : "AI 处理正常"}</Text>
                </VStack>
                <VStack gap={1}>
                  <Text type="supporting" color="secondary">日报邮件</Text>
                  {emailState(run)}
                  <Text type="supporting" color="secondary">
                    {run.email_failed_count > 0 ? `累计失败 ${run.email_failed_count} 次` : run.email_status === "sent" ? "已投递" : "—"}
                  </Text>
                </VStack>
              </Grid>

              <ProgressBar
                label="整体真实进度"
                value={run.progress.queriesDone}
                max={Math.max(1, run.progress.queriesTotal)}
                hasValueLabel
                isIndeterminate={isActive(run.status) && run.progress.queriesTotal === 0}
                formatValueLabel={() => formatProgress(run.progress.queriesDone, run.progress.queriesTotal)}
                variant={progressVariant(run.status, problemBatches.length > 0)}
              />

              {run.email_error || detail.stallReason || problemBatches.length > 0 || aiIssues > 0 ? (
                <VStack gap={2}>
                  {run.email_error ? <Banner status="error" title="邮件发送失败" description={run.email_error} /> : null}
                  {detail.stallReason ? <Banner status="warning" title="任务超时" description={detail.stallReason} /> : null}
                  {problemBatches.map((batch) => (
                    <HStack key={batch.id} gap={2} align="center" wrap="wrap">
                      <Icon icon="warning" color={batch.status === "failed" || batch.activity.stuckReason ? "error" : "warning"} size="sm" />
                      <Text type="body">
                        {`[${SOURCE[batch.source] ?? batch.source}] ${batch.diagnostic ?? batch.error ?? batch.activity.stuckReason ?? batchLabel(batch)}`}
                      </Text>
                    </HStack>
                  ))}
                  {aiIssues > 0 ? (
                    <HStack gap={2} align="center" wrap="wrap">
                      <Icon icon="warning" color="warning" size="sm" />
                      <Text type="body">
                        {`[AI] ${[
                          detail.records.translationFailed ? `翻译失败 ${detail.records.translationFailed} 条` : "",
                          detail.records.relevanceFailed ? `评分失败 ${detail.records.relevanceFailed} 条` : "",
                        ].filter(Boolean).join(" · ")}`}
                      </Text>
                      <Button label="查看明细" variant="ghost" size="sm" onClick={() => setDetailTab("issues")} />
                    </HStack>
                  ) : null}
                </VStack>
              ) : null}

              <VStack gap={2}>
                <Heading level={2}>来源进度与耗时</Heading>
                <Table
                  density="balanced"
                  idKey="id"
                  data={batches}
                  columns={[
                    {
                      width: pixel(120),
                      key: "source",
                      header: "来源",
                      renderCell: (row) => SOURCE[row.source] ?? row.source,
                    },
                    {
                      width: pixel(124),
                      key: "state",
                      header: "状态",
                      renderCell: (row) => {
                        const label = batchLabel(row);
                        const variant = row.activity.stuckReason || row.status === "failed" ? "error"
                          : row.status === "done" ? "success"
                            : row.status === "cancelled" ? "neutral"
                              : row.status === "queued" || row.phase === "pacing" ? "warning" : "accent";
                        return (
                          <VStack gap={1}>
                            <HStack gap={2} align="center">
                              <StatusDot variant={variant} label={label} tooltip={row.diagnostic ?? row.error ?? row.activity.stuckReason ?? row.activity.label} />
                              <Text type="body">{label}</Text>
                            </HStack>
                            {row.next_wake_at && row.status === "queued" ? (
                              <Text type="supporting" color="secondary">{`唤醒 ${clock(row.next_wake_at)}`}</Text>
                            ) : null}
                          </VStack>
                        );
                      },
                    },
                    {
                      width: proportional(2, { minWidth: 200 }),
                      key: "progress",
                      header: "真实进度",
                      renderCell: (row) => {
                        const extras = [
                          row.checkpoint.parkedCount > 0 ? `搁置 ${row.checkpoint.parkedCount}` : "",
                          row.checkpoint.pendingItems > 0 ? `页内待续 ${row.checkpoint.pendingItems}` : "",
                        ].filter(Boolean).join(" · ");
                        return (
                          <VStack gap={1}>
                            <ProgressBar
                              label={`${SOURCE[row.source] ?? row.source} 进度`}
                              isLabelHidden
                              value={row.effective_queries_done}
                              max={Math.max(1, row.queries_total)}
                              hasValueLabel
                              formatValueLabel={() => formatProgress(row.effective_queries_done, row.queries_total)}
                              variant={progressVariant(row.status, Boolean(row.activity.stuckReason))}
                            />
                            {extras ? <Text type="supporting" color="secondary">{extras}</Text> : null}
                          </VStack>
                        );
                      },
                    },
                    {
                      width: proportional(2, { minWidth: 190 }),
                      key: "timing",
                      header: "耗时 / 等待",
                      renderCell: (row) => {
                        const waitText = row.defer_count > 0
                          ? `延后 ${row.defer_count} 次${row.defer_wait_sec > 0 ? ` · 等 ${formatDurationSec(row.defer_wait_sec)}` : ""}`
                          : "";
                        const limits = rateSummary(row.rate_limits);
                        return (
                          <VStack gap={1}>
                            <Text type="body">{formatDurationSec(row.duration_sec)}</Text>
                            {waitText ? <Text type="supporting" color="secondary">{waitText}</Text> : null}
                            {limits ? <Text type="supporting" color="secondary">{limits}</Text> : null}
                          </VStack>
                        );
                      },
                    },
                    {
                      width: proportional(3, { minWidth: 240 }),
                      key: "diagnostic",
                      header: "产出与诊断",
                      renderCell: (row) => {
                        const head = `+${row.items_added.toLocaleString()} 条${(row.incomplete_queries ?? 0) > 0 ? ` · ${row.incomplete_queries} 条未满页` : ""}`;
                        return (
                          <VStack gap={1}>
                            <Text type="body">{head}</Text>
                            {row.diagnostic ? <Text type="supporting" color="secondary">{row.diagnostic}</Text> : null}
                          </VStack>
                        );
                      },
                    },
                  ]}
                />
              </VStack>

              <Divider />

              <VStack gap={3}>
                <TabList value={detailTab} onChange={setDetailTab} role="tablist" hasDivider>
                  <Tab value="events" label="执行记录" panelId="run-events-panel" />
                  <Tab value="issues" label="异常与等待" panelId="run-issues-panel" />
                  <Tab value="meta" label="任务信息" panelId="run-meta-panel" />
                </TabList>

                {detailTab === "events" ? (
                  <VStack gap={3} id="run-events-panel" role="tabpanel" aria-label="执行记录">
                    <HStack justify="between" align="center" gap={2} wrap="wrap">
                      <Selector
                        label="来源筛选"
                        isLabelHidden
                        value={eventSource}
                        onChange={(value) => { setEventSource(value); setEventCursor(null); setEventTrail([]); }}
                        options={[
                          { value: "all", label: "全部来源" },
                          { value: "x", label: "X" },
                          { value: "google_news", label: "Google News" },
                          { value: "gdelt", label: "GDELT" },
                          { value: "run", label: "仅任务事件" },
                        ]}
                      />
                      <HStack gap={2}>
                        <Button label="较新" variant="secondary" size="sm" isDisabled={eventTrail.length === 0} onClick={() => { const trail = [...eventTrail]; setEventCursor(trail.pop() ?? null); setEventTrail(trail); }} />
                        <Button label="更早" variant="secondary" size="sm" isDisabled={!eventPage?.nextBefore} onClick={() => { setEventTrail([...eventTrail, eventCursor]); setEventCursor(eventPage!.nextBefore); }} />
                        {eventCursor !== null ? <Button label="最新" variant="ghost" size="sm" onClick={() => { setEventCursor(null); setEventTrail([]); }} /> : null}
                      </HStack>
                    </HStack>
                    {eventPage === null ? (
                      <Text type="body" color="secondary">加载中…</Text>
                    ) : eventPage.events.length === 0 ? (
                      <Text type="body" color="secondary">暂无执行记录</Text>
                    ) : (
                      <Table
                        density="compact"
                        idKey="id"
                        data={eventPage.events}
                        columns={[
                          { width: pixel(96), key: "created_at", header: "时间", renderCell: (row) => clock(row.created_at) },
                          { width: pixel(110), key: "source", header: "来源", renderCell: (row) => SOURCE[row.source ?? ""] ?? "任务" },
                          { width: pixel(116), key: "type", header: "步骤", renderCell: (row) => EVENTS[row.type] ?? row.type },
                          { width: proportional(2, { minWidth: 160 }), key: "terms", header: "查询", renderCell: (row) => row.details.terms?.join(" / ") || "—" },
                          { width: proportional(3, { minWidth: 240 }), key: "result", header: "结果", renderCell: eventSummary },
                        ]}
                      />
                    )}
                  </VStack>
                ) : null}

                {detailTab === "issues" ? (
                  <VStack gap={3} id="run-issues-panel" role="tabpanel" aria-label="异常与等待">
                    {detail.stallReason ? <Banner status="warning" title="任务超时" description={detail.stallReason} /> : null}
                    {run.email_error ? <Banner status="error" title="邮件发送失败" description={run.email_error} /> : null}
                    <Table
                      density="compact"
                      idKey="id"
                      data={batches.filter((batch) => batch.error || batch.activity.stuckReason || batch.waitReason || batch.diagnostic)}
                      columns={[
                        { width: pixel(120), key: "source", header: "来源", renderCell: (row) => SOURCE[row.source] ?? row.source },
                        { width: proportional(3, { minWidth: 260 }), key: "diagnostic", header: "诊断", renderCell: (row) => row.diagnostic || row.error || row.activity.stuckReason || row.waitReason || "—" },
                        { width: pixel(172), key: "last", header: "最近活动", renderCell: (row) => activityTime(row.activity.lastActivityAt) },
                      ]}
                    />
                    {rateSummaryRows.length > 0 ? (
                      <VStack gap={2}>
                        <Heading level={3}>限流与上游错误统计</Heading>
                        <Table
                          density="compact"
                          idKey="id"
                          data={rateSummaryRows}
                          columns={[
                            { width: pixel(130), key: "source", header: "来源" },
                            { width: pixel(110), key: "status", header: "状态码" },
                            { width: pixel(100), key: "count", header: "触发次数" },
                            { width: proportional(1, { minWidth: 140 }), key: "delay", header: "累计退避等待" },
                          ]}
                        />
                      </VStack>
                    ) : null}
                    {detail.issues.length > 0 ? (
                      <VStack gap={2}>
                        <Heading level={3}>AI 处理失败明细</Heading>
                        <Table
                          density="compact"
                          idKey="id"
                          data={detail.issues}
                          columns={[
                            { width: pixel(110), key: "source", header: "来源", renderCell: (row) => SOURCE[row.source] ?? row.source },
                            { width: proportional(1, { minWidth: 140 }), key: "matched_target", header: "目标" },
                            { width: proportional(2, { minWidth: 180 }), key: "translation_error", header: "翻译", renderCell: (row) => row.translation_error || "—" },
                            { width: proportional(2, { minWidth: 180 }), key: "relevance_error", header: "评分", renderCell: (row) => row.relevance_error || "—" },
                          ]}
                        />
                      </VStack>
                    ) : null}
                  </VStack>
                ) : null}

                {detailTab === "meta" ? (
                  <VStack gap={3} id="run-meta-panel" role="tabpanel" aria-label="任务信息">
                    <Table
                      density="compact"
                      idKey="key"
                      data={[
                        { key: "任务 ID", value: run.id },
                        { key: "触发", value: run.trigger === "manual" ? "手动" : "定时" },
                        { key: "范围", value: scopeLabel(run) },
                        { key: "开始时间", value: activityTime(run.started_at) },
                        { key: "采集窗口", value: `${time(run.window_start)} — ${time(run.window_end)}` },
                        { key: "采集结束", value: activityTime(run.collection_ended_at) },
                        { key: "采集用时", value: run.collection_duration_sec != null ? formatDurationSec(run.collection_duration_sec) : "—" },
                        { key: "任务结束", value: activityTime(run.finished_at) },
                        { key: "总跨度（含收尾/重发）", value: durationBetween(run.started_at, run.finished_at) },
                        { key: "邮件状态", value: `${EMAIL[run.email_status ?? ""] ?? "尚未发送"}${run.email_failed_count > 0 ? `（历史失败 ${run.email_failed_count} 次）` : ""}` },
                        { key: "数据漏斗（返回 / 命中 / 入库 / 可投递）", value: `${run.progress.received.toLocaleString()} / ${run.progress.fetched.toLocaleString()} / ${(detail.records.stored ?? 0).toLocaleString()} / ${(detail.records.deliverable ?? 0).toLocaleString()}` },
                        { key: "去重 / 过滤", value: `${run.progress.deduped.toLocaleString()} / ${run.progress.filtered.toLocaleString()}` },
                        { key: "说明", value: run.notes || "—" },
                      ]}
                      columns={[
                        { width: pixel(220), key: "key", header: "项目" },
                        { width: proportional(3, { minWidth: 240 }), key: "value", header: "值" },
                      ]}
                    />
                    <Table
                      density="compact"
                      idKey="id"
                      data={batches}
                      columns={[
                        { width: pixel(120), key: "source", header: "来源", renderCell: (row) => SOURCE[row.source] ?? row.source },
                        { width: proportional(2, { minWidth: 180 }), key: "query", header: "最近目标", renderCell: (row) => [row.query?.countryName, row.query?.targetName].filter(Boolean).join(" / ") || "—" },
                        { width: proportional(3, { minWidth: 240 }), key: "terms", header: "检索条件", renderCell: (row) => row.query?.query || row.query?.terms?.join(" / ") || "—" },
                        { width: pixel(172), key: "last", header: "最近活动", renderCell: (row) => activityTime(row.activity.lastActivityAt) },
                      ]}
                    />
                  </VStack>
                ) : null}
              </VStack>
            </VStack>
          )}
        </>
      )}

      <Dialog isOpen={environmentOpen} purpose="info" onOpenChange={setEnvironmentOpen} width="90%">
        <VStack gap={4}>
          <DialogHeader title="运行环境" onOpenChange={setEnvironmentOpen} />
          {overview ? (
            <>
              <Text type="body">{overview.nextRun ? `下次运行 ${time(overview.nextRun)} · ${zone}` : `暂无已启用的定时任务 · ${zone}`}</Text>
              <Table
                density="compact"
                idKey="label"
                data={Object.values(overview.sources)}
                columns={[
                  { width: proportional(1), key: "label", header: "来源" },
                  { width: proportional(1), key: "enabled", header: "启用", renderCell: (row) => row.enabled ? "是" : "否" },
                  { width: proportional(1), key: "configured", header: "配置", renderCell: (row) => row.configured ? "就绪" : "缺少密钥" },
                  { width: proportional(2), key: "lastError", header: "错误", renderCell: (row) => row.lastError || "—" },
                ]}
              />
              <Table
                density="compact"
                idKey="id"
                data={overview.countries}
                columns={[
                  { width: proportional(1), key: "name", header: "分组" },
                  { width: proportional(1), key: "today", header: "今日" },
                  { width: proportional(1), key: "yesterday", header: "昨日" },
                  { width: proportional(1), key: "total", header: "累计" },
                ]}
              />
            </>
          ) : null}
        </VStack>
      </Dialog>

      <Dialog isOpen={resendId !== null} purpose="form" onOpenChange={(open) => { if (!open && !actionBusy) setResendId(null); }}>
        <VStack gap={3}>
          <DialogHeader title="补发这次日报？" onOpenChange={(open) => { if (!open && !actionBusy) setResendId(null); }} />
          <Text type="body">按这次任务已经收集到的内容，发给当前配置了邮件的收件人。已经成功发出的不会再发。</Text>
          {actionError ? <Banner status="error" title="补发失败" description={actionError} /> : null}
          <HStack gap={2}>
            <Button label="确认补发" variant="primary" isDisabled={actionBusy} onClick={() => { void action("resend", resendId!); }} />
            <Button label="取消" variant="secondary" isDisabled={actionBusy} onClick={() => setResendId(null)} />
          </HStack>
        </VStack>
      </Dialog>

      <Dialog isOpen={cancelId !== null} purpose="form" onOpenChange={(open) => { if (!open && !actionBusy) setCancelId(null); }}>
        <VStack gap={3}>
          <DialogHeader title="取消任务？" onOpenChange={(open) => { if (!open && !actionBusy) setCancelId(null); }} />
          <Text type="body">已入库的数据会保留。</Text>
          {actionError ? <Banner status="error" title="取消失败" description={actionError} /> : null}
          <HStack gap={2}>
            <Button label="确认取消" variant="destructive" isDisabled={actionBusy} onClick={() => { void action("cancel", cancelId!); }} />
            <Button label="继续执行" variant="secondary" isDisabled={actionBusy} onClick={() => setCancelId(null)} />
          </HStack>
        </VStack>
      </Dialog>
    </VStack>
  );
}
