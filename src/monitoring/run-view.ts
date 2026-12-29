import { STALE_ENQUEUE_MS, FINALIZING_GRACE_MS } from "../pipeline/lease";

export function parseObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

export interface BatchActivityInput {
  status: string;
  phase?: string | null;
  error?: string | null;
  enqueued_at?: string | null;
  lease_expires_at?: string | null;
  next_wake_at?: string | null;
  last_activity_at?: string | null;
  created_at: string;
}

const PHASE_LABELS: Record<string, string> = {
  starting: "准备查询", fetching: "查询上游接口", parsing: "读取响应并校验命中",
  processing: "处理翻译、评分和入库", pacing: "等待请求间隔或限流重试", retrying: "等待错误重试", waiting: "等待续跑",
};

export function batchActivity(batch: BatchActivityInput, runStatus: string, now = new Date()) {
  let label = batch.status;
  let stuckReason: string | null = null;
  const timestamp = (value?: string | null) => value ? Date.parse(value) : NaN;
  if (batch.status === "done") label = "已完成";
  else if (batch.status === "failed") label = "执行失败";
  else if (batch.status === "cancelled") label = "已取消";
  else if (["completed", "incomplete", "cancelled", "finalizing"].includes(runStatus)) {
    label = runStatus === "finalizing" ? "等待任务收尾" : "任务已结束";
  } else if (batch.status === "queued") {
    if (timestamp(batch.next_wake_at) > now.getTime()) label = "按计划等待续跑";
    else if (!batch.enqueued_at || batch.enqueued_at.startsWith("claim:")) label = "等待入队";
    else label = batch.phase === "retrying" ? "等待错误重试" : "已入队，等待执行";
    const reference = batch.enqueued_at?.startsWith("claim:") ? batch.created_at : batch.enqueued_at ?? batch.created_at;
    if (timestamp(batch.next_wake_at) <= now.getTime() || !batch.next_wake_at) {
      if (now.getTime() - Math.max(timestamp(reference), timestamp(batch.next_wake_at) || 0) > STALE_ENQUEUE_MS) {
        stuckReason = batch.next_wake_at ? "续跑时间已过，队列长时间没有执行；本地重启可能丢失了队列消息" : "等待入队或执行超过 15 分钟，队列消息可能未送达";
      }
    }
  } else if (batch.status === "running") {
    label = PHASE_LABELS[batch.phase ?? ""] ?? "采集中";
    if (!batch.lease_expires_at || timestamp(batch.lease_expires_at) <= now.getTime()) {
      stuckReason = "执行租约已过期，可能被中断或开发服务已重启";
    }
  }
  return { label, stuckReason, lastActivityAt: batch.last_activity_at ?? null };
}

export function runStallReason(run: { status: string; started_at: string; deadline_at: string; finalize_enqueued_at?: string | null }, now = new Date()): string | null {
  if (run.status === "finalizing" && now.getTime() - Math.min(Date.parse(run.deadline_at), run.finalize_enqueued_at ? Date.parse(run.finalize_enqueued_at) : Infinity) > FINALIZING_GRACE_MS) {
    return "收尾仍未结束；定时维护会检查并关闭超时任务";
  }
  if (["running", "partial"].includes(run.status) && Date.parse(run.deadline_at) <= now.getTime()) {
    return "已到保险检查时间。采集仍在进行时不会中断；只有长时间没有进展，或到了下一次定时运行，才会收尾";
  }
  return null;
}

export interface ResumeSummary {
  step: number | null;
  parkedCount: number;
  pendingItems: number;
}

export interface RateLimitBucket {
  status: number;
  count: number;
  delaySec: number;
}

const SOURCE_SHORT: Record<string, string> = {
  x: "X",
  google_news: "Google News",
  gdelt: "GDELT",
};

