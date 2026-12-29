import { DELIVERABLE_SQL } from "../domain/gate";
import { AUTO_EMAIL_RETRY_WINDOW_MS } from "../pipeline/lease";

export const RECORD_RETENTION_DAYS_DEFAULT = 3;
export const NOISE_RETENTION_DAYS_DEFAULT = 1;
export const EVENT_RETENTION_DAYS_DEFAULT = 2;
export const LOG_RETENTION_DAYS_DEFAULT = 30;
export const RETENTION_DAYS_MAX = 365;

export const PRUNE_CHUNK_SIZE = 80;
export const PRUNE_MAX_RECORDS_PER_PASS = 1600;
export const PRUNE_MAX_LOGS_PER_PASS = 1200;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RetentionPolicy {
  recordRetentionDays: number;
  noiseRetentionDays: number;
  eventRetentionDays: number;
  logRetentionDays: number;
}

export interface PruneOptions {
  now?: Date;
  chunkSize?: number;
  maxRecords?: number;
  maxLogs?: number;
}

export interface PruneResult {
  noiseRecords: number;
  expiredRecords: number;
  runs: number;
  batches: number;
  runEvents: number;
  apiUsage: number;
  rateEvents: number;
  emailLog: number;
  hasMore: boolean;
}

function cutoffIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

