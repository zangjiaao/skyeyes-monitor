import { describe, expect, it } from "vitest";
import { parseSettings, validateSettingsPatch } from "../src/config/settings";
import { createApp } from "../src/http/app";
import { hideRecordsMatching } from "../src/records/delete";
import { pruneExpiredData } from "../src/records/retention";
import { handleScheduled } from "../src/schedule";
import { asD1, openDatabase } from "./helpers/d1";

function insertRun(
  sqlite: ReturnType<typeof openDatabase>,
  input: { id: string; status: string; startedAt: string; finishedAt?: string | null },
) {
  sqlite.prepare(
    `INSERT INTO runs (id, slot_key, trigger, status, window_start, window_end, started_at, deadline_at, finished_at)
     VALUES (?, ?, 'schedule', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    `slot:${input.id}`,
    input.status,
    input.startedAt,
    input.startedAt,
    input.startedAt,
    input.startedAt,
    input.finishedAt ?? null,
  );
}

function insertRecord(
  sqlite: ReturnType<typeof openDatabase>,
  input: {
    id: string;
    runId: string;
    collectedAt: string;
    publishedAt?: string | null;
    deletedAt?: string | null;
    excludeReason?: string | null;
    isSpam?: number;
    timeStatus?: string;
    source?: string;
  },
) {
  sqlite.prepare(
    `INSERT INTO records (
      id, dedupe_key, source, external_id, url, country_id, country_name,
      matched_target_id, matched_target, matched_term, author_handle, author_name, author_url,
      original_text, published_at, collected_at, translation_zh, run_id,
      time_status, exclude_reason, is_spam, deleted_at
    ) VALUES (?, ?, ?, ?, ?, 'c1', '测试分组', 't1', '目标甲', '词', 'user', '作者', 'https://x.com/user',
              '正文内容测试', ?, ?, '译文', ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    `x:${input.id}`,
    input.source ?? "x",
    input.id,
    `https://x.com/user/status/${input.id}`,
    input.publishedAt === undefined ? input.collectedAt : input.publishedAt,
    input.collectedAt,
    input.runId,
    input.timeStatus ?? "in_window",
    input.excludeReason ?? null,
    input.isSpam ?? 0,
    input.deletedAt ?? null,
  );
}

describe("数据分级保留与分批清理", () => {
  it("配置校验支持 0 到 365 天，并拒绝非法值", () => {
    const defaults = parseSettings({});
    expect(defaults.recordRetentionDays).toBe(3);
    expect(defaults.noiseRetentionDays).toBe(1);
    expect(defaults.eventRetentionDays).toBe(2);
    expect(defaults.logRetentionDays).toBe(30);
    expect(defaults.dropLowRelevance).toBe(true);

    expect(validateSettingsPatch({
      record_retention_days: "14",
      noise_retention_days: "0",
      event_retention_days: "3",
      log_retention_days: "90",
      drop_low_relevance: false,
    })).toEqual({
      record_retention_days: "14",
      noise_retention_days: "0",
      event_retention_days: "3",
      log_retention_days: "90",
      drop_low_relevance: "0",
    });

    expect(() => validateSettingsPatch({ record_retention_days: "-1" })).toThrow(/有效记录保留天数/);
    expect(() => validateSettingsPatch({ noise_retention_days: "400" })).toThrow(/低相关度/);
    expect(() => validateSettingsPatch({ event_retention_days: "400" })).toThrow(/采集调试事件/);
    expect(() => validateSettingsPatch({ log_retention_days: "3.5" })).toThrow(/运行日志保留天数/);
  });

  it("按分级策略物理清理过期记录、噪音与旧日志，且保护进行中的运行", async () => {
    const sqlite = openDatabase();
    const db = asD1(sqlite);
    const now = new Date("2026-11-20T02:00:00.000Z");

    insertRun(sqlite, { id: "run-recent", status: "completed", startedAt: "2026-11-19T00:00:00.000Z", finishedAt: "2026-11-19T00:10:00.000Z" });
    insertRun(sqlite, { id: "run-active", status: "running", startedAt: "2026-10-01T00:00:00.000Z" });
    insertRun(sqlite, { id: "run-old", status: "completed", startedAt: "2026-10-01T00:00:00.000Z", finishedAt: "2026-10-01T00:10:00.000Z" });

    // 有效记录：3 天前应保留，8 天前应清理，进行中运行的即使 10 天前也应保留
    insertRecord(sqlite, { id: "keep-valid", runId: "run-recent", collectedAt: "2026-11-17T00:00:00.000Z" });
    insertRecord(sqlite, { id: "drop-valid", runId: "run-recent", collectedAt: "2026-11-12T00:00:00.000Z" });
    insertRecord(sqlite, { id: "keep-active", runId: "run-active", collectedAt: "2026-11-10T00:00:00.000Z" });

    // 噪音/软删记录：1 天前应保留，3 天前应提前清理（即使未满 7 天）
    insertRecord(sqlite, { id: "keep-noise", runId: "run-recent", collectedAt: "2026-11-19T00:00:00.000Z", excludeReason: "relevance" });
    insertRecord(sqlite, { id: "drop-noise-rel", runId: "run-recent", collectedAt: "2026-11-17T00:00:00.000Z", excludeReason: "relevance" });
    insertRecord(sqlite, { id: "drop-noise-del", runId: "run-recent", collectedAt: "2026-11-17T00:00:00.000Z", deletedAt: "2026-11-18T00:00:00.000Z" });
    insertRecord(sqlite, { id: "drop-noise-spam", runId: "run-recent", collectedAt: "2026-11-17T00:00:00.000Z", isSpam: 1 });

    // 附属匹配行应随记录清理
    sqlite.prepare(
      "INSERT INTO x_additional_matches (record_id, target_id, target_name, term) VALUES ('drop-valid', 't2', '目标乙', '词2')",
    ).run();
    sqlite.prepare(
      "INSERT INTO x_additional_matches (record_id, target_id, target_name, term) VALUES ('keep-valid', 't2', '目标乙', '词2')",
    ).run();

    // 旧运行关联批次、事件和日志
    sqlite.prepare(
      `INSERT INTO batches (id, run_id, country_id, source, batch_index, target_ids, status, created_at)
       VALUES ('b-old', 'run-old', 'c1', 'x', 0, '[]', 'done', '2026-10-01T00:00:00.000Z'),
              ('b-new', 'run-recent', 'c1', 'x', 0, '[]', 'done', '2026-11-19T00:00:00.000Z')`,
    ).run();
    // 3 天前的近期已完成运行应保留，但它的 run_events 超过 eventRetentionDays（2 天）应被提前清理；
    // 进行中运行的 run_events 即使更早也应保护。
    insertRun(sqlite, { id: "run-3d", status: "completed", startedAt: "2026-11-17T00:00:00.000Z", finishedAt: "2026-11-17T00:10:00.000Z" });
    sqlite.prepare(
      `INSERT INTO run_events (run_id, type, details_json, created_at)
       VALUES ('run-old', 'done', '{}', '2026-10-01T00:00:00.000Z'),
              ('run-3d', 'source query request', '{}', '2026-11-17T00:05:00.000Z'),
              ('run-active', 'source query request', '{}', '2026-10-01T00:05:00.000Z'),
              ('run-recent', 'done', '{}', '2026-11-19T00:00:00.000Z')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO api_usage (id, run_id, source, calls, items, recorded_at)
       VALUES ('u-old', 'run-old', 'x', 1, 5, '2026-10-01T00:00:00.000Z'),
              ('u-new', 'run-recent', 'x', 1, 5, '2026-11-19T00:00:00.000Z')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO rate_events (id, source, status, delay_seconds, recorded_at)
       VALUES ('r-old', 'x', 429, 30, '2026-10-01T00:00:00.000Z'),
              ('r-new', 'x', 429, 30, '2026-11-19T00:00:00.000Z')`,
    ).run();
    sqlite.prepare(
      `INSERT INTO email_log (id, run_id, kind, recipients, subject, status, attachment_mode, created_at)
       VALUES ('e-old', 'run-old', 'daily', 'a@b.com', 'old', 'sent', 'attached', '2026-10-01T00:00:00.000Z'),
              ('e-new', 'run-recent', 'daily', 'a@b.com', 'new', 'sent', 'attached', '2026-11-19T00:00:00.000Z')`,
    ).run();

    const result = await pruneExpiredData(db, {
      recordRetentionDays: 7,
      noiseRetentionDays: 2,
      eventRetentionDays: 2,
      logRetentionDays: 30,
    }, { now });

    expect(result).toEqual({
      noiseRecords: 3,
      expiredRecords: 1,
      runs: 1,
      batches: 1,
      runEvents: 2,
      apiUsage: 1,
      rateEvents: 1,
      emailLog: 1,
      hasMore: false,
    });

    const leftRecords = (sqlite.prepare("SELECT id FROM records ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    expect(leftRecords).toEqual(["keep-active", "keep-noise", "keep-valid"]);
    const leftMatches = (sqlite.prepare("SELECT record_id FROM x_additional_matches").all() as Array<{ record_id: string }>).map((r) => r.record_id);
    expect(leftMatches).toEqual(["keep-valid"]);
    const leftRuns = (sqlite.prepare("SELECT id FROM runs ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    expect(leftRuns).toEqual(["run-3d", "run-active", "run-recent"]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM batches").get()).toEqual({ n: 1 });
    const leftEventRuns = (sqlite.prepare("SELECT run_id FROM run_events ORDER BY run_id").all() as Array<{ run_id: string }>).map((r) => r.run_id);
    expect(leftEventRuns).toEqual(["run-active", "run-recent"]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM api_usage").get()).toEqual({ n: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM rate_events").get()).toEqual({ n: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM email_log").get()).toEqual({ n: 1 });
    sqlite.close();
  });

  it("超过单次预算时分批删除并标记 hasMore，关闭保留项时不删数据", async () => {
    const sqlite = openDatabase();
    const db = asD1(sqlite);
    const now = new Date("2026-11-20T02:00:00.000Z");

    insertRun(sqlite, { id: "run-1", status: "completed", startedAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:10:00.000Z" });
    for (let i = 0; i < 11; i += 1) {
      insertRecord(sqlite, {
        id: `rec-${String(i).padStart(2, "0")}`,
        runId: "run-1",
        collectedAt: `2026-11-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    const disabled = await pruneExpiredData(db, {
      recordRetentionDays: 0,
      noiseRetentionDays: 0,
      eventRetentionDays: 0,
      logRetentionDays: 0,
    }, { now });
    expect(disabled.expiredRecords).toBe(0);
    expect(disabled.hasMore).toBe(false);

    const first = await pruneExpiredData(db, {
      recordRetentionDays: 7,
      noiseRetentionDays: 2,
      eventRetentionDays: 2,
      logRetentionDays: 30,
    }, { now, chunkSize: 3, maxRecords: 5 });
    expect(first.expiredRecords).toBe(5);
    expect(first.hasMore).toBe(true);

    const second = await pruneExpiredData(db, {
      recordRetentionDays: 7,
      noiseRetentionDays: 2,
      eventRetentionDays: 2,
      logRetentionDays: 30,
    }, { now, chunkSize: 3, maxRecords: 5 });
    expect(second.expiredRecords).toBe(5);
    expect(second.hasMore).toBe(true);

    const third = await pruneExpiredData(db, {
      recordRetentionDays: 7,
      noiseRetentionDays: 2,
      eventRetentionDays: 2,
      logRetentionDays: 30,
    }, { now, chunkSize: 3, maxRecords: 5 });
    expect(third.expiredRecords).toBe(1);
    expect(third.hasMore).toBe(false);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it("hideRecordsMatching 分批软删除且正确回报 hasMore，维护接口可手动触发清理", async () => {
    const sqlite = openDatabase();
    const db = asD1(sqlite);
    insertRun(sqlite, { id: "run-1", status: "completed", startedAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:10:00.000Z" });
    for (let i = 0; i < 7; i += 1) {
      insertRecord(sqlite, {
        id: `x-${i}`,
        runId: "run-1",
        source: "x",
        collectedAt: "2026-11-01T00:00:00.000Z",
      });
    }
    insertRecord(sqlite, {
      id: "news-1",
      runId: "run-1",
      source: "google_news",
      collectedAt: "2026-11-01T00:00:00.000Z",
    });

    const p1 = await hideRecordsMatching(db, "deleted_at IS NULL AND source = ?", ["x"], { chunkSize: 2, maxRows: 5 });
    expect(p1).toEqual({ deleted: 5, hasMore: true });
    const p2 = await hideRecordsMatching(db, "deleted_at IS NULL AND source = ?", ["x"], { chunkSize: 2, maxRows: 5 });
    expect(p2).toEqual({ deleted: 2, hasMore: false });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM records WHERE deleted_at IS NULL").get()).toEqual({ n: 1 });

    // 通过 HTTP 维护接口清理过期数据
    const env = {
      ENVIRONMENT: "development",
      EXCEL_FILENAME: "skyeyes.xlsx",
      DB: db,
      EXPORTS: { put: async () => {}, get: async () => null },
    } as unknown as Env;
    const ctx = {
      access: { async getIdentity() { return { email: "dev@example.com" }; } },
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const app = createApp();
    const resp = await app.request("/api/maintenance/prune", { method: "POST" }, env, ctx);
    expect(resp.status).toBe(200);
    const body = await resp.json() as { noiseRecords: number; expiredRecords: number; hasMore: boolean };
    expect(body.noiseRecords).toBe(7);
    expect(body.expiredRecords).toBe(1);
    expect(body.hasMore).toBe(false);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it("每小时 Cron 会顺带清理过期数据", async () => {
    const sqlite = openDatabase();
    const db = asD1(sqlite);
    sqlite.prepare("UPDATE collect_jobs SET schedule_hour = 23 WHERE id = 'default-daily'").run();
    insertRun(sqlite, { id: "run-old", status: "completed", startedAt: "2026-10-01T00:00:00.000Z", finishedAt: "2026-10-01T00:10:00.000Z" });
    insertRecord(sqlite, { id: "expired-1", runId: "run-old", collectedAt: "2026-10-01T00:05:00.000Z" });

    const env = {
      ENVIRONMENT: "development",
      EXCEL_FILENAME: "skyeyes.xlsx",
      DB: db,
      EXPORTS: { put: async () => {}, get: async () => null },
      COLLECT_QUEUE: { send: async () => {} },
    } as unknown as Env;

    await handleScheduled(env, Date.parse("2026-11-20T01:00:00.000Z"));
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it("保留期清理保护自动重试窗口内发信失败的运行记录，超窗后允许清理", async () => {
    const sqlite = openDatabase();
    const db = asD1(sqlite);
    const now = new Date("2026-11-20T10:00:00.000Z");

    // Within 24h auto-retry window: window_end is 8h ago, email_status='failed', email_sent_at IS NULL
    sqlite.prepare(
      `INSERT INTO runs (id, slot_key, trigger, status, window_start, window_end, started_at, deadline_at, finished_at, email_status)
       VALUES ('run-retry-fresh', 'slot:fresh', 'schedule', 'incomplete',
               '2026-11-19T02:00:00.000Z', '2026-11-20T02:00:00.000Z',
               '2026-11-20T02:00:00.000Z', '2026-11-20T03:00:00.000Z', '2026-11-20T03:05:00.000Z', 'failed')`,
    ).run();
    // Outside 24h auto-retry window: window_end is 3 days ago
    sqlite.prepare(
      `INSERT INTO runs (id, slot_key, trigger, status, window_start, window_end, started_at, deadline_at, finished_at, email_status)
       VALUES ('run-retry-stale', 'slot:stale', 'schedule', 'incomplete',
               '2026-11-16T02:00:00.000Z', '2026-11-17T02:00:00.000Z',
               '2026-11-17T02:00:00.000Z', '2026-11-17T03:00:00.000Z', '2026-11-17T03:05:00.000Z', 'failed')`,
    ).run();

    insertRecord(sqlite, { id: "rec-fresh-fail", runId: "run-retry-fresh", collectedAt: "2026-11-18T12:00:00.000Z" });
    insertRecord(sqlite, { id: "rec-stale-fail", runId: "run-retry-stale", collectedAt: "2026-11-17T03:00:00.000Z" });

    await pruneExpiredData(db, {
      recordRetentionDays: 1,
      noiseRetentionDays: 1,
      eventRetentionDays: 2,
      logRetentionDays: 30,
    }, { now });

    const left = (sqlite.prepare("SELECT id FROM records ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    expect(left).toEqual(["rec-fresh-fail"]);
    sqlite.close();
  });
});