export function parseResumeSummary(raw: unknown): ResumeSummary {
  const parsed = parseObject(raw);
  if (!parsed) return { step: null, parkedCount: 0, pendingItems: 0 };
  const step = typeof parsed.step === "number" && Number.isInteger(parsed.step) && parsed.step >= 0 ? parsed.step : null;
  const parkedSteps = Array.isArray(parsed.parkedSteps)
    ? [...new Set(parsed.parkedSteps.filter((item): item is number => typeof item === "number" && Number.isInteger(item) && item >= 0))]
    : [];
  const pendingX = parsed.pendingX && typeof parsed.pendingX === "object"
    ? (parsed.pendingX as { records?: unknown }).records
    : null;
  const pendingPage = parsed.pendingPage && typeof parsed.pendingPage === "object"
    ? (parsed.pendingPage as { records?: unknown }).records
    : null;
  const pendingItems = (Array.isArray(pendingX) ? pendingX.length : 0)
    + (Array.isArray(pendingPage) ? pendingPage.length : 0);
  return { step, parkedCount: parkedSteps.length, pendingItems };
}

export function effectiveBatchQueriesDone(batch: {
  status: string;
  queries_done?: number | null;
  queries_total?: number | null;
  resume_json?: string | null;
}): number {
  const total = Math.max(0, Number(batch.queries_total ?? 0));
  const rawDone = Math.max(0, Number(batch.queries_done ?? 0));
  if (total === 0) return rawDone;
  if (batch.status === "done") return total;
  const summary = parseResumeSummary(batch.resume_json);
  let effective = rawDone;
  if (summary.parkedCount > 0) {
    effective = Math.max(0, Math.min(total - 1, Math.max(rawDone, summary.step ?? 0) - summary.parkedCount));
  } else if (effective >= total) {
    // Batch is not done yet (e.g. last parked step popped or pendingPage/pendingX still draining)
    effective = Math.max(0, total - 1);
  }
  return Math.min(effective, total);
}

