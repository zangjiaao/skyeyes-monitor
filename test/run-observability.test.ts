import { afterEach, describe, expect, it, vi } from "vitest";
import {
  batchActivity,
  effectiveBatchQueriesDone,
  parseResumeSummary,
  runCollectionTiming,
  runStallReason,
} from "../src/monitoring/run-view";
import { queryCount } from "../src/pipeline/query-plan";
import { recordRunEvent } from "../src/pipeline/events";
import { processBatch, startRun } from "../src/pipeline/run";
import { createApp } from "../src/http/app";
import { asD1, openDatabase } from "./helpers/d1";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });
const now = new Date("2026-11-05T10:00:00Z");
const batch = { status: "queued", created_at: "2026-11-05T08:00:00Z", enqueued_at: "2026-11-05T08:00:01Z" };

describe("等待和卡住原因", () => {
  it("正常延后不算卡住，刚到续跑时间也不会立即报卡住", () => {
    expect(batchActivity({ ...batch, next_wake_at: "2026-11-05T10:10:00Z" }, "running", now))
      .toMatchObject({ label: "按计划等待续跑", stuckReason: null });
    expect(batchActivity({ ...batch, next_wake_at: "2026-11-05T09:59:59Z" }, "running", now).stuckReason).toBeNull();
    expect(batchActivity({ ...batch, next_wake_at: "2026-11-05T09:40:00Z" }, "running", now).stuckReason).toContain("续跑时间已过");
  });
  it("区分请求、AI 处理、租约过期和已结束任务", () => {
    const running = { ...batch, status: "running", lease_expires_at: "2026-11-05T10:10:00Z" };
    expect(batchActivity({ ...running, phase: "fetching" }, "running", now).label).toBe("查询上游接口");
    expect(batchActivity({ ...running, phase: "processing" }, "running", now).label).toBe("处理翻译、评分和入库");
    expect(batchActivity({ ...running, lease_expires_at: "2026-11-05T09:59:00Z" }, "running", now).stuckReason).toContain("租约已过期");
    expect(batchActivity(batch, "incomplete", now).stuckReason).toBeNull();
    expect(runStallReason({ status: "finalizing", started_at: "2026-11-05T08:00:00Z", deadline_at: "2026-11-05T11:00:00Z", finalize_enqueued_at: "2026-11-05T09:00:00Z" }, now)).toContain("收尾");
    expect(runStallReason({ status: "running", started_at: "2026-11-05T08:00:00Z", deadline_at: "2026-11-05T09:00:00Z" }, now)).toContain("保险检查");
  });
  it("计算各来源的真实检索条件总数", () => {
    const targets = [{ id: "t", name: "Relations", query: "Taiwan Japan", terms: ["Taiwan Japan", "Taiwan Pakistan"], kind: "keyword" as const }];
    expect(queryCount("x", targets, "en-US,zh-CN")).toBe(2);
    expect(queryCount("google_news", targets, "en-US,zh-CN")).toBe(4);
    expect(queryCount("gdelt", targets, "en-US,zh-CN")).toBe(1);
    expect(queryCount("gdelt", targets.map((target) => ({ ...target, matchMode: "all_words" as const })), "en-US")).toBe(2);
  });
});

