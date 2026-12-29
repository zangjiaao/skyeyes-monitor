import { afterEach, describe, expect, it, vi } from "vitest";
import { callDeepseek } from "../src/ai/interpret";
import { parseSettings, validateSettingsPatch } from "../src/config/settings";
import { scoreRelevance } from "../src/domain/relevance";
import type { QueryTarget } from "../src/domain/types";
import { processBatch } from "../src/pipeline/run";
import {
  beginSourceFetch,
  interpretReservation,
  SubrequestBudget,
  SubrequestBudgetError,
  SUBREQUEST_BUDGET_DEFAULT,
} from "../src/pipeline/subrequest-budget";
import { gdeltProvider } from "../src/sources/gdelt";
import { googleNewsProvider } from "../src/sources/google-news";
import { xProvider } from "../src/sources/x";
import { asD1, openDatabase } from "./helpers/d1";

const target: QueryTarget = {
  id: "t1",
  kind: "keyword",
  name: "信号",
  query: "alpha signal",
  terms: ["alpha signal", "b".repeat(430)],
  excludeTerms: [],
};

describe("子请求预算", () => {
  it("默认 40，合法范围是 6 到 45", () => {
    expect(parseSettings({}).subrequestBudget).toBe(SUBREQUEST_BUDGET_DEFAULT);
    expect(validateSettingsPatch({ subrequest_budget: "32" }).subrequest_budget).toBe("32");
    expect(validateSettingsPatch({ subrequest_budget: "" }).subrequest_budget).toBe("40");
    expect(() => validateSettingsPatch({ subrequest_budget: "5" })).toThrow(/6 到 45/);
    expect(() => validateSettingsPatch({ subrequest_budget: "50" })).toThrow(/6 到 45/);
    expect(new SubrequestBudget(3).limit).toBe(6);
    expect(new SubrequestBudget(80).limit).toBe(45);
  });

  it("留不下一条完整解读时不发起下一次抓取，也不把次数记上去", () => {
    const budget = new SubrequestBudget(8);
    budget.charge(4);
    expect(() => beginSourceFetch(budget, 5)).toThrow(SubrequestBudgetError);
    expect(budget.used).toBe(4);
    beginSourceFetch(budget, 0);
    expect(budget.used).toBe(5);
    const settings = parseSettings({
      ai_enabled: "1",
      ai_provider: "deepseek",
      translation_enabled: "1",
      relevance_enabled: "1",
    });
    expect(interpretReservation(settings, true)).toBe(5);
    expect(interpretReservation(parseSettings({
      ai_provider: "workers",
      translation_enabled: "1",
      relevance_enabled: "1",
    }), false)).toBe(3);
    expect(interpretReservation(parseSettings({
      ai_enabled: "0",
      translation_enabled: "0",
      relevance_enabled: "0",
    }), true)).toBe(0);
  });

  it("DeepSeek 和相关度评分在预算用尽时不会发出请求", async () => {
    let fetches = 0;
    await expect(callDeepseek({
      apiKey: "test-key",
      model: "deepseek-chat",
      text: "alpha signal coverage continues across the region",
      targetName: "信号",
      terms: ["alpha signal"],
      description: "",
      charge: () => {
        throw new SubrequestBudgetError();
      },
      fetchImpl: async () => {
        fetches += 1;
        return Response.json({});
      },
    })).rejects.toBeInstanceOf(SubrequestBudgetError);
    expect(fetches).toBe(0);

    let runs = 0;
    await expect(scoreRelevance({
      async run() {
        runs += 1;
        return { response: "80" };
      },
    } as unknown as Ai, "alpha signal coverage continues", "信号", () => {
      throw new SubrequestBudgetError();
    })).rejects.toBeInstanceOf(SubrequestBudgetError);
    expect(runs).toBe(0);
  });

  it("三个来源都在下一次外呼前停住", async () => {
    const window = {
      start: new Date("2026-10-13T00:00:00.000Z"),
      end: new Date("2026-10-14T00:00:00.000Z"),
    };
    const stopOnSecond = () => {
      let gates = 0;
      let fetches = 0;
      return {
        get fetches() {
          return fetches;
        },
        beforeRequest: async () => {
          gates += 1;
          if (gates === 2) throw new SubrequestBudgetError();
        },
        fetchImpl: async () => {
          fetches += 1;
          return Response.json({ articles: [], data: [], has_next_page: true, next_cursor: "p2" });
        },
      };
    };

    const gdelt = stopOnSecond();
    await expect(gdeltProvider.search({
      targets: [target],
      window,
      countryName: "示例",
      beforeRequest: gdelt.beforeRequest,
      fetchImpl: gdelt.fetchImpl,
    })).rejects.toBeInstanceOf(SubrequestBudgetError);
    expect(gdelt.fetches).toBe(1);

    const news = stopOnSecond();
    await expect(googleNewsProvider.search({
      targets: [{ ...target, terms: ["alpha signal"] }],
      window,
      countryName: "示例",
      googleNewsEditions: "en-US,zh-CN",
      beforeRequest: news.beforeRequest,
      fetchImpl: async () => {
        news.fetchImpl();
        return new Response(`<?xml version="1.0"?><rss><channel><item>
          <title>alpha signal bulletin covers the northern corridor today</title>
          <link>https://news.example/only</link>
          <pubDate>Tue, 13 Oct 2026 12:00:00 GMT</pubDate>
          <description>alpha signal bulletin covers the northern corridor today</description>
        </item></channel></rss>`);
      },
    })).rejects.toBeInstanceOf(SubrequestBudgetError);
    expect(news.fetches).toBe(1);

    const x = stopOnSecond();
    await expect(xProvider.search({
      targets: [{ ...target, terms: ["alpha signal"] }],
      window,
      countryName: "示例",
      apiKey: "test-key",
      maxPages: 3,
      beforeRequest: x.beforeRequest,
      fetchImpl: x.fetchImpl,
    })).rejects.toBeInstanceOf(SubrequestBudgetError);
    expect(x.fetches).toBe(1);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Google News 开启 drop_low_relevance 且单页超出子请求预算时，按未处理尾部续跑而不会死循环重复打分", async () => {
    const sqlite = openDatabase();
    const now = "2026-10-14T02:00:00.000Z";
    for (const [key, value] of [
      ["ai_enabled", "1"],
      ["ai_provider", "deepseek"],
      ["translation_enabled", "0"],
      ["relevance_enabled", "1"],
      ["drop_low_relevance", "1"],
      ["subrequest_budget", "8"],
      ["google_news_editions", "en-US"],
      ["google_news_min_interval_sec", "0"],
    ]) {
      sqlite.prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(key, value);
    }
    sqlite.prepare(
      "INSERT INTO countries (id, name, code, enabled, delivery, created_at) VALUES ('c1', '测试分组', 'c1', 1, 'email', ?)",
    ).run(now);
    sqlite.prepare(
      `INSERT INTO targets (id, country_id, kind, name, query, terms, match_mode, enabled, created_at)
       VALUES ('t1', 'c1', 'keyword', '测试目标', 'cyberattack', 'cyberattack', 'phrase', 1, ?)`,
    ).run(now);
    sqlite.prepare(
      `INSERT INTO runs (id, slot_key, trigger, status, window_start, window_end, started_at, deadline_at)
       VALUES ('run-gn', 'slot-gn', 'schedule', 'running', '2026-10-13T02:00:00.000Z', '2026-10-14T02:00:00.000Z', ?, '2026-10-14T05:00:00.000Z')`,
    ).run(now);
    sqlite.prepare(
      `INSERT INTO batches (id, run_id, country_id, source, batch_index, target_ids, status, created_at)
       VALUES ('batch-gn', 'run-gn', '', 'google_news', 0, '["t1"]', 'queued', ?)`,
    ).run(now);

    const rssItemsXml = Array.from({ length: 8 }, (_, idx) => `
      <item>
        <title>cyberattack bulletin number ${idx} covering regional infrastructure</title>
        <link>https://news.example/article-${idx}</link>
        <pubDate>Tue, 13 Oct 2026 12:0${idx}:00 GMT</pubDate>
        <description>cyberattack bulletin number ${idx} covering regional infrastructure</description>
      </item>
    `).join("\n");
    const rssXml = `<?xml version="1.0"?><rss><channel>${rssItemsXml}</channel></rss>`;

    let rssFetches = 0;
    const scoredTexts: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://news.google.com/rss/search")) {
        rssFetches += 1;
        return new Response(rssXml, { status: 200, headers: { "content-type": "application/xml" } });
      }
      if (url.includes("deepseek")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ content?: string }> };
        const prompt = body.messages?.map((m) => m.content ?? "").join("\n") ?? "";
        const match = prompt.match(/bulletin number (\d+)/);
        const idx = match ? Number(match[1]) : -1;
        scoredTexts.push(`item-${idx}`);
        const relevant = idx === 7;
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                relevant,
                score: relevant ? 90 : 10,
                translation: `译文 ${idx}`,
                summary: relevant ? "重要事件" : "不相关",
                reason: relevant ? "命中" : "无关",
                event_type: "security",
                mentions: "",
              }),
            },
          }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const env = {
      ENVIRONMENT: "development",
      EXCEL_FILENAME: "skyeyes.xlsx",
      DEEPSEEK_API_KEY: "ds-test-key",
      DB: asD1(sqlite),
      COLLECT_QUEUE: { async send() {}, async sendBatch() {} },
    } as unknown as Env;

    let invocations = 0;
    while (invocations < 12) {
      const row = sqlite.prepare("SELECT status FROM batches WHERE id = 'batch-gn'").get() as { status: string };
      if (row.status === "done" || row.status === "failed") break;
      invocations += 1;
      await processBatch(env, "run-gn", "batch-gn");
    }

    const finalBatch = sqlite.prepare("SELECT status, items_fetched, items_added, defer_count FROM batches WHERE id = 'batch-gn'").get() as {
      status: string;
      items_fetched: number;
      items_added: number;
      defer_count: number;
    };
    expect(finalBatch.status).toBe("done");
    expect(finalBatch.items_fetched).toBe(8);
    expect(finalBatch.items_added).toBe(1);
    expect(rssFetches).toBe(1);
    expect(scoredTexts).toHaveLength(8);
    expect(new Set(scoredTexts).size).toBe(8);
    sqlite.close();
  });
});
