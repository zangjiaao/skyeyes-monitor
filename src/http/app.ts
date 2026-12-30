import {
  batchActivity,
  batchDurationSeconds,
  buildBatchDiagnostic,
  buildRunIssueSummary,
  effectiveBatchQueriesDone,
  parseObject,
  parseResumeSummary,
  runCollectionTiming,
  runStallReason,
  type RateLimitBucket,
} from "../monitoring/run-view";
import { Hono } from "hono";
import { assertAllowedEmail, authenticate } from "../auth/access";
import { EDITABLE_SETTINGS, SETTING_DEFAULTS, loadSettings, saveSettings, validateSettingsPatch } from "../config/settings";
import { probeTranslationFallbackModel } from "../translate";
import { authorBlockKey, DELIVERABLE_SQL } from "../domain/gate";
import { closedWindow, utcOffsetLabel } from "../domain/time";
import { assertTermList, flagEnabled, joinTerms, parseMatchMode, splitLines, termsFromUnknown, uniqueTerms } from "../domain/terms";
import { TARGET_KINDS, type MatchMode, type TargetKind } from "../domain/types";
import {
  buildTargetExportCsv,
  buildTargetExportXlsx,
  buildTargetTemplateCsv,
  buildTargetTemplateXlsx,
  previewCsv,
  previewXlsx,
  type ExistingTarget,
  type ImportPreviewRow,
} from "../import/table";
import { parseDeliveryMode, type DeliveryMode } from "../email/delivery";
import { sendTestEmail } from "../email/send-test";
import { isRunId, runWindowFilename, runWindowObjectKey } from "../export/run-file";
import { storeExcel } from "../pipeline/run";
import { hideRecords, hideRecordsMatching, parseDeleteIds } from "../records/delete";
import { pruneExpiredData } from "../records/retention";
import { RECORD_LIST_SELECT, buildRecordListQuery, recordListInputFromBody } from "../records/list";
import { rescoreRecords } from "../records/rescore";
import { retranslateRecords } from "../records/retranslate";
import { interpretStoredRecords } from "../records/interpret";
import { enqueueErrorMessage } from "../pipeline/queue-batch";
import { ActiveRunError, RunScopeError, parseRunCountryIds, cancelRun, requeueStuckBatches, resendRunDigest } from "../pipeline/run";
import { insertJob, loadScheduleOverview, parseJobBody, parseJobPatch, presentJob, startCollectJob, updateJob, type CollectJobRow } from "../jobs/collect";
import { startManualRun } from "../schedule";

const EXCEL_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type AppVars = { email: string };

function jsonError(error: unknown, status: 400 | 403 | 404 | 500 = 400): Response {
  const message = error instanceof Error ? error.message : "请求失败";
  return Response.json({ error: message }, { status });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const payload = await request.json();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("请求体必须是 JSON 对象");
  }
  return payload as Record<string, unknown>;
}

function descriptionText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (text.length > 800) throw new Error("背景说明不能超过 800 字");
  return text;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}不能为空`);
  return value.trim();
}

function recipientIdList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error("收件人无效");
  }
  return [...new Set(value.map((item) => item.trim()))];
}

async function replaceCountryRecipients(db: D1Database, countryId: string, recipientIds: string[]): Promise<void> {
  if (recipientIds.length > 0) {
    const marks = recipientIds.map(() => "?").join(", ");
    const found = await db.prepare(`SELECT id FROM recipients WHERE id IN (${marks})`).bind(...recipientIds).all<{ id: string }>();
    if (found.results.length !== recipientIds.length) throw new Error("收件人不存在");
  }
  await db.batch([
    db.prepare("DELETE FROM country_recipients WHERE country_id = ?").bind(countryId),
    ...recipientIds.map((recipientId) => db.prepare(
      "INSERT INTO country_recipients (country_id, recipient_id) VALUES (?, ?)",
    ).bind(countryId, recipientId)),
  ]);
}

interface StoredTargetRow {
  id: string;
  country_id: string;
  country_code: string;
  kind: string;
  name: string;
  query: string;
  terms: string;
  exclude_terms: string;
  description: string | null;
  enabled: number;
  case_sensitive: number;
  match_mode?: MatchMode;
}

interface IndexedTarget extends ExistingTarget {
  countryId: string;
}

function sameTerms(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function targetNameKey(target: { countryCode: string; kind: string; name: string }): string {
  return `${target.countryCode}\0${target.kind}\0${target.name}`;
}

async function loadExistingTargets(db: D1Database, countryId?: string): Promise<IndexedTarget[]> {
  const sql = `SELECT t.id, t.country_id, c.code AS country_code, t.kind, t.name, t.query, t.terms,
                      t.exclude_terms, t.description, t.enabled, t.case_sensitive, t.match_mode
               FROM targets t
               JOIN countries c ON c.id = t.country_id
               ${countryId ? "WHERE t.country_id = ?" : ""}
               ORDER BY c.code, t.kind, t.name`;
  const statement = countryId ? db.prepare(sql).bind(countryId) : db.prepare(sql);
  const rows = await statement.all<StoredTargetRow>();
  return rows.results.map((row) => {
    const terms = splitLines(row.terms);
    return {
      id: row.id,
      countryId: row.country_id,
      countryCode: row.country_code,
      kind: row.kind,
      name: row.name,
      terms: terms.length > 0 ? terms : splitLines(row.query),
      excludeTerms: splitLines(row.exclude_terms),
      description: row.description ?? "",
      enabled: row.enabled === 1,
      caseSensitive: row.case_sensitive === 1,
      matchMode: row.match_mode ?? "phrase",
    };
  });
}

async function applyTargetImport(
  db: D1Database,
  rows: ImportPreviewRow[],
  countryIdByCode: Map<string, string>,
  existing: IndexedTarget[],
): Promise<{ created: number; updated: number; unchanged: number }> {
  const byId = new Map(existing.map((target) => [target.id, {
    ...target,
    terms: [...target.terms],
    excludeTerms: [...target.excludeTerms],
  }]));
  const byName = new Map<string, IndexedTarget>();
  for (const target of byId.values()) {
    const key = targetNameKey(target);
    if (!byName.has(key)) byName.set(key, target);
  }
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const now = new Date().toISOString();
  for (const row of rows) {
    const countryId = countryIdByCode.get(row.countryCode);
    if (!countryId) throw new Error(`未知分组代码 ${row.countryCode}，请先创建分组`);
    if (row.id) {
      const current = byId.get(row.id);
      if (!current) throw new Error("未知目标 ID");
      const same = current.countryId === countryId
        && current.countryCode === row.countryCode
        && current.kind === row.kind
        && current.name === row.name
        && sameTerms(current.terms, row.terms)
        && sameTerms(current.excludeTerms, row.excludeTerms)
        && current.description === row.description
        && current.enabled === row.enabled
        && current.caseSensitive === row.caseSensitive
        && (current.matchMode ?? "phrase") === (row.matchMode ?? current.matchMode ?? "phrase");
      if (same) {
        unchanged += 1;
        continue;
      }
      await db.prepare(
        `UPDATE targets
         SET country_id = ?, kind = ?, name = ?, query = ?, terms = ?, exclude_terms = ?,
             case_sensitive = ?, enabled = ?, description = ?, match_mode = ?
         WHERE id = ?`,
      ).bind(
        countryId,
        row.kind,
        row.name,
        row.terms[0],
        joinTerms(row.terms),
        joinTerms(row.excludeTerms),
        row.caseSensitive ? 1 : 0,
        row.enabled ? 1 : 0,
        row.description,
        row.matchMode ?? current.matchMode ?? "phrase",
        row.id,
      ).run();
      const oldKey = targetNameKey(current);
      if (byName.get(oldKey)?.id === current.id) byName.delete(oldKey);
      current.countryId = countryId;
      current.countryCode = row.countryCode;
      current.kind = row.kind;
      current.name = row.name;
      current.terms = [...row.terms];
      current.excludeTerms = [...row.excludeTerms];
      current.description = row.description;
      current.enabled = row.enabled;
      current.caseSensitive = row.caseSensitive;
      current.matchMode = row.matchMode ?? current.matchMode ?? "phrase";
      byName.set(targetNameKey(current), current);
      updated += 1;
      continue;
    }
    const key = targetNameKey(row);
    const current = byName.get(key);
    if (!current) {
      const id = crypto.randomUUID();
      await db.prepare(
        `INSERT INTO targets (
          id, country_id, kind, name, query, terms, exclude_terms, case_sensitive, description, enabled, created_at, match_mode
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        countryId,
        row.kind,
        row.name,
        row.terms[0],
        joinTerms(row.terms),
        joinTerms(row.excludeTerms),
        row.caseSensitive ? 1 : 0,
        row.description,
        row.enabled ? 1 : 0,
        now,
        row.matchMode ?? "phrase",
      ).run();
      const createdTarget: IndexedTarget = {
        id,
        countryId,
        countryCode: row.countryCode,
        kind: row.kind,
        name: row.name,
        terms: [...row.terms],
        excludeTerms: [...row.excludeTerms],
        description: row.description,
        enabled: row.enabled,
        caseSensitive: row.caseSensitive,
        matchMode: row.matchMode ?? "phrase",
      };
      byId.set(id, createdTarget);
      byName.set(key, createdTarget);
      created += 1;
      continue;
    }
    const terms = uniqueTerms([...current.terms, ...row.terms]);
    const excludeTerms = uniqueTerms([...current.excludeTerms, ...row.excludeTerms]);
    const caseSensitive = current.caseSensitive || row.caseSensitive;
    const description = row.description || current.description;
    const enabled = row.enabled;
    const matchMode = row.matchMode ?? current.matchMode ?? "phrase";
    const changed = !sameTerms(terms, current.terms)
      || !sameTerms(excludeTerms, current.excludeTerms)
      || caseSensitive !== current.caseSensitive
      || description !== current.description
      || enabled !== current.enabled
      || matchMode !== (current.matchMode ?? "phrase");
    if (!changed) {
      unchanged += 1;
      continue;
    }
    await db.prepare(
      `UPDATE targets
       SET query = ?, terms = ?, exclude_terms = ?, case_sensitive = ?, enabled = ?, description = ?, match_mode = ?
       WHERE id = ?`,
    ).bind(
      terms[0],
      joinTerms(terms),
      joinTerms(excludeTerms),
      caseSensitive ? 1 : 0,
      enabled ? 1 : 0,
      description,
      matchMode,
      current.id,
    ).run();
    current.terms = terms;
    current.excludeTerms = excludeTerms;
    current.caseSensitive = caseSensitive;
    current.description = description;
    current.enabled = enabled;
    current.matchMode = matchMode;
    updated += 1;
  }
  return { created, updated, unchanged };
}

