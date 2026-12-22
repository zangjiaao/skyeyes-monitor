import { describe, expect, it, vi } from "vitest";
import type { BatchResume, QueryTarget, SearchDiagnostic, SearchRequest } from "../src/domain/types";
import { planX } from "../src/sources/x-plan";
import { xProvider } from "../src/sources/x";

function request(terms: string[], overrides: Partial<QueryTarget> = {}): SearchRequest {
  return {
    targets: [{ id: "a", name: "Alpha", kind: "keyword", query: terms[0], terms, ...overrides }],
    countryName: "示例",
    window: { start: new Date(1000000), end: new Date(2000000) },
    apiKey: "test-only", fetchImpl: vi.fn(), groupX: true,
  };
}

describe("TwexAPI 检索计划", () => {
  it("按目标分组，保留共现词边界、排除词与时间过滤，等价词序只查一次", () => {
    const req = request(["red star", "star red", "blue sky", "orange sun", "moon"], {
      matchMode: "all_words", excludeTerms: ["ad slot"],
    });
    req.targets.push({ ...req.targets[0], id: "b", terms: ["blue sky"] });
    const groups = planX(req);
    expect(groups.map(g => [g.target.id, g.start, g.end])).toEqual([["a", 0, 4], ["a", 4, 5], ["b", 5, 6]]);
    expect(groups[0].query).toBe('(("red" "star") OR ("blue" "sky") OR ("orange" "sun")) -"ad slot" since_time:1000 until_time:2000 -is:retweet');
  });

  it("组合按 UTF-8 字节数分组，单条过长时不截断", () => {
    const terms = ["甲".repeat(90), "乙".repeat(90), "丙".repeat(160)];
    expect(planX(request(terms)).map(g => g.terms)).toEqual(terms.map(t => [t]));
    expect(planX(request(["a","b","c","d","e","f"])).map(g => g.terms.length)).toEqual([5,1]);
  });

  it("账号、宽松模式和关闭合并时保留逐词检索", () => {
    for (const matchMode of ["any_word", "unfiltered"] as const) {
      expect(planX(request(["red blue", "star moon"], { matchMode }))).toHaveLength(2);
    }
    expect(planX(request(["@alpha", "@beta"], { kind: "handle" })).map(g => g.query.split(" ")[0])).toEqual(["from:alpha", "from:beta"]);
    expect(planX({ ...request(["one", "two"]), groupX: false })).toHaveLength(2);
  });

  it("解析 TwexAPI 的真实字段，按原始结果估算积分，兼容短页和二次过滤", async () => {
    const req = request(["red star", "blue sky"], { matchMode: "all_words", excludeTerms: ["promo"] });
    const events: SearchDiagnostic[] = [];
    const result = await xProvider.search({
      ...req, onDiagnostic: e => { events.push(e); },
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://api.twexapi.io/twitter/advanced_search/page");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-only");
        const input = JSON.parse(String(init?.body));
        expect(input.sortBy).toBe("Latest");
        expect(input.searchTerms).toEqual([planX(req)[0].query]);
        if (input.next_cursor) {
          expect(input.next_cursor).toBe("sensitive-cursor");
          return Response.json({ code: 200, data: [], has_next_page: false });
        }
        return Response.json({ code: 200, data: [
          { tweet_id: "9876543210987654321", text: "short", full_text: "sky is blue", lang: "en",
            created_at: "2026-12-21T00:00:00Z", is_paid_promotion: true,
            user: { screen_name: "one", name: "One", followers_count: 15, created_at: "2020-01-01T00:00:00Z" } },
          { tweet_id: "2", text: "promo blue sky" }, { tweet_id: "3", text: "blue star" },
        ], next_cursor: "sensitive-cursor", has_next_page: true });
      },
    });
    expect(result.calls).toBe(2);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      externalId: "9876543210987654321", matchedTerm: "blue sky", authorName: "One", authorHandle: "one",
      authorFollowers: 15, authorCreatedAt: "2020-01-01T00:00:00.000Z", sourceLang: "en", isAd: true,
      publishedAt: "2026-12-21T00:00:00.000Z",
    });
    expect(events.filter(e => e.event === "result").map(e => e.estimatedCredits)).toEqual([45, 15]);
    expect(JSON.stringify(events)).not.toMatch(/sensitive-cursor|test-only/);
  });

  it("组合翻页到上限后拆分，跨队列唤醒不会跳过冷门词或复用组合游标", async () => {
    const req = request(["popular", "quiet"]);
    let resume: BatchResume | undefined;
    const sent: string[] = [];
    const run = async () => xProvider.search({
      ...req, resume, maxPages: 1,
      fetchImpl: async (_, init) => {
        const { searchTerms: [query], next_cursor } = JSON.parse(String(init?.body));
        expect(next_cursor).toBeUndefined();
        sent.push(query);
        return Response.json({ data: [{ tweet_id: "1", text: "popular" }], has_next_page: true, next_cursor: "more" });
      },
      onPage: async page => { resume = page.resume; throw new Error("deferred"); },
    });
    for (let i = 0; i < 3; i++) await expect(run()).rejects.toThrow("deferred");
    expect((await run()).calls).toBe(0);
    expect(sent.map(q => q.split(" since_time")[0])).toEqual(['("popular" OR "quiet")', '"popular"', '"quiet"']);
  });

  it("组合首页只有一个词命中时，空页重试后仍能收录后一页的另一个词", async () => {
    const cursors: (string | undefined)[] = [];
    const result = await xProvider.search({
      ...request(["popular", "quiet"]),
      fetchImpl: async (_, init) => {
        cursors.push(JSON.parse(String(init?.body)).next_cursor);
        if (cursors.length === 1) return Response.json({
          data: [1,2,3].map(i => ({ tweet_id: String(i), text: "popular" })), has_next_page: true, next_cursor: "page2",
        });
        if (cursors.length === 2) return Response.json({ data: [], has_next_page: true, next_cursor: "skip" });
        return Response.json({ data: [{ tweet_id: "4", text: "quiet" }], has_next_page: false });
      },
    });
    expect(cursors).toEqual([undefined, "page2", "page2"]);
    expect(result.records.map(r => r.matchedTerm)).toEqual(["popular", "popular", "popular", "quiet"]);
  });

  it("不能把 HTTP 200 包装的失败当成空结果，也不输出上游错误正文", async () => {
    const req = request(["alpha"]);
    for (const response of [Response.json({ code: 500, data: [] }), Response.json({ data: [{}] }), Response.json({}), new Response("test-only", { status: 401 })]) {
      const checkpoint = vi.fn();
      await expect(xProvider.search({ ...req, fetchImpl: async () => response, onPage: checkpoint })).rejects.toThrow(/^TwexAPI (搜索响应异常|HTTP 401)$/);
      expect(checkpoint).not.toHaveBeenCalled();
    }
  });
});