export function batchDurationSeconds(
  batch: { created_at: string; finished_at?: string | null },
  now = new Date(),
): number | null {
  const startMs = Date.parse(batch.created_at);
  const endMs = batch.finished_at ? Date.parse(batch.finished_at) : now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

export function runCollectionTiming(
  run: { started_at: string; finished_at?: string | null; status: string },
  batches: Array<{ status: string; created_at: string; finished_at?: string | null }>,
  now = new Date(),
): { collectionEndedAt: string | null; collectionDurationSec: number | null } {
  const startMs = Date.parse(run.started_at);
  if (!Number.isFinite(startMs)) return { collectionEndedAt: null, collectionDurationSec: null };
  const isActiveRun = ["running", "partial", "finalizing"].includes(run.status);
  const hasOpenBatch = batches.some((item) => item.status === "queued" || item.status === "running");
  if (isActiveRun && hasOpenBatch) {
    return {
      collectionEndedAt: null,
      collectionDurationSec: Math.max(0, Math.floor((now.getTime() - startMs) / 1000)),
    };
  }
  let maxEndMs = -Infinity;
  for (const item of batches) {
    if (!item.finished_at) continue;
    const ms = Date.parse(item.finished_at);
    if (Number.isFinite(ms) && ms > maxEndMs) maxEndMs = ms;
  }
  if (Number.isFinite(maxEndMs)) {
    return {
      collectionEndedAt: new Date(maxEndMs).toISOString(),
      collectionDurationSec: Math.max(0, Math.floor((maxEndMs - startMs) / 1000)),
    };
  }
  if (run.finished_at) {
    const endMs = Date.parse(run.finished_at);
    if (Number.isFinite(endMs)) {
      return {
        collectionEndedAt: run.finished_at,
        collectionDurationSec: Math.max(0, Math.floor((endMs - startMs) / 1000)),
      };
    }
  }
  return {
    collectionEndedAt: null,
    collectionDurationSec: Math.max(0, Math.floor((now.getTime() - startMs) / 1000)),
  };
}

function compactText(text: string | null | undefined, maxLen = 64): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function firstQueryTerm(query: Record<string, unknown> | null): string {
  if (!query) return "";
  if (Array.isArray(query.terms)) {
    const first = query.terms.find((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (first) return compactText(first, 28);
  }
  return "";
}

export function buildBatchDiagnostic(input: {
  status: string;
  error?: string | null;
  lastRetryError?: string | null;
  waitReason?: string | null;
  stuckReason?: string | null;
  deferCount?: number | null;
  checkpoint: ResumeSummary;
  query: Record<string, unknown> | null;
}): string | null {
  const parts: string[] = [];
  if (input.status === "failed") {
    const base = compactText(input.error, 80) || "执行失败";
    if (base.includes("超过重试次数") && input.lastRetryError) {
      parts.push(`${base}（${compactText(input.lastRetryError, 60)}）`);
    } else {
      parts.push(base);
    }
  } else if (input.status === "cancelled") {
    parts.push(compactText(input.error, 80) || "已取消");
  } else if (input.stuckReason) {
    parts.push(compactText(input.stuckReason, 80));
  } else if (input.status !== "done" && input.waitReason) {
    parts.push(compactText(input.waitReason, 60));
  }

  if (input.status !== "done") {
    const step = input.checkpoint.step ?? (typeof input.query?.step === "number" ? input.query.step : null);
    const term = firstQueryTerm(input.query);
    if (step !== null && term) parts.push(`step ${step} "${term}"`);
    else if (step !== null) parts.push(`step ${step}`);
    else if (term) parts.push(`"${term}"`);
    if (input.checkpoint.parkedCount > 0) parts.push(`搁置 ${input.checkpoint.parkedCount} 条`);
    if (input.checkpoint.pendingItems > 0) parts.push(`页内待续 ${input.checkpoint.pendingItems} 条`);
    const alreadyMentionsDefer = parts[0]?.includes("等待过久") || (input.deferCount ? parts[0]?.includes(`${input.deferCount} 次`) : false);
    if ((input.deferCount ?? 0) >= 20 && !alreadyMentionsDefer) parts.push(`延后 ${input.deferCount} 次`);
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}

function shortBatchIssue(batch: {
  source: string;
  status: string;
  error?: string | null;
  lastRetryError?: string | null;
  stuckReason?: string | null;
}): string | null {
  const name = SOURCE_SHORT[batch.source] ?? batch.source;
  if (batch.status === "failed") {
    const detail = batch.error?.includes("超过重试次数") && batch.lastRetryError
      ? compactText(batch.lastRetryError, 36)
      : compactText(batch.error, 36);
    return detail ? `${name} 失败(${detail})` : `${name} 失败`;
  }
  if (batch.stuckReason) {
    const reason = batch.stuckReason.includes("租约已过期")
      ? "租约过期"
      : batch.stuckReason.includes("续跑时间已过")
        ? "续跑超时"
        : "无进展";
    return `${name} ${reason}`;
  }
  if (batch.status === "cancelled") {
    const detail = compactText(batch.error, 28);
    return detail ? `${name} 取消(${detail})` : `${name} 已取消`;
  }
  return null;
}

export function buildRunIssueSummary(input: {
  emailStatus?: string | null;
  emailError?: string | null;
  emailFailedCount?: number;
  translationFailed?: number;
  relevanceFailed?: number;
  batches: Array<{
    source: string;
    status: string;
    error?: string | null;
    lastRetryError?: string | null;
    stuckReason?: string | null;
  }>;
}): string | null {
  const items: string[] = [];
  for (const batch of input.batches) {
    const issue = shortBatchIssue(batch);
    if (issue) items.push(issue);
  }
  if (input.emailStatus === "failed") {
    const countSuffix = (input.emailFailedCount ?? 0) > 1 ? ` ×${input.emailFailedCount}` : "";
    const detail = compactText(input.emailError, 44);
    items.push(detail ? `邮件失败(${detail}${countSuffix})` : `邮件失败${countSuffix}`);
  }
  const aiFailed = (input.translationFailed ?? 0) + (input.relevanceFailed ?? 0);
  if (aiFailed > 0) items.push(`AI 异常 ${aiFailed}`);
  return items.length > 0 ? items.join("；") : null;
}