async function loadRateLimit(db: D1Database, now: Date, options: { xQps: number; gdeltMinIntervalSec: number }) {
  const empty = {
    xQps: options.xQps,
    gdeltMinIntervalSec: options.gdeltMinIntervalSec,
    hits24h: 0,
    hits7d: 0,
    gdeltHits24h: 0,
    gdeltHits7d: 0,
    lastHitAt: null as string | null,
    lastRetryAfterSeconds: null as number | null,
    recent: [] as Array<{
      id: string;
      source: string;
      status: number;
      retryAfterSeconds: number | null;
      delaySeconds: number;
      recordedAt: string;
    }>,
  };
  try {
    const since24 = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const since7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const [day, week, recent] = await Promise.all([
      db.prepare(
        "SELECT source, COUNT(*) AS n FROM rate_events WHERE recorded_at >= ? GROUP BY source",
      ).bind(since24).all<{ source: string; n: number }>(),
      db.prepare(
        "SELECT source, COUNT(*) AS n FROM rate_events WHERE recorded_at >= ? GROUP BY source",
      ).bind(since7).all<{ source: string; n: number }>(),
      db.prepare(
        `SELECT id, source, status, retry_after_seconds, delay_seconds, recorded_at
         FROM rate_events ORDER BY recorded_at DESC LIMIT 8`,
      ).all<{
        id: string;
        source: string;
        status: number;
        retry_after_seconds: number | null;
        delay_seconds: number;
        recorded_at: string;
      }>(),
    ]);
    const count = (rows: { source: string; n: number }[], source: string) => Number(rows.find((row) => row.source === source)?.n ?? 0);
    const lastX = recent.results.find((row) => row.source === "x");
    return {
      xQps: options.xQps,
      gdeltMinIntervalSec: options.gdeltMinIntervalSec,
      hits24h: count(day.results, "x"),
      hits7d: count(week.results, "x"),
      gdeltHits24h: count(day.results, "gdelt"),
      gdeltHits7d: count(week.results, "gdelt"),
      lastHitAt: lastX?.recorded_at ?? null,
      lastRetryAfterSeconds: lastX?.retry_after_seconds ?? null,
      recent: recent.results.map((row) => ({
        id: row.id,
        source: row.source,
        status: row.status,
        retryAfterSeconds: row.retry_after_seconds,
        delaySeconds: row.delay_seconds,
        recordedAt: row.recorded_at,
      })),
    };
  } catch {
    return empty;
  }
}

interface RunProgress {
  estimatedCredits: number;
  incompleteQueries: number;
  received: number;
  calls: number;
  queriesDone: number;
  queriesTotal: number;
  pending: number;
  enqueued: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
  fetched: number;
  deduped: number;
  filtered: number;
  added: number;
}

const EMPTY_PROGRESS: RunProgress = {
  estimatedCredits: 0, incompleteQueries: 0,
  received: 0, calls: 0, queriesDone: 0, queriesTotal: 0,
  pending: 0,
  enqueued: 0,
  running: 0,
  done: 0,
  failed: 0,
  cancelled: 0,
  fetched: 0,
  deduped: 0,
  filtered: 0,
  added: 0,
};

interface BatchSummaryRow {
  id: string;
  run_id: string;
  source: string;
  status: string;
  created_at: string;
  finished_at: string | null;
  enqueued_at: string | null;
  lease_expires_at: string | null;
  next_wake_at: string | null;
  last_activity_at: string | null;
  phase: string | null;
  error: string | null;
  defer_count: number | null;
  defer_wait_sec: number | null;
  queries_done: number | null;
  queries_total: number | null;
  resume_json: string | null;
  items_received: number | null;
  items_fetched: number | null;
  items_deduped: number | null;
  items_filtered: number | null;
  items_added: number | null;
  calls: number | null;
  estimated_credits: number | null;
  incomplete_queries: number | null;
}

async function latestRetryErrorsByBatch(db: D1Database, batchIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (batchIds.length === 0) return result;
  const marks = batchIds.map(() => "?").join(", ");
  const rows = await db.prepare(
    `SELECT batch_id, details_json FROM run_events
     WHERE batch_id IN (${marks}) AND type = 'batch retry'
     ORDER BY id DESC LIMIT 200`,
  ).bind(...batchIds).all<{ batch_id: string | null; details_json: string | null }>();
  for (const row of rows.results) {
    if (!row.batch_id || result.has(row.batch_id)) continue;
    const parsed = parseObject(row.details_json);
    const error = typeof parsed?.error === "string" ? parsed.error.trim() : "";
    if (error) result.set(row.batch_id, error);
  }
  return result;
}