async function activeRunIds(db: D1Database, now: Date): Promise<string[]> {
  const retryCutoff = new Date(now.getTime() - AUTO_EMAIL_RETRY_WINDOW_MS).toISOString();
  const rows = await db.prepare(
    `SELECT id FROM runs
     WHERE status IN ('running', 'partial', 'finalizing')
        OR (
          status = 'incomplete'
          AND email_status = 'failed'
          AND email_sent_at IS NULL
          AND window_end >= ?
        )`,
  ).bind(retryCutoff).all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

async function deleteRecordChunks(
  db: D1Database,
  whereSql: string,
  binds: Array<string | number>,
  chunkSize: number,
  budget: number,
): Promise<{ deleted: number; hitBudget: boolean }> {
  let deleted = 0;
  while (deleted < budget) {
    const limit = Math.min(chunkSize, budget - deleted);
    const rows = await db.prepare(
      `SELECT id FROM records WHERE ${whereSql} ORDER BY collected_at ASC LIMIT ?`,
    ).bind(...binds, limit).all<{ id: string }>();
    const ids = rows.results.map((row) => row.id);
    if (ids.length === 0) return { deleted, hitBudget: false };
    const placeholders = marks(ids.length);
    const results = await db.batch([
      db.prepare(`DELETE FROM x_additional_matches WHERE record_id IN (${placeholders})`).bind(...ids),
      db.prepare(`DELETE FROM records WHERE id IN (${placeholders})`).bind(...ids),
    ]);
    const changes = Number(results[1]?.meta?.changes ?? 0);
    deleted += changes;
    if (ids.length < limit || changes === 0) return { deleted, hitBudget: false };
  }
  const extra = await db.prepare(
    `SELECT id FROM records WHERE ${whereSql} LIMIT 1`,
  ).bind(...binds).first<{ id: string }>();
  return { deleted, hitBudget: Boolean(extra) };
}

async function deleteTableByTime(
  db: D1Database,
  table: "api_usage" | "rate_events" | "email_log",
  timeColumn: "recorded_at" | "created_at",
  cutoff: string,
  chunkSize: number,
  budget: number,
): Promise<{ deleted: number; hitBudget: boolean }> {
  let deleted = 0;
  while (deleted < budget) {
    const limit = Math.min(chunkSize, budget - deleted);
    const rows = await db.prepare(
      `SELECT id FROM ${table} WHERE ${timeColumn} < ? ORDER BY ${timeColumn} ASC LIMIT ?`,
    ).bind(cutoff, limit).all<{ id: string | number }>();
    const ids = rows.results.map((row) => row.id);
    if (ids.length === 0) return { deleted, hitBudget: false };
    const res = await db.prepare(
      `DELETE FROM ${table} WHERE id IN (${marks(ids.length)})`,
    ).bind(...ids).run();
    const changes = Number(res.meta.changes ?? 0);
    deleted += changes;
    if (ids.length < limit || changes === 0) return { deleted, hitBudget: false };
  }
  const extra = await db.prepare(
    `SELECT id FROM ${table} WHERE ${timeColumn} < ? LIMIT 1`,
  ).bind(cutoff).first();
  return { deleted, hitBudget: Boolean(extra) };
}

async function deleteExpiredEvents(
  db: D1Database,
  cutoff: string,
  activeIds: string[],
  chunkSize: number,
  budget: number,
): Promise<{ deleted: number; hitBudget: boolean }> {
  const activeClause = activeIds.length > 0 ? ` AND run_id NOT IN (${marks(activeIds.length)})` : "";
  let deleted = 0;
  while (deleted < budget) {
    const limit = Math.min(chunkSize, budget - deleted);
    const rows = await db.prepare(
      `SELECT id FROM run_events WHERE created_at < ?${activeClause} ORDER BY id ASC LIMIT ?`,
    ).bind(cutoff, ...activeIds, limit).all<{ id: number }>();
    const ids = rows.results.map((row) => row.id);
    if (ids.length === 0) return { deleted, hitBudget: false };
    const res = await db.prepare(
      `DELETE FROM run_events WHERE id IN (${marks(ids.length)})`,
    ).bind(...ids).run();
    const changes = Number(res.meta.changes ?? 0);
    deleted += changes;
    if (ids.length < limit || changes === 0) return { deleted, hitBudget: false };
  }
  const extra = await db.prepare(
    `SELECT id FROM run_events WHERE created_at < ?${activeClause} LIMIT 1`,
  ).bind(cutoff, ...activeIds).first();
  return { deleted, hitBudget: Boolean(extra) };
}

async function deleteExpiredRuns(
  db: D1Database,
  cutoff: string,
  chunkSize: number,
  budget: number,
): Promise<{ runs: number; batches: number; runEvents: number; hitBudget: boolean }> {
  let runs = 0;
  let batches = 0;
  let runEvents = 0;
  let spent = 0;
  const runBatchSize = Math.min(20, chunkSize);

  while (spent < budget) {
    const expired = await db.prepare(
      `SELECT id FROM runs
       WHERE status NOT IN ('running', 'partial', 'finalizing')
         AND COALESCE(finished_at, started_at) < ?
       ORDER BY started_at ASC LIMIT ?`,
    ).bind(cutoff, runBatchSize).all<{ id: string }>();
    const runIds = expired.results.map((row) => row.id);
    if (runIds.length === 0) return { runs, batches, runEvents, hitBudget: false };

    const runMarks = marks(runIds.length);
    let childrenDone = true;

    while (spent < budget) {
      const limit = Math.min(chunkSize, budget - spent);
      const eventRows = await db.prepare(
        `SELECT id FROM run_events WHERE run_id IN (${runMarks}) LIMIT ?`,
      ).bind(...runIds, limit).all<{ id: number }>();
      const eventIds = eventRows.results.map((row) => row.id);
      if (eventIds.length === 0) break;
      const res = await db.prepare(
        `DELETE FROM run_events WHERE id IN (${marks(eventIds.length)})`,
      ).bind(...eventIds).run();
      const changes = Number(res.meta.changes ?? 0);
      runEvents += changes;
      spent += Math.max(1, changes);
      if (eventIds.length < limit) break;
      if (spent >= budget) {
        childrenDone = false;
        break;
      }
    }

    if (childrenDone) {
      while (spent < budget) {
        const limit = Math.min(chunkSize, budget - spent);
        const batchRows = await db.prepare(
          `SELECT id FROM batches WHERE run_id IN (${runMarks}) LIMIT ?`,
        ).bind(...runIds, limit).all<{ id: string }>();
        const batchIds = batchRows.results.map((row) => row.id);
        if (batchIds.length === 0) break;
        const res = await db.prepare(
          `DELETE FROM batches WHERE id IN (${marks(batchIds.length)})`,
        ).bind(...batchIds).run();
        const changes = Number(res.meta.changes ?? 0);
        batches += changes;
        spent += Math.max(1, changes);
        if (batchIds.length < limit) break;
        if (spent >= budget) {
          childrenDone = false;
          break;
        }
      }
    }

    if (!childrenDone) return { runs, batches, runEvents, hitBudget: true };

    const res = await db.prepare(
      `DELETE FROM runs WHERE id IN (${runMarks})`,
    ).bind(...runIds).run();
    const deletedRuns = Number(res.meta.changes ?? 0);
    runs += deletedRuns;
    spent += Math.max(1, deletedRuns);
    if (runIds.length < runBatchSize || deletedRuns === 0) {
      return { runs, batches, runEvents, hitBudget: false };
    }
  }

  const extra = await db.prepare(
    `SELECT id FROM runs
     WHERE status NOT IN ('running', 'partial', 'finalizing')
       AND COALESCE(finished_at, started_at) < ?
     LIMIT 1`,
  ).bind(cutoff).first();
  return { runs, batches, runEvents, hitBudget: Boolean(extra) };
}

/**
 * 按保留策略分批物理删除过期数据。
 * 永远跳过进行中的运行，单次调用受预算限制，避免触发 D1 过载。
 */
export async function pruneExpiredData(
  db: D1Database,
  policy: RetentionPolicy,
  options: PruneOptions = {},
): Promise<PruneResult> {
  const now = options.now ?? new Date();
  const chunkSize = Math.max(1, Math.min(PRUNE_CHUNK_SIZE, options.chunkSize ?? PRUNE_CHUNK_SIZE));
  const maxRecords = Math.max(0, options.maxRecords ?? PRUNE_MAX_RECORDS_PER_PASS);
  const maxLogs = Math.max(0, options.maxLogs ?? PRUNE_MAX_LOGS_PER_PASS);

  const result: PruneResult = {
    noiseRecords: 0,
    expiredRecords: 0,
    runs: 0,
    batches: 0,
    runEvents: 0,
    apiUsage: 0,
    rateEvents: 0,
    emailLog: 0,
    hasMore: false,
  };

  const needsActive = (maxRecords > 0 && (policy.noiseRetentionDays > 0 || policy.recordRetentionDays > 0))
    || (maxLogs > 0 && policy.eventRetentionDays > 0);
  const activeIds = needsActive ? (await activeRunIds(db, now)).slice(0, 15) : [];
  const activeClause = activeIds.length > 0 ? ` AND run_id NOT IN (${marks(activeIds.length)})` : "";

  if (maxRecords > 0 && (policy.noiseRetentionDays > 0 || policy.recordRetentionDays > 0)) {
    let remainingRecordBudget = maxRecords;

    if (policy.noiseRetentionDays > 0 && remainingRecordBudget > 0) {
      const noiseDays = policy.recordRetentionDays > 0
        ? Math.min(policy.noiseRetentionDays, policy.recordRetentionDays)
        : policy.noiseRetentionDays;
      const noiseCutoff = cutoffIso(now, noiseDays);
      const noise = await deleteRecordChunks(
        db,
        `collected_at < ? AND NOT (${DELIVERABLE_SQL})${activeClause}`,
        [noiseCutoff, ...activeIds],
        chunkSize,
        remainingRecordBudget,
      );
      result.noiseRecords = noise.deleted;
      remainingRecordBudget -= noise.deleted;
      if (noise.hitBudget) result.hasMore = true;
    }

    if (policy.recordRetentionDays > 0 && remainingRecordBudget > 0) {
      const recordCutoff = cutoffIso(now, policy.recordRetentionDays);
      const expired = await deleteRecordChunks(
        db,
        `collected_at < ?${activeClause}`,
        [recordCutoff, ...activeIds],
        chunkSize,
        remainingRecordBudget,
      );
      result.expiredRecords = expired.deleted;
      if (expired.hitBudget) result.hasMore = true;
    } else if (policy.recordRetentionDays > 0 && remainingRecordBudget === 0) {
      const recordCutoff = cutoffIso(now, policy.recordRetentionDays);
      const extra = await db.prepare(
        `SELECT id FROM records WHERE collected_at < ?${activeClause} LIMIT 1`,
      ).bind(recordCutoff, ...activeIds).first();
      if (extra) result.hasMore = true;
    }
  }

  if (maxLogs > 0 && (policy.eventRetentionDays > 0 || policy.logRetentionDays > 0)) {
    let remainingLogBudget = maxLogs;

    if (policy.eventRetentionDays > 0 && remainingLogBudget > 0) {
      const eventDays = policy.logRetentionDays > 0
        ? Math.min(policy.eventRetentionDays, policy.logRetentionDays)
        : policy.eventRetentionDays;
      const eventCutoff = cutoffIso(now, eventDays);
      const events = await deleteExpiredEvents(db, eventCutoff, activeIds, chunkSize, remainingLogBudget);
      result.runEvents += events.deleted;
      remainingLogBudget = Math.max(0, remainingLogBudget - events.deleted);
      if (events.hitBudget) result.hasMore = true;
    }

    if (policy.logRetentionDays > 0 && remainingLogBudget > 0) {
      const logCutoff = cutoffIso(now, policy.logRetentionDays);

      const runCleanup = await deleteExpiredRuns(db, logCutoff, chunkSize, remainingLogBudget);
      result.runs = runCleanup.runs;
      result.batches = runCleanup.batches;
      result.runEvents += runCleanup.runEvents;
      remainingLogBudget = Math.max(0, remainingLogBudget - (runCleanup.runs + runCleanup.batches + runCleanup.runEvents));
      if (runCleanup.hitBudget) result.hasMore = true;

      if (remainingLogBudget > 0) {
        const usage = await deleteTableByTime(db, "api_usage", "recorded_at", logCutoff, chunkSize, remainingLogBudget);
        result.apiUsage = usage.deleted;
        remainingLogBudget = Math.max(0, remainingLogBudget - usage.deleted);
        if (usage.hitBudget) result.hasMore = true;
      }
      if (remainingLogBudget > 0) {
        const rates = await deleteTableByTime(db, "rate_events", "recorded_at", logCutoff, chunkSize, remainingLogBudget);
        result.rateEvents = rates.deleted;
        remainingLogBudget = Math.max(0, remainingLogBudget - rates.deleted);
        if (rates.hitBudget) result.hasMore = true;
      }
      if (remainingLogBudget > 0) {
        const emails = await deleteTableByTime(db, "email_log", "created_at", logCutoff, chunkSize, remainingLogBudget);
        result.emailLog = emails.deleted;
        if (emails.hitBudget) result.hasMore = true;
      }
    }
  }

  return result;
}