function harness() {
  const sqlite = openDatabase();
  const sent: Array<{ type: string; runId: string; batchId?: string }> = [];
  const db = asD1(sqlite);
  const env = {
    ENVIRONMENT: "development", DB: db, TWEXAPI_KEY: "not-in-event-log",
    COLLECT_QUEUE: {
      async send(body: typeof sent[number]) { sent.push(body); },
      async sendBatch(messages: Iterable<{ body: typeof sent[number] }>) { for (const message of messages) sent.push(message.body); },
    },
  } as unknown as Env;
  const ctx = { access: { async getIdentity() { return { email: "dev@example.com" }; } }, waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { sqlite, db, env, ctx, sent, app: createApp() };
}
async function start(h: ReturnType<typeof harness>) {
  return startRun(h.env, { trigger: "manual", now, slotKey: "", countryIds: ["country_demo_beta"],
    windowStart: new Date("2026-11-04T10:00:00Z"), windowEnd: now });
}

describe("任务执行记录", () => {
  it("采集事件在 DB 留存，详情展示快照、真实进度、返回量及过滤原因", async () => {
    const h = harness();
    for (const [key, value] of Object.entries({ google_news_enabled: "0", ai_enabled: "0", translation_enabled: "0", relevance_enabled: "0" })) {
      h.sqlite.prepare("INSERT OR REPLACE INTO settings VALUES (?, ?)").run(key, value);
    }
    globalThis.fetch = async () => Response.json({ data: [
      { id: "short", text: "示例关键词乙", createdAt: "2026-11-05T09:00:00Z" },
    ], has_next_page: false });
    const result = await start(h);
    const queued = h.sent.find((message) => message.type === "batch")!;
    await processBatch(h.env, result.runId, queued.batchId!);
    const response = await h.app.request(`/api/runs/${result.runId}`, {}, h.env, h.ctx);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.run.scope.countries).toEqual([{ id: "country_demo_beta", name: "示例国家乙" }]);
    expect(body.run.progress).toMatchObject({ queriesDone: 1, queriesTotal: 1, received: 1, fetched: 1, filtered: 1 });
    expect(body.run.progress.estimatedCredits).toBe(15);
    expect(body.batches[0]).not.toHaveProperty("resume_json");
    expect(body.batches[0].activity.label).toBe("已完成");
    const events = await (await h.app.request(`/api/runs/${result.runId}/events`, {}, h.env, h.ctx)).json() as any;
    expect(events.events.map((event: any) => event.type)).toContain("source query request");
    expect(events.events.find((event: any) => event.type === "source page stored").details.reasons).toEqual({ "rule:short": 1 });
    expect(JSON.stringify(events)).not.toContain("not-in-event-log");
    h.sqlite.prepare("UPDATE countries SET name = 'Renamed' WHERE id = 'country_demo_beta'").run();
    const again = await (await h.app.request(`/api/runs/${result.runId}`, {}, h.env, h.ctx)).json() as any;
    expect(again.run.scope.countries[0].name).toBe("示例国家乙");
    h.sqlite.close();
  });

  it("分页游标严格属于当前任务，筛选及计数正确", async () => {
    const h = harness();
    const result = await start(h);
    const row = h.sqlite.prepare("SELECT id FROM batches WHERE run_id = ? LIMIT 1").get(result.runId)!;
    for (let index = 0; index < 60; index += 1) await recordRunEvent(h.db, { runId: result.runId, batchId: String(row.id), type: "source query response", details: { status: 200, page: index } });
    const first = await (await h.app.request(`/api/runs/${result.runId}/events`, {}, h.env, h.ctx)).json() as any;
    expect(first.events).toHaveLength(50);
    expect(first.nextBefore).toBeGreaterThan(0);
    const second = await (await h.app.request(`/api/runs/${result.runId}/events?before=${first.nextBefore}`, {}, h.env, h.ctx)).json() as any;
    expect(second.events).toHaveLength(11); // 60 responses plus run-started
    expect(second.nextBefore).toBeNull();
    expect(new Set([...first.events, ...second.events].map((event: any) => event.id)).size).toBe(61);
    expect((await h.app.request(`/api/runs/${result.runId}/events?before=oops`, {}, h.env, h.ctx)).status).toBe(400);
    expect((await h.app.request('/api/runs/missing/events', {}, h.env, h.ctx)).status).toBe(404);
    const active = await (await h.app.request('/api/runs?status=active', {}, h.env, h.ctx)).json() as any;
    expect(active.total).toBe(1);
    expect(active.runs[0].id).toBe(result.runId);
    expect((await h.app.request('/api/runs?page=0', {}, h.env, h.ctx)).status).toBe(400);
    h.sqlite.close();
  });

  it("详情中区分实际入库、AI 异常与任务完成", async () => {
    const h = harness();
    const result = await start(h);
    h.sqlite.prepare("UPDATE runs SET status = 'completed', relevance_failed = 1 WHERE id = ?").run(result.runId);
    h.sqlite.prepare(`INSERT INTO records (id, dedupe_key, source, url, country_id, country_name, matched_target,
      original_text, published_at, collected_at, run_id, translation_status, translation_error, relevance_error)
      VALUES ('record', 'unique', 'x', 'https://example.com', 'country_demo_beta', '示例国家乙', 'target', 'text',
        '2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z', ?, 'translation_failed', 'translation unavailable', 'score unavailable')`).run(result.runId);
    const detail = await (await h.app.request(`/api/runs/${result.runId}`, {}, h.env, h.ctx)).json() as any;
    expect(detail.records).toMatchObject({ stored: 1, translationFailed: 1, relevanceFailed: 1 });
    expect(detail.issues[0]).toMatchObject({ translation_error: "translation unavailable", relevance_error: "score unavailable" });
    const attention = await (await h.app.request('/api/runs?status=attention', {}, h.env, h.ctx)).json() as any;
    expect(attention.total).toBe(1);
    h.sqlite.prepare("UPDATE runs SET relevance_failed = 0 WHERE id = ?").run(result.runId);
    const translationOnly = await (await h.app.request('/api/runs?status=attention', {}, h.env, h.ctx)).json() as any;
    expect(translationOnly.total).toBe(1);
    expect(translationOnly.runs[0].translation_failed).toBe(1);
    h.sqlite.close();
  });

  it("总览不把未来续跑算卡住，也不会漏掉较早开始的执行中任务", async () => {
    const h = harness();
    const result = await start(h);
    const stale = new Date(Date.now() - 3600000).toISOString();
    const future = new Date(Date.now() + 3600000).toISOString();
    h.sqlite.prepare("UPDATE batches SET created_at = ?, enqueued_at = ?, next_wake_at = ? WHERE run_id = ?")
      .run(stale, stale, future, result.runId);
    let response = await (await h.app.request('/api/status', {}, h.env, h.ctx)).json() as any;
    expect(response.stuckBatches).toBe(0);
    h.sqlite.prepare("UPDATE batches SET next_wake_at = NULL, enqueued_at = ? WHERE source = 'x' AND run_id = ?")
      .run(`claim:${stale}:test`, result.runId);
    for (let index = 0; index < 35; index += 1) {
      h.sqlite.prepare(`INSERT INTO runs (id, slot_key, trigger, status, window_start, window_end, started_at, deadline_at)
        VALUES (?, ?, 'manual', 'completed', ?, ?, ?, ?)`).run(`later-${index}`, `later-${index}`, future, future, future, future);
    }
    response = await (await h.app.request('/api/status', {}, h.env, h.ctx)).json() as any;
    expect(response.stuckBatches).toBe(1);
    expect(response.runs[0].id).toBe(result.runId);
    h.sqlite.close();
  });

  it("诊断存储失败不会让采集中断", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = harness();
    const db = { prepare: h.db.prepare.bind(h.db), batch: async () => { throw new Error("diagnostic storage unavailable"); } } as unknown as D1Database;
    await expect(recordRunEvent(db, { runId: "any", type: "run started" })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    h.sqlite.close();
  });

  it("真实进度修正搁置/待续任务不虚报 100%，真实采集耗时不受邮件重发拉长", () => {
    expect(effectiveBatchQueriesDone({ status: "done", queries_done: 100, queries_total: 2000, resume_json: null })).toBe(2000);
    expect(effectiveBatchQueriesDone({ status: "failed", queries_done: 1000, queries_total: 2000, resume_json: JSON.stringify({ source: "x", step: 1000 }) })).toBe(1000);
    // Parked step case: queries_done hit 3324, but 1 parked step remains
    expect(effectiveBatchQueriesDone({
      status: "running",
      queries_done: 3324,
      queries_total: 3324,
      resume_json: JSON.stringify({ source: "google_news", step: 1426, parkedSteps: [1426] }),
    })).toBe(3323);
    // Draining pendingPage after last parked step popped: still running, must not show 100%
    expect(effectiveBatchQueriesDone({
      status: "running",
      queries_done: 3324,
      queries_total: 3324,
      resume_json: JSON.stringify({ source: "google_news", step: 1426, pendingPage: { records: [{ id: 1 }, { id: 2 }], next: { source: "google_news", step: 3324 } } }),
    })).toBe(3323);
    expect(parseResumeSummary(JSON.stringify({
      source: "google_news",
      step: 1426,
      parkedSteps: [1426],
      pendingPage: { records: [{ a: 1 }, { a: 2 }, { a: 3 }], next: { source: "google_news", step: 3324 } },
    }))).toEqual({ step: 1426, parkedCount: 1, pendingItems: 3 });

    // Email retried 3 days later pushed run.finished_at to +77h, but batches finished in 7h
    const timing = runCollectionTiming(
      { status: "incomplete", started_at: "2026-12-26T02:00:00Z", finished_at: "2026-12-29T07:00:00Z" },
      [
        { status: "done", created_at: "2026-12-26T02:00:00Z", finished_at: "2026-12-26T09:00:00Z" },
        { status: "failed", created_at: "2026-12-26T02:00:00Z", finished_at: "2026-12-26T08:30:00Z" },
      ],
      new Date("2026-12-29T08:00:00Z"),
    );
    expect(timing).toEqual({
      collectionEndedAt: "2026-12-26T09:00:00.000Z",
      collectionDurationSec: 7 * 3600,
    });
  });

  it("任务列表与详情返回真实采集耗时、限流统计、最近重试错误、问题摘要，并支持按来源筛选日志", async () => {
    const h = harness();
    const runId = "run-diag-1";
    h.sqlite.prepare(
      `INSERT INTO runs (
        id, slot_key, trigger, status, window_start, window_end, started_at, deadline_at, finished_at,
        email_status, email_error, relevance_failed
      ) VALUES (?, 'slot-diag', 'schedule', 'incomplete',
        '2026-12-27T02:00:00.000Z', '2026-12-28T02:00:00.000Z',
        '2026-12-28T02:00:00.000Z', '2026-12-28T03:00:00.000Z', '2026-12-29T07:00:00.000Z',
        'failed', 'Text length must not exceed 32767 characters', 2)`,
    ).run(runId);
    h.sqlite.prepare(
      `INSERT INTO batches (
        id, run_id, country_id, source, batch_index, target_ids, status, created_at, finished_at,
        error, defer_count, defer_wait_sec, queries_done, queries_total, resume_json, current_query_json
      ) VALUES
        ('b-x', ?, '', 'x', 0, '[]', 'failed', '2026-12-28T02:00:00.000Z', '2026-12-28T05:00:00.000Z',
         '超过重试次数', 33, 600, 617, 1662, '{"source":"x","step":617}', '{"step":617,"terms":["Aral Sea"]}'),
        ('b-gn', ?, '', 'google_news', 1, '[]', 'done', '2026-12-28T02:00:00.000Z', '2026-12-28T09:00:00.000Z',
         NULL, 120, 3600, 3324, 3324, NULL, NULL)`,
    ).run(runId, runId);
    h.sqlite.prepare(
      `INSERT INTO run_events (run_id, batch_id, source, type, details_json, created_at) VALUES
        (?, 'b-x', 'x', 'batch retry', '{"error":"TwexAPI HTTP 403"}', '2026-12-28T04:55:00.000Z'),
        (?, 'b-gn', 'google_news', 'batch done', '{}', '2026-12-28T09:00:00.000Z'),
        (?, NULL, NULL, 'run finalized', '{"reason":"complete"}', '2026-12-28T09:00:05.000Z')`,
    ).run(runId, runId, runId);
    h.sqlite.prepare(
      `INSERT INTO rate_events (id, source, status, delay_seconds, recorded_at) VALUES
        ('re-1', 'x', 503, 20, '2026-12-28T03:00:00.000Z'),
        ('re-2', 'x', 503, 40, '2026-12-28T03:05:00.000Z'),
        ('re-3', 'google_news', 429, 90, '2026-12-28T06:00:00.000Z')`,
    ).run();
    h.sqlite.prepare(
      `INSERT INTO email_log (id, run_id, kind, recipients, subject, status, error, attachment_mode, created_at) VALUES
        ('em-1', ?, 'daily', '', 'SkyEyes', 'failed', 'Text length must not exceed 32767 characters', 'none', '2026-12-28T09:00:10.000Z'),
        ('em-2', ?, 'daily', '', 'SkyEyes', 'failed', 'Text length must not exceed 32767 characters', 'none', '2026-12-28T10:00:10.000Z')`,
    ).run(runId, runId);

    const listResp = await (await h.app.request("/api/runs?page=1&status=all", {}, h.env, h.ctx)).json() as any;
    const listed = listResp.runs[0];
    expect(listed.collection_duration_sec).toBe(7 * 3600);
    expect(listed.email_failed_count).toBe(2);
    expect(listed.progress.queriesDone).toBe(617 + 3324);
    expect(listed.progress.queriesTotal).toBe(1662 + 3324);
    expect(listed.issue_summary).toContain("TwexAPI HTTP 403");
    expect(listed.issue_summary).toContain("邮件失败");
    expect(listed.issue_summary).toContain("×2");

    const detailResp = await (await h.app.request(`/api/runs/${runId}`, {}, h.env, h.ctx)).json() as any;
    const xBatch = detailResp.batches.find((item: any) => item.source === "x");
    const gnBatch = detailResp.batches.find((item: any) => item.source === "google_news");
    expect(xBatch.effective_queries_done).toBe(617);
    expect(xBatch.duration_sec).toBe(3 * 3600);
    expect(xBatch.last_retry_error).toBe("TwexAPI HTTP 403");
    expect(xBatch.rate_limits).toEqual([{ status: 503, count: 2, delaySec: 60 }]);
    expect(xBatch.diagnostic).toContain("TwexAPI HTTP 403");
    expect(xBatch.diagnostic).toContain('step 617 "Aral Sea"');
    expect(gnBatch.duration_sec).toBe(7 * 3600);
    expect(gnBatch.defer_wait_sec).toBe(3600);
    expect(gnBatch.rate_limits).toEqual([{ status: 429, count: 1, delaySec: 90 }]);

    const xEvents = await (await h.app.request(`/api/runs/${runId}/events?source=x`, {}, h.env, h.ctx)).json() as any;
    expect(xEvents.events.map((e: any) => e.type)).toEqual(["batch retry"]);
    const runEvents = await (await h.app.request(`/api/runs/${runId}/events?source=run`, {}, h.env, h.ctx)).json() as any;
    expect(runEvents.events.map((e: any) => e.type)).toEqual(["run finalized"]);
    h.sqlite.prepare(
      `INSERT INTO run_events (run_id, batch_id, source, type, details_json, created_at) VALUES
        (?, 'b-x', 'x', 'source query request', '{}', '2026-12-28T04:55:01.000Z'),
        (?, 'b-x', 'x', 'source query response', '{"status":503}', '2026-12-28T04:55:02.000Z')`,
    ).run(runId, runId);
    const keyEvents = await (await h.app.request(`/api/runs/${runId}/events?level=key`, {}, h.env, h.ctx)).json() as any;
    expect(keyEvents.events.map((e: any) => e.type)).not.toContain("source query request");
    expect(keyEvents.events.map((e: any) => e.type)).not.toContain("source query response");
    expect(keyEvents.events.map((e: any) => e.type)).toContain("batch retry");
    expect((await h.app.request(`/api/runs/${runId}/events?source=bad`, {}, h.env, h.ctx)).status).toBe(400);
    expect((await h.app.request(`/api/runs/${runId}/events?level=bad`, {}, h.env, h.ctx)).status).toBe(400);
    h.sqlite.close();
  });
});