async function attachRunProgress<T extends { id: string }>(db: D1Database, runs: T[]): Promise<Array<T & {
  scope: Record<string, unknown> | null;
  translation_failed: number;
  email_failed_count: number;
  collection_ended_at: string | null;
  collection_duration_sec: number | null;
  issue_summary: string | null;
  progress: RunProgress;
}>> {
  if (runs.length === 0) return [];
  const marks = runs.map(() => "?").join(", ");
  const runIds = runs.map((run) => run.id);
  const [batchRows, issueRows, emailFailRows] = await Promise.all([
    db.prepare(
      `SELECT id, run_id, source, status, created_at, finished_at, enqueued_at, lease_expires_at,
              next_wake_at, last_activity_at, phase, error, defer_count, defer_wait_sec,
              queries_done, queries_total, resume_json, items_received, items_fetched,
              items_deduped, items_filtered, items_added, calls, estimated_credits, incomplete_queries
       FROM batches WHERE run_id IN (${marks}) ORDER BY batch_index`,
    ).bind(...runIds).all<BatchSummaryRow>(),
    db.prepare(
      `SELECT run_id, COUNT(*) AS n FROM records WHERE run_id IN (${marks}) AND translation_status = 'translation_failed' GROUP BY run_id`,
    ).bind(...runIds).all<{ run_id: string; n: number }>(),
    db.prepare(
      `SELECT run_id, COUNT(*) AS n FROM email_log WHERE run_id IN (${marks}) AND kind = 'daily' AND status = 'failed' GROUP BY run_id`,
    ).bind(...runIds).all<{ run_id: string; n: number }>(),
  ]);
  const failedRetryBatchIds = batchRows.results
    .filter((item) => item.status === "failed" && item.error?.includes("超过重试次数"))
    .map((item) => item.id);
  const retryErrors = await latestRetryErrorsByBatch(db, failedRetryBatchIds);
  const translationFailures = new Map(issueRows.results.map((row) => [row.run_id, row.n]));
  const emailFailures = new Map(emailFailRows.results.map((row) => [row.run_id, row.n]));
  const batchesByRun = new Map<string, BatchSummaryRow[]>();
  for (const item of batchRows.results) {
    const list = batchesByRun.get(item.run_id) ?? [];
    list.push(item);
    batchesByRun.set(item.run_id, list);
  }
  const now = new Date();
  return runs.map((run) => {
    const raw = run as Record<string, unknown>;
    const runStatus = String(raw.status ?? "");
    const list = batchesByRun.get(run.id) ?? [];
    const progress: RunProgress = list.length === 0 ? { ...EMPTY_PROGRESS } : list.reduce<RunProgress>((acc, item) => {
      if (item.status === "queued" && item.enqueued_at == null) acc.pending += 1;
      else if (item.status === "queued") acc.enqueued += 1;
      else if (item.status === "running") acc.running += 1;
      else if (item.status === "done") acc.done += 1;
      else if (item.status === "failed") acc.failed += 1;
      else if (item.status === "cancelled") acc.cancelled += 1;
      acc.estimatedCredits += item.estimated_credits ?? 0;
      acc.incompleteQueries += item.incomplete_queries ?? 0;
      acc.received += item.items_received ?? 0;
      acc.calls += item.calls ?? 0;
      acc.queriesDone += effectiveBatchQueriesDone(item);
      acc.queriesTotal += item.queries_total ?? 0;
      acc.fetched += item.items_fetched ?? 0;
      acc.deduped += item.items_deduped ?? 0;
      acc.filtered += item.items_filtered ?? 0;
      acc.added += item.items_added ?? 0;
      return acc;
    }, { ...EMPTY_PROGRESS });
    const timing = runCollectionTiming({
      started_at: String(raw.started_at ?? ""),
      finished_at: typeof raw.finished_at === "string" ? raw.finished_at : null,
      status: runStatus,
    }, list, now);
    const translationFailed = translationFailures.get(run.id) ?? 0;
    const relevanceFailed = Number(raw.relevance_failed ?? 0);
    const emailFailedCount = emailFailures.get(run.id) ?? 0;
    const issueSummary = buildRunIssueSummary({
      emailStatus: typeof raw.email_status === "string" ? raw.email_status : null,
      emailError: typeof raw.email_error === "string" ? raw.email_error : null,
      emailFailedCount,
      translationFailed,
      relevanceFailed,
      batches: list.map((item) => ({
        source: item.source,
        status: item.status,
        error: item.error,
        lastRetryError: retryErrors.get(item.id) ?? null,
        stuckReason: batchActivity(item, runStatus, now).stuckReason,
      })),
    });
    return {
      ...run,
      scope: parseObject(raw.scope_json),
      translation_failed: translationFailed,
      email_failed_count: emailFailedCount,
      collection_ended_at: timing.collectionEndedAt,
      collection_duration_sec: timing.collectionDurationSec,
      issue_summary: issueSummary,
      progress,
    };
  });
}

async function refreshWorkbook(env: Env): Promise<{ excel: boolean; excelError: string | null }> {
  try {
    const settings = await loadSettings(env.DB);
    await storeExcel(env, settings);
    return { excel: true, excelError: null };
  } catch (error) {
    const excelError = error instanceof Error ? error.message : "Excel 生成失败";
    return { excel: false, excelError };
  }
}

export function createApp(): Hono<{ Bindings: Env; Variables: AppVars }> {
  const app = new Hono<{ Bindings: Env; Variables: AppVars }>();

  app.use("/api/*", async (c, next) => {
    try {
      const email = await authenticate(c.req.raw, c.env, c.executionCtx as ExecutionContext);
      await assertAllowedEmail(c.env, email);
      c.set("email", email);
    } catch (error) {
      return jsonError(error, 403);
    }
    await next();
  });

  app.get("/api/status", async (c) => {
    const settings = await loadSettings(c.env.DB);
    const now = new Date();
    const overview = await loadScheduleOverview(c.env.DB, settings, now);
    const schedule = {
      timeZone: settings.timeZone,
      scheduleHour: overview.scheduleHour,
      windowHours: overview.windowHours,
    };
    const today = closedWindow(now, schedule, 0);
    const yesterday = closedWindow(now, schedule, 1);
    const [countries, totals, todayCounts, yesterdayCounts, runs, failed, usage] = await Promise.all([
      c.env.DB.prepare("SELECT id, name, code, enabled FROM countries ORDER BY name").all(),
      c.env.DB.prepare(`SELECT country_id, COUNT(*) AS n FROM records WHERE ${DELIVERABLE_SQL} GROUP BY country_id`).all<{ country_id: string; n: number }>(),
      c.env.DB.prepare(`SELECT country_id, COUNT(*) AS n FROM records WHERE ${DELIVERABLE_SQL} AND published_at >= ? AND published_at < ? GROUP BY country_id`)
        .bind(today.start.toISOString(), today.end.toISOString()).all<{ country_id: string; n: number }>(),
      c.env.DB.prepare(`SELECT country_id, COUNT(*) AS n FROM records WHERE ${DELIVERABLE_SQL} AND published_at >= ? AND published_at < ? GROUP BY country_id`)
        .bind(yesterday.start.toISOString(), yesterday.end.toISOString()).all<{ country_id: string; n: number }>(),
      c.env.DB.prepare("SELECT * FROM runs ORDER BY CASE WHEN status IN ('running', 'partial', 'finalizing') THEN 0 ELSE 1 END, started_at DESC LIMIT 30").all(),
      c.env.DB.prepare(
        `SELECT b.id, b.run_id, b.source, b.error, b.finished_at,
                COALESCE(NULLIF(c.name, ''), '全部') AS country_name
         FROM batches b LEFT JOIN countries c ON c.id = b.country_id
         WHERE b.status = 'failed' ORDER BY b.finished_at DESC LIMIT 20`,
      ).all(),
      c.env.DB.prepare(
        `SELECT source, SUM(calls) AS calls, SUM(items) AS items
         FROM api_usage WHERE recorded_at >= ? GROUP BY source`,
      ).bind(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString()).all(),
    ]);
    const rateLimit = await loadRateLimit(c.env.DB, now, {
      xQps: settings.xQps,
      gdeltMinIntervalSec: settings.gdeltMinIntervalSec,
    });
    const stuck = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM batches b
       JOIN runs r ON r.id = b.run_id
       WHERE r.status IN ('running', 'partial', 'failed')
         AND (
           (b.status = 'queued' AND MAX(COALESCE(b.next_wake_at, ''), CASE WHEN b.enqueued_at LIKE 'claim:%' THEN b.created_at ELSE COALESCE(NULLIF(b.enqueued_at, ''), b.created_at) END) <= ?)
           OR (b.status = 'running' AND (b.lease_expires_at IS NULL OR b.lease_expires_at <= ?))
         )`,
    ).bind(new Date(now.getTime() - 15 * 60 * 1000).toISOString(), now.toISOString()).first<{ n: number }>();
    const countMap = (rows: { country_id: string; n: number }[]) => new Map(rows.map((row) => [row.country_id, row.n]));
    const totalMap = countMap(totals.results);
    const todayMap = countMap(todayCounts.results);
    const yesterdayMap = countMap(yesterdayCounts.results);
    const latestBatches = await c.env.DB.prepare(
      "SELECT source, status, error, created_at FROM batches ORDER BY created_at DESC LIMIT 30",
    ).all<{ source: string; status: string; error: string | null; created_at: string }>();
    const health = new Map<string, { status: string; error: string | null }>();
    for (const batch of latestBatches.results) {
      if (!health.has(batch.source)) health.set(batch.source, { status: batch.status, error: batch.error });
    }
    return c.json({
      now: now.toISOString(),
      email: c.get("email"),
      timezone: settings.timeZone,
      utcOffset: utcOffsetLabel(now, settings.timeZone),
      scheduleHour: overview.scheduleHour,
      windowHours: overview.windowHours,
      batchSize: settings.batchSize,
      nextRun: overview.nextRun ? overview.nextRun.toISOString() : null,
      lastSlot: overview.slotKey,
      countries: countries.results.map((country) => {
        const row = country as { id: string; name: string; code: string; enabled: number };
        return {
          ...row,
          enabled: row.enabled === 1,
          total: totalMap.get(row.id) ?? 0,
          today: todayMap.get(row.id) ?? 0,
          yesterday: yesterdayMap.get(row.id) ?? 0,
        };
      }),
      runs: await attachRunProgress(c.env.DB, runs.results as Array<Record<string, unknown> & { id: string }>),
      stuckBatches: stuck?.n ?? 0,
      failedBatches: failed.results,
      apiUsage: usage.results,
      rateLimit,
      sources: {
        x: {
          label: settings.xProvider === "apify" ? `X / Apify (${settings.apifyActor})` : "X / TwexAPI",
          enabled: settings.sources.x,
          configured: settings.xProvider === "apify" ? Boolean(c.env.APIFY_TOKEN) : Boolean(c.env.TWEXAPI_KEY),
          healthy: health.get("x")?.status !== "failed",
          lastError: health.get("x")?.error ?? null,
          lastStatus: health.get("x")?.status ?? null,
        },
        google_news: {
          label: "Google News RSS",
          enabled: settings.sources.google_news,
          configured: true,
          healthy: health.get("google_news")?.status !== "failed",
          lastError: health.get("google_news")?.error ?? null,
          lastStatus: health.get("google_news")?.status ?? null,
        },
        gdelt: {
          label: "GDELT",
          enabled: settings.sources.gdelt,
          configured: true,
          healthy: health.get("gdelt")?.status !== "failed",
          lastError: health.get("gdelt")?.error ?? null,
          lastStatus: health.get("gdelt")?.status ?? null,
        },
      },
      delivery: {
        emailEnabled: settings.emailEnabled,
        provider: settings.emailProvider,
        resendConfigured: Boolean(c.env.RESEND_API_KEY),
        cloudflareConfigured: true,
        fromConfigured: Boolean(settings.emailFrom),
        translationEnabled: settings.translationEnabled,
        accessConfigured: Boolean(c.env.TEAM_DOMAIN && c.env.POLICY_AUD),
        aiProvider: settings.aiProvider,
        aiEnabled: settings.aiEnabled,
        deepseekConfigured: Boolean(c.env.DEEPSEEK_API_KEY),
      },
    });
  });

  app.get("/api/countries", async (c) => {
    const rows = await c.env.DB.prepare(
      "SELECT id, name, code, enabled, created_at, delivery FROM countries ORDER BY name",
    ).all<{ id: string; name: string; code: string; enabled: number; created_at: string; delivery: DeliveryMode }>();
    const links = await c.env.DB.prepare(
      "SELECT country_id, recipient_id FROM country_recipients ORDER BY recipient_id",
    ).all<{ country_id: string; recipient_id: string }>();
    const recipients = new Map<string, string[]>();
    for (const link of links.results) {
      const list = recipients.get(link.country_id) ?? [];
      list.push(link.recipient_id);
      recipients.set(link.country_id, list);
    }
    return c.json({
      countries: rows.results.map((country) => ({
        ...country,
        recipient_ids: recipients.get(country.id) ?? [],
      })),
    });
  });

  app.post("/api/countries", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const name = requireString(body.name, "名称");
      const code = requireString(body.code, "代码").toLowerCase();
      if (!/^[a-z0-9-]{2,32}$/.test(code)) throw new Error("代码只能包含小写字母、数字和连字符");
      const delivery = body.delivery === undefined ? "email" : parseDeliveryMode(body.delivery);
      const requestedRecipients = recipientIdList(body.recipientIds);
      const enabledRecipients = requestedRecipients === undefined && delivery === "email"
        ? await c.env.DB.prepare("SELECT id FROM recipients WHERE enabled = 1 ORDER BY email").all<{ id: string }>()
        : null;
      const recipientIds = requestedRecipients
        ?? enabledRecipients?.results.map((row) => row.id)
        ?? [];
      if (recipientIds.length > 0) {
        const marks = recipientIds.map(() => "?").join(", ");
        const found = await c.env.DB.prepare(`SELECT id FROM recipients WHERE id IN (${marks})`).bind(...recipientIds).all<{ id: string }>();
        if (found.results.length !== recipientIds.length) throw new Error("收件人不存在");
      }
      const id = crypto.randomUUID();
      await c.env.DB.prepare(
        "INSERT INTO countries (id, name, code, enabled, delivery, created_at) VALUES (?, ?, ?, 1, ?, ?)",
      ).bind(id, name, code, delivery, new Date().toISOString()).run();
      await replaceCountryRecipients(c.env.DB, id, recipientIds);
      return c.json({ id }, 201);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.patch("/api/countries/:id", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const id = c.req.param("id");
      const current = await c.env.DB.prepare("SELECT id FROM countries WHERE id = ?").bind(id).first();
      if (!current) return c.json({ error: "分组不存在" }, 404);
      if (typeof body.name === "string" && body.name.trim()) {
        await c.env.DB.prepare("UPDATE countries SET name = ? WHERE id = ?").bind(body.name.trim(), id).run();
      }
      if (typeof body.enabled === "boolean") {
        await c.env.DB.prepare("UPDATE countries SET enabled = ? WHERE id = ?").bind(body.enabled ? 1 : 0, id).run();
      }
      if (body.delivery !== undefined) {
        await c.env.DB.prepare("UPDATE countries SET delivery = ? WHERE id = ?").bind(parseDeliveryMode(body.delivery), id).run();
      }
      const recipientIds = recipientIdList(body.recipientIds);
      if (recipientIds !== undefined) await replaceCountryRecipients(c.env.DB, id, recipientIds);
      return c.json({ ok: true });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.delete("/api/countries/:id", async (c) => {
    const id = c.req.param("id");
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM country_recipients WHERE country_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM targets WHERE country_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM countries WHERE id = ?").bind(id),
    ]);
    return c.json({ ok: true });
  });

  app.get("/api/targets", async (c) => {
    const countryId = c.req.query("countryId");
    const statement = countryId
      ? c.env.DB.prepare("SELECT * FROM targets WHERE country_id = ? ORDER BY name").bind(countryId)
      : c.env.DB.prepare("SELECT * FROM targets ORDER BY name");
    const rows = await statement.all();
    return c.json({ targets: rows.results });
  });

  app.post("/api/targets", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const countryId = requireString(body.countryId, "分组");
      const name = requireString(body.name, "名称");
      const kind = requireString(body.kind, "类型") as TargetKind;
      if (!TARGET_KINDS.includes(kind)) throw new Error("类型无效");
      const terms = assertTermList(termsFromUnknown(body.terms ?? body.query ?? body.name), "检索词");
      const excludeTerms = assertTermList(termsFromUnknown(body.excludeTerms ?? body.exclude_terms ?? ""), "排除词", true);
      const caseSensitive = flagEnabled(body.caseSensitive ?? body.case_sensitive) ? 1 : 0;
      const matchMode = parseMatchMode(body.matchMode !== undefined ? body.matchMode : body.match_mode);
      const country = await c.env.DB.prepare("SELECT id FROM countries WHERE id = ?").bind(countryId).first();
      if (!country) throw new Error("分组不存在");
      const id = crypto.randomUUID();
      await c.env.DB.prepare(
        `INSERT INTO targets (
          id, country_id, kind, name, query, terms, exclude_terms, case_sensitive, description, enabled, created_at, match_mode
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        countryId,
        kind,
        name,
        terms[0],
        joinTerms(terms),
        joinTerms(excludeTerms),
        caseSensitive,
        descriptionText(body.description),
        body.enabled === false ? 0 : 1,
        new Date().toISOString(),
        matchMode,
      ).run();
      return c.json({ id }, 201);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.patch("/api/targets/:id", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const id = c.req.param("id");
      const hasMatchMode = body.matchMode !== undefined || body.match_mode !== undefined;
      const matchMode = hasMatchMode ? parseMatchMode(body.matchMode !== undefined ? body.matchMode : body.match_mode) : undefined;
      const current = await c.env.DB.prepare("SELECT id FROM targets WHERE id = ?").bind(id).first();
      if (!current) return c.json({ error: "目标不存在" }, 404);
      if (matchMode !== undefined) {
        await c.env.DB.prepare("UPDATE targets SET match_mode = ? WHERE id = ?").bind(matchMode, id).run();
      }
      if (typeof body.name === "string") {
        await c.env.DB.prepare("UPDATE targets SET name = ? WHERE id = ?").bind(body.name.trim(), id).run();
      }
      if (body.terms !== undefined || typeof body.query === "string") {
        const terms = assertTermList(termsFromUnknown(body.terms ?? body.query), "检索词");
        await c.env.DB.prepare("UPDATE targets SET query = ?, terms = ? WHERE id = ?")
          .bind(terms[0], joinTerms(terms), id).run();
      }
      if (body.excludeTerms !== undefined || body.exclude_terms !== undefined) {
        const excludeTerms = assertTermList(termsFromUnknown(body.excludeTerms ?? body.exclude_terms), "排除词", true);
        await c.env.DB.prepare("UPDATE targets SET exclude_terms = ? WHERE id = ?")
          .bind(joinTerms(excludeTerms), id).run();
      }
      if (body.caseSensitive !== undefined || body.case_sensitive !== undefined) {
        const caseSensitive = flagEnabled(body.caseSensitive ?? body.case_sensitive) ? 1 : 0;
        await c.env.DB.prepare("UPDATE targets SET case_sensitive = ? WHERE id = ?")
          .bind(caseSensitive, id).run();
      }
      if (typeof body.kind === "string") {
        if (!TARGET_KINDS.includes(body.kind as TargetKind)) throw new Error("类型无效");
        await c.env.DB.prepare("UPDATE targets SET kind = ? WHERE id = ?").bind(body.kind, id).run();
      }
      if (typeof body.enabled === "boolean") {
        await c.env.DB.prepare("UPDATE targets SET enabled = ? WHERE id = ?").bind(body.enabled ? 1 : 0, id).run();
      }
      if (typeof body.description === "string") {
        await c.env.DB.prepare("UPDATE targets SET description = ? WHERE id = ?")
          .bind(descriptionText(body.description), id).run();
      }
      return c.json({ ok: true });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.delete("/api/targets/:id", async (c) => {
    await c.env.DB.prepare("DELETE FROM targets WHERE id = ?").bind(c.req.param("id")).run();
    return c.json({ ok: true });
  });

  app.get("/api/targets/template.csv", (c) => {
    return new Response(buildTargetTemplateCsv(), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="skyeyes-targets-template.csv"',
      },
    });
  });

  app.get("/api/targets/template.xlsx", async (c) => {
    return new Response(await buildTargetTemplateXlsx(), {
      headers: {
        "Content-Type": EXCEL_TYPE,
        "Content-Disposition": 'attachment; filename="skyeyes-targets-template.xlsx"',
      },
    });
  });

  app.get("/api/targets/export.csv", async (c) => {
    const targets = await loadExistingTargets(c.env.DB, c.req.query("countryId"));
    return new Response(buildTargetExportCsv(targets), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="skyeyes-targets.csv"',
      },
    });
  });

  app.get("/api/targets/export.xlsx", async (c) => {
    const targets = await loadExistingTargets(c.env.DB, c.req.query("countryId"));
    return new Response(await buildTargetExportXlsx(targets), {
      headers: {
        "Content-Type": EXCEL_TYPE,
        "Content-Disposition": 'attachment; filename="skyeyes-targets.xlsx"',
      },
    });
  });

  app.post("/api/targets/import/preview", async (c) => {
    try {
      const form = await c.req.raw.formData();
      const file = form.get("file");
      if (!(file instanceof File)) throw new Error("请上传 file 字段");
      if (file.size > 2_000_000) throw new Error("文件不能超过 2MB");
      const countries = await c.env.DB.prepare("SELECT code FROM countries").all<{ code: string }>();
      const codes = countries.results.map((country) => country.code);
      const existing = await loadExistingTargets(c.env.DB);
      const preview = file.name.toLowerCase().endsWith(".csv")
        ? previewCsv(await file.text(), codes, existing)
        : previewXlsx(new Uint8Array(await file.arrayBuffer()), codes, existing);
      return c.json(preview);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.post("/api/targets/import", async (c) => {
    try {
      const form = await c.req.raw.formData();
      const file = form.get("file");
      if (!(file instanceof File)) throw new Error("请上传 file 字段");
      if (file.size > 2_000_000) throw new Error("文件不能超过 2MB");
      const countries = await c.env.DB.prepare("SELECT id, code FROM countries").all<{ id: string; code: string }>();
      const byCode = new Map(countries.results.map((country) => [country.code, country.id]));
      const existing = await loadExistingTargets(c.env.DB);
      const name = file.name.toLowerCase();
      const preview = name.endsWith(".csv")
        ? previewCsv(await file.text(), countries.results.map((country) => country.code), existing)
        : previewXlsx(new Uint8Array(await file.arrayBuffer()), countries.results.map((country) => country.code), existing);
      if (preview.rows.length === 0) throw new Error("文件里没有数据行");
      if (preview.rows.length > 5000) throw new Error("一次最多导入 5000 行");
      const failed = preview.rows.find((row) => row.errors.length > 0);
      if (failed) throw new Error(`第 ${failed.line} 行${failed.errors[0]}`);
      const counts = await applyTargetImport(c.env.DB, preview.rows, byCode, existing);
      return c.json({ imported: preview.rows.length, ...counts });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.get("/api/recipients", async (c) => {
    const rows = await c.env.DB.prepare("SELECT id, email, enabled, created_at FROM recipients ORDER BY email").all();
    return c.json({ recipients: rows.results });
  });

  app.post("/api/recipients", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const email = requireString(body.email, "邮箱").toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("邮箱格式不正确");
      const id = crypto.randomUUID();
      await c.env.DB.prepare(
        "INSERT INTO recipients (id, email, enabled, created_at) VALUES (?, ?, 1, ?)",
      ).bind(id, email, new Date().toISOString()).run();
      return c.json({ id }, 201);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.patch("/api/recipients/:id", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      if (typeof body.enabled !== "boolean") throw new Error("缺少 enabled");
      await c.env.DB.prepare("UPDATE recipients SET enabled = ? WHERE id = ?")
        .bind(body.enabled ? 1 : 0, c.req.param("id")).run();
      return c.json({ ok: true });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.delete("/api/recipients/:id", async (c) => {
    const id = c.req.param("id");
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM country_recipients WHERE recipient_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM recipients WHERE id = ?").bind(id),
    ]);
    return c.json({ ok: true });
  });

  app.post("/api/email/test", async (c) => {
    try {
      let to: string | undefined;
      if ((c.req.header("content-type") ?? "").includes("application/json")) {
        const body = await readJson(c.req.raw);
        if (body.to != null && typeof body.to !== "string") throw new Error("收件人必须是邮箱");
        to = typeof body.to === "string" ? body.to : undefined;
      }
      const result = await sendTestEmail(c.env, { to });
      return c.json({ ok: true, ...result });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.get("/api/email-log", async (c) => {
    const settings = await loadSettings(c.env.DB);
    const requestedSize = Number(c.req.query("pageSize"));
    const pageSize = requestedSize === 50 || requestedSize === 100 ? requestedSize : 20;
    const requestedPage = Number(c.req.query("page"));
    const page = Number.isFinite(requestedPage) && requestedPage >= 1 ? Math.floor(requestedPage) : 1;
    const totalRow = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM email_log").first<{ n: number }>();
    const total = totalRow?.n ?? 0;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, pageCount);
    const rows = await c.env.DB.prepare(
      `SELECT id, run_id, kind, recipients, subject, status, error, message_id,
              attachment_mode, attachment_bytes, created_at
       FROM email_log
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    ).bind(pageSize, (safePage - 1) * pageSize).all();
    const now = new Date();
    return c.json({
      entries: rows.results,
      total,
      page: safePage,
      pageSize,
      timeZone: settings.timeZone,
      utcOffset: utcOffsetLabel(now, settings.timeZone),
    });
  });

  app.get("/api/settings", async (c) => {
    const rows = await c.env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
    const values: Record<string, string> = { ...SETTING_DEFAULTS };
    for (const key of EDITABLE_SETTINGS) {
      if (values[key] === undefined) values[key] = "";
    }
    for (const row of rows.results) values[row.key] = row.value;
    return c.json({ settings: values });
  });

  app.put("/api/settings", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const patch = validateSettingsPatch(body);
      const previous = await loadSettings(c.env.DB);
      if (
        patch.translation_fallback_model
        && patch.translation_fallback_model !== previous.translationFallbackModel
      ) {
        await probeTranslationFallbackModel(c.env.AI, patch.translation_fallback_model);
      }
      const settings = await saveSettings(c.env.DB, patch);
      const refreshed = settings.timeZone !== previous.timeZone
        ? await refreshWorkbook(c.env)
        : { excel: false, excelError: null };
      return c.json({
        ok: true,
        scheduleHour: settings.scheduleHour,
        windowHours: settings.windowHours,
        batchSize: settings.batchSize,
        timeZone: settings.timeZone,
        ...refreshed,
      });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.get("/api/records", async (c) => {
    try {
      const settings = await loadSettings(c.env.DB);
      const schedule = await loadScheduleOverview(c.env.DB, settings);
      const query = buildRecordListQuery({
        view: c.req.query("view"),
        countryId: c.req.query("countryId"),
        target: c.req.query("target"),
        targetId: c.req.query("targetId"),
        source: c.req.query("source"),
        publishedFrom: c.req.query("publishedFrom"),
        publishedTo: c.req.query("publishedTo"),
        relevance: c.req.query("relevance"),
        relevanceMin: c.req.query("relevanceMin"),
        translation: c.req.query("translation"),
        spam: c.req.query("spam"),
        q: c.req.query("q"),
        sort: c.req.query("sort"),
        order: c.req.query("order"),
        page: c.req.query("page"),
        pageSize: c.req.query("pageSize"),
        limit: c.req.query("limit"),
        offset: c.req.query("offset"),
      }, {
        timeZone: settings.timeZone,
        scheduleHour: schedule.scheduleHour,
        windowHours: schedule.windowHours,
      });
      const rows = await c.env.DB.prepare(
        `${RECORD_LIST_SELECT} WHERE ${query.where} ORDER BY ${query.orderBy} LIMIT ? OFFSET ?`,
      ).bind(...query.binds, query.limit, query.offset).all();
      const total = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM records WHERE ${query.where}`)
        .bind(...query.binds).first<{ n: number }>();
      const now = new Date();
      return c.json({
        records: rows.results,
        total: total?.n ?? 0,
        page: query.page,
        pageSize: query.pageSize,
        timeZone: settings.timeZone,
        utcOffset: utcOffsetLabel(now, settings.timeZone),
      });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.delete("/api/records/:id", async (c) => {
    try {
      const id = c.req.param("id").trim();
      if (!id || id.length > 80) return c.json({ error: "记录不存在" }, 404);
      const deleted = await hideRecords(c.env.DB, [id]);
      if (deleted === 0) return c.json({ error: "记录不存在" }, 404);
      const excel = await refreshWorkbook(c.env);
      return c.json({ deleted, ...excel });
    } catch (error) {
      return jsonError(error, 500);
    }
  });

  app.post("/api/records/interpret", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const mode = body.mode === "selected" || body.mode === "pending" ? body.mode : "";
      if (!mode) throw new Error("mode 必须是 selected 或 pending");
      const ids = mode === "selected" ? parseDeleteIds(body.ids, "解读") : [];
      const result = await interpretStoredRecords(c.env, { mode, ids });
      return c.json(result);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.post("/api/records/retranslate", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const mode = body.mode === "selected" || body.mode === "failed" ? body.mode : "";
      if (!mode) throw new Error("mode 必须是 selected 或 failed");
      const ids = mode === "selected" ? parseDeleteIds(body.ids, "翻译") : [];
      const result = await retranslateRecords(c.env, { mode, ids });
      return c.json(result);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.post("/api/records/rescore", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const mode = body.mode === "selected" || body.mode === "unscored" ? body.mode : "";
      if (!mode) throw new Error("mode 必须是 selected 或 unscored");
      const ids = mode === "selected" ? parseDeleteIds(body.ids, "评分") : [];
      const result = await rescoreRecords(c.env, { mode, ids });
      return c.json(result);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.post("/api/records/delete", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const ids = parseDeleteIds(body.ids);
      const deleted = await hideRecords(c.env.DB, ids);
      if (deleted === 0) return c.json({ deleted: 0, excel: false, excelError: null });
      const excel = await refreshWorkbook(c.env);
      return c.json({ deleted, ...excel });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.post("/api/records/delete-matching", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      if (body.confirm !== true) throw new Error("请确认后再删除符合筛选的记录");
      const settings = await loadSettings(c.env.DB);
      const schedule = await loadScheduleOverview(c.env.DB, settings);
      const query = buildRecordListQuery(recordListInputFromBody(body), {
        timeZone: settings.timeZone,
        scheduleHour: schedule.scheduleHour,
        windowHours: schedule.windowHours,
      });
      const { deleted, hasMore } = await hideRecordsMatching(c.env.DB, query.where, query.binds);
      if (deleted === 0) return c.json({ deleted: 0, hasMore, excel: false, excelError: null });
      if (hasMore || body.skipExcel === true) {
        return c.json({ deleted, hasMore, excel: false, excelError: null });
      }
      const excel = await refreshWorkbook(c.env);
      return c.json({ deleted, hasMore: false, ...excel });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.post("/api/maintenance/prune", async (c) => {
    try {
      const settings = await loadSettings(c.env.DB);
      const result = await pruneExpiredData(c.env.DB, settings);
      return c.json(result);
    } catch (error) {
      return jsonError(error, 500);
    }
  });

  app.post("/api/records/:id/spam", async (c) => {
    try {
      const body = await readJson(c.req.raw);
      const id = c.req.param("id");
      const row = await c.env.DB.prepare(
        "SELECT id, author_handle, author_url, url FROM records WHERE id = ?",
      ).bind(id).first<{ id: string; author_handle: string; author_url: string; url: string }>();
      if (!row) return c.json({ error: "记录不存在" }, 404);
      await c.env.DB.prepare(
        "UPDATE records SET is_spam = 1, exclude_reason = 'spam' WHERE id = ?",
      ).bind(id).run();
      let blocked: string | null = null;
      if (body.blockAuthor === true) {
        blocked = authorBlockKey({
          authorHandle: row.author_handle,
          authorUrl: row.author_url,
          url: row.url,
        });
        if (!blocked) throw new Error("没有可屏蔽的作者");
        const settings = await loadSettings(c.env.DB);
        if (!settings.blockedAccounts.includes(blocked)) {
          await saveSettings(c.env.DB, {
            blocked_accounts: [...settings.blockedAccounts, blocked].join(","),
          });
        }
      }
      return c.json({ ok: true, blocked });
    } catch (error) {
      return jsonError(error);
    }
  });

  app.get("/api/export/excel", async (c) => {
    const settings = await loadSettings(c.env.DB);
    const runId = c.req.query("run")?.trim() ?? "";
    if (runId) {
      if (!isRunId(runId)) return c.json({ error: "运行不存在" }, 404);
      const run = await c.env.DB.prepare(
        "SELECT id, window_end FROM runs WHERE id = ?",
      ).bind(runId).first<{ id: string; window_end: string }>();
      if (!run) return c.json({ error: "运行不存在" }, 404);
      const object = await c.env.EXPORTS.get(runWindowObjectKey(runId));
      if (!object) return c.json({ error: "这次运行没有新增 Excel" }, 404);
      const filename = runWindowFilename(
        settings.excelKey || c.env.EXCEL_FILENAME,
        run.window_end,
        settings.timeZone,
      );
      return new Response(object.body, {
        headers: {
          "Content-Type": EXCEL_TYPE,
          "Content-Disposition": `attachment; filename="${filename}"`,
        },
      });
    }
    const object = await c.env.EXPORTS.get(settings.excelKey || c.env.EXCEL_FILENAME);
    if (!object) return c.json({ error: "还没有生成 Excel，请先运行一次或点击重新生成" }, 404);
    return new Response(object.body, {
      headers: {
        "Content-Type": EXCEL_TYPE,
        "Content-Disposition": `attachment; filename="${settings.excelKey || "skyeyes.xlsx"}"`,
      },
    });
  });

  app.post("/api/export/excel", async (c) => {
    try {
      const settings = await loadSettings(c.env.DB);
      const stored = await storeExcel(c.env, settings);
      return c.json({ ok: true, key: stored.key, bytes: stored.bytes.byteLength, truncated: stored.truncated });
    } catch (error) {
      return jsonError(error, 500);
    }
  });

  app.get("/api/jobs", async (c) => {
    const [rows, settings] = await Promise.all([
      c.env.DB.prepare("SELECT * FROM collect_jobs ORDER BY CASE WHEN country_ids = '[]' THEN 0 ELSE 1 END, kind DESC, schedule_hour ASC, name ASC, created_at ASC").all<CollectJobRow>(),
      loadSettings(c.env.DB),
    ]);
    return c.json({
      jobs: rows.results.map(presentJob),
      timeZone: settings.timeZone,
    });
  });

  app.post("/api/jobs", async (c) => {
    try {
      const row = await insertJob(c.env.DB, parseJobBody(await readJson(c.req.raw)));
      return c.json(presentJob(row), 201);
    } catch (error) {
      return jsonError(error);
    }
  });

  app.patch("/api/jobs/:id", async (c) => {
    try {
      const row = await updateJob(c.env.DB, c.req.param("id"), parseJobPatch(await readJson(c.req.raw)));
      return c.json(presentJob(row));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return jsonError(error, message === "任务不存在" ? 404 : 400);
    }
  });

  app.delete("/api/jobs/:id", async (c) => {
    const result = await c.env.DB.prepare("DELETE FROM collect_jobs WHERE id = ?").bind(c.req.param("id")).run();
    if ((result.meta?.changes ?? 0) === 0) return c.json({ error: "任务不存在" }, 404);
    return c.json({ ok: true });
  });

  app.post("/api/jobs/:id/run", async (c) => {
    try {
      let confirm = false;
      if ((c.req.header("content-type") ?? "").includes("application/json")) {
        const body = await readJson(c.req.raw);
        confirm = body.confirm === true;
      }
      const started = await startCollectJob(c.env, c.req.param("id"), { confirm, trigger: "manual" });
      if (!started) return c.json({ error: "任务不存在" }, 404);
      return c.json(started, 202);
    } catch (error) {
      if (error instanceof RunScopeError) return jsonError(error, 400);
      if (error instanceof ActiveRunError) {
        return c.json({ error: error.message, code: "active_run", activeRunId: error.activeRunId }, 409);
      }
      const message = error instanceof Error ? error.message : "";
      return jsonError(error, message === "任务不存在" ? 404 : 500);
    }
  });

  app.post("/api/runs", async (c) => {
    try {
      let confirm = false;
      let countryIds: string[] | undefined;
      if ((c.req.header("content-type") ?? "").includes("application/json")) {
        const body = await readJson(c.req.raw);
        confirm = body.confirm === true;
        countryIds = parseRunCountryIds(body.countryIds);
      }
      const started = await startManualRun(c.env, new Date(), { confirm, countryIds });
      return c.json(started, 202);
    } catch (error) {
      if (error instanceof RunScopeError) return jsonError(error, 400);
      if (error instanceof ActiveRunError) {
        return c.json({ error: error.message, code: "active_run", activeRunId: error.activeRunId }, 409);
      }
      const message = error instanceof Error ? error.message : "";
      if (/15000|Unknown Internal Error|sendBatch/i.test(message)) {
        return jsonError(new Error(enqueueErrorMessage(error)), 500);
      }
      return jsonError(error, 500);
    }
  });

  app.post("/api/runs/requeue", async (c) => {
    try {
      const result = await requeueStuckBatches(c.env, { includeFailed: true, force: true });
      return c.json(result);
    } catch (error) {
      return jsonError(new Error(enqueueErrorMessage(error)), 500);
    }
  });

  app.post("/api/runs/:id/requeue", async (c) => {
    try {
      const result = await requeueStuckBatches(c.env, { runId: c.req.param("id"), includeFailed: true, force: true });
      return c.json(result);
    } catch (error) {
      return jsonError(new Error(enqueueErrorMessage(error)), 500);
    }
  });

  app.post("/api/runs/:id/email", async (c) => {
    try {
      const result = await resendRunDigest(c.env, c.req.param("id"));
      if (result.status !== "sent") throw new Error(result.error || "没有可发送的收件人");
      return c.json({ ok: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return jsonError(error, message === "运行不存在" ? 404 : 400);
    }
  });

  app.post("/api/runs/:id/cancel", async (c) => {
    try {
      const result = await cancelRun(c.env, c.req.param("id"));
      return c.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return jsonError(error, message === "运行不存在" ? 404 : 400);
    }
  });

  app.get("/api/runs", async (c) => {
    const page = Number(c.req.query("page") ?? 1);
    const filter = c.req.query("status") ?? "all";
    if (!Number.isInteger(page) || page < 1 || page > 100000 || !["all", "active", "attention", "completed", "cancelled"].includes(filter)) {
      return c.json({ error: "任务筛选或页码无效" }, 400);
    }
    const where = filter === "active" ? "WHERE status IN ('running', 'partial', 'finalizing')"
      : filter === "attention" ? "WHERE status IN ('failed', 'partial', 'incomplete') OR relevance_failed > 0 OR email_status = 'failed' OR EXISTS (SELECT 1 FROM records WHERE records.run_id = runs.id AND translation_status = 'translation_failed')"
      : filter === "completed" ? "WHERE status = 'completed'"
      : filter === "cancelled" ? "WHERE status = 'cancelled'" : "";
    const rows = await c.env.DB.prepare(`SELECT * FROM runs ${where} ORDER BY started_at DESC, id DESC LIMIT 20 OFFSET ?`)
      .bind((page - 1) * 20).all<Record<string, unknown> & { id: string }>();
    const count = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM runs ${where}`).first<{ n: number }>();
    return c.json({ runs: await attachRunProgress(c.env.DB, rows.results), total: count?.n ?? 0, page, pageSize: 20 });
  });

  app.get("/api/runs/:id/events", async (c) => {
    const runId = c.req.param("id");
    if (!await c.env.DB.prepare("SELECT id FROM runs WHERE id = ?").bind(runId).first()) return c.json({ error: "运行不存在" }, 404);
    const beforeText = c.req.query("before");
    const before = beforeText ? Number(beforeText) : null;
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) return c.json({ error: "记录游标无效" }, 400);
    const sourceFilter = c.req.query("source") ?? "all";
    if (!["all", "x", "google_news", "gdelt", "run"].includes(sourceFilter)) {
      return c.json({ error: "来源筛选无效" }, 400);
    }
    const level = c.req.query("level") ?? "all";
    if (!["all", "key"].includes(level)) {
      return c.json({ error: "事件级别无效" }, 400);
    }
    const clauses = ["run_id = ?"];
    const binds: Array<string | number> = [runId];
    if (before !== null) {
      clauses.push("id < ?");
      binds.push(before);
    }
    if (sourceFilter === "run") {
      clauses.push("source IS NULL");
    } else if (sourceFilter !== "all") {
      clauses.push("source = ?");
      binds.push(sourceFilter);
    }
    if (level === "key") {
      clauses.push("type NOT IN ('batch started', 'source query request', 'source query response', 'source query result', 'source query wait')");
    }
    const rows = await c.env.DB.prepare(
      `SELECT * FROM run_events WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT 51`,
    ).bind(...binds).all<{ id: number; details_json: string }>();
    const events = rows.results.slice(0, 50).map((row) => ({ ...row, details: parseObject(row.details_json) ?? {} }));
    return c.json({ events, nextBefore: rows.results.length > 50 ? events[events.length - 1].id : null });
  });

  app.get("/api/runs/:id", async (c) => {
    const runId = c.req.param("id");
    const run = await c.env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId)
      .first<Record<string, unknown> & { id: string; status: string; started_at: string; deadline_at: string; finished_at?: string | null }>();
    if (!run) return c.json({ error: "运行不存在" }, 404);
    const [enrichedRun] = await attachRunProgress(c.env.DB, [run]);
    const now = new Date();
    const rateEndIso = enrichedRun.collection_ended_at ?? now.toISOString();
    const [batches, stats, issues, rateRows] = await Promise.all([
      c.env.DB.prepare(
        `SELECT b.*, COALESCE(NULLIF(c.name, ''), '全部') AS country_name FROM batches b
         LEFT JOIN countries c ON c.id = b.country_id WHERE b.run_id = ? ORDER BY b.batch_index`,
      ).bind(runId).all<Record<string, unknown> & {
        id: string;
        source: string;
        status: string;
        created_at: string;
        finished_at?: string | null;
        error?: string | null;
        wait_reason?: string | null;
        defer_count?: number | null;
        defer_wait_sec?: number | null;
        queries_done?: number | null;
        queries_total?: number | null;
        resume_json?: string | null;
        current_query_json?: string | null;
      }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS stored,
          SUM(CASE WHEN ${DELIVERABLE_SQL} THEN 1 ELSE 0 END) AS deliverable,
          SUM(CASE WHEN translation_status = 'translation_failed' THEN 1 ELSE 0 END) AS translationFailed,
          SUM(CASE WHEN relevance_error IS NOT NULL AND relevance_error <> '' THEN 1 ELSE 0 END) AS relevanceFailed
         FROM records WHERE run_id = ?`,
      ).bind(runId).first(),
      c.env.DB.prepare(
        `SELECT id, source, matched_target, translation_error, relevance_error FROM records
         WHERE run_id = ? AND (translation_status = 'translation_failed' OR (relevance_error IS NOT NULL AND relevance_error <> ''))
         ORDER BY collected_at DESC LIMIT 20`,
      ).bind(runId).all(),
      c.env.DB.prepare(
        `SELECT source, status, COUNT(*) AS count, COALESCE(SUM(delay_seconds), 0) AS delay_sec
         FROM rate_events
         WHERE recorded_at >= ? AND recorded_at <= ?
         GROUP BY source, status
         ORDER BY count DESC`,
      ).bind(run.started_at, rateEndIso).all<{ source: string; status: number; count: number; delay_sec: number }>(),
    ]);
    const retryErrors = await latestRetryErrorsByBatch(c.env.DB, batches.results.map((item) => item.id));
    const rateBySource = new Map<string, RateLimitBucket[]>();
    for (const row of rateRows.results) {
      const list = rateBySource.get(row.source) ?? [];
      list.push({ status: Number(row.status), count: Number(row.count), delaySec: Number(row.delay_sec ?? 0) });
      rateBySource.set(row.source, list);
    }
    return c.json({
      run: enrichedRun,
      stallReason: runStallReason(run, now),
      batches: batches.results.map(({ resume_json, ...batch }) => {
        const activity = batchActivity(batch, run.status, now);
        const query = parseObject(batch.current_query_json);
        const checkpoint = parseResumeSummary(resume_json);
        const lastRetryError = retryErrors.get(batch.id) ?? null;
        const rateLimits = rateBySource.get(batch.source) ?? [];
        const effectiveQueriesDone = effectiveBatchQueriesDone({
          status: batch.status,
          queries_done: batch.queries_done,
          queries_total: batch.queries_total,
          resume_json,
        });
        return {
          ...batch,
          effective_queries_done: effectiveQueriesDone,
          duration_sec: batchDurationSeconds(batch, now),
          defer_wait_sec: Number(batch.defer_wait_sec ?? 0),
          checkpoint,
          rate_limits: rateLimits,
          last_retry_error: lastRetryError,
          diagnostic: buildBatchDiagnostic({
            status: batch.status,
            error: batch.error,
            lastRetryError,
            waitReason: batch.wait_reason ?? null,
            stuckReason: activity.stuckReason,
            deferCount: batch.defer_count,
            checkpoint,
            query,
          }),
          activity,
          waitReason: batch.wait_reason ?? null,
          query,
        };
      }),
      records: stats,
      issues: issues.results,
    });
  });

  app.all("/api/*", (c) => c.json({ error: "接口不存在" }, 404));
  app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));
  return app;
}
