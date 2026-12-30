import { describe, expect, it, vi } from "vitest";
import { parseSettings, validateSettingsPatch } from "../src/config/settings";
import type { QueryTarget, SearchDiagnostic, SearchRequest } from "../src/domain/types";
import { RateLimitError, xProvider } from "../src/sources/x";
import { buildApifyBody, buildApifyEndpoint } from "../src/sources/x-apify";

function req(terms: string[], overrides: Partial<SearchRequest> = {}, targetOverrides: Partial<QueryTarget> = {}): SearchRequest {
  return {
    targets: [{ id: "t1", name: "Target", kind: "keyword", query: terms[0], terms, ...targetOverrides }],
    countryName: "示例分组",
    window: { start: new Date(1000000), end: new Date(2000000) },
    apiKey: "apify-test-token",
    xProvider: "apify",
    apifyActor: "danek/twitter-scraper",
    apifyMaxPosts: 25,
    groupX: true,
    fetchImpl: vi.fn(),
    sleepImpl: async () => {},
    ...overrides,
  };
}

describe("Apify X 接口适配", () => {
  it("配置解析与校验支持 x_provider、apify_actor 和 apify_max_posts", () => {
    const defaults = parseSettings({});
    expect(defaults.xProvider).toBe("twexapi");
    expect(defaults.apifyActor).toBe("danek/twitter-scraper");
    expect(defaults.apifyMaxPosts).toBe(50);

    expect(validateSettingsPatch({
      x_provider: "apify",
      apify_actor: "apidojo~twitter-scraper-lite",
      apify_max_posts: "80",
    })).toEqual({
      x_provider: "apify",
      apify_actor: "apidojo/twitter-scraper-lite",
      apify_max_posts: "80",
    });

    expect(() => validateSettingsPatch({ x_provider: "other" })).toThrow(/twexapi 或 apify/);
    expect(() => validateSettingsPatch({ apify_actor: "bad actor" })).toThrow(/owner\/name/);
    expect(() => validateSettingsPatch({ apify_max_posts: "300" })).toThrow(/5 到 200/);
  });

  it("构造 danek 与 apidojo 的请求端点和入参，并将 -is:retweet 转为网页搜索语法 -filter:retweets", () => {
    expect(buildApifyEndpoint("danek/twitter-scraper").toString()).toContain("/acts/danek~twitter-scraper/run-sync-get-dataset-items?timeout=45");
    expect(buildApifyBody("danek/twitter-scraper", '"Khorgos" since_time:1 until_time:2 -is:retweet', 30)).toEqual({
      query: '"Khorgos" since_time:1 until_time:2 -filter:retweets',
      search_type: "Latest",
      max_posts: 30,
    });
    expect(buildApifyBody("apidojo/twitter-scraper-lite", '"Khorgos" -is:retweet', 30)).toEqual({
      searchTerms: ['"Khorgos" -filter:retweets'],
      sort: "Latest",
      maxItems: 30,
      includeSearchTerms: true,
    });
  });

  it("danek/twitter-scraper 正常解析推文与作者信息、完成归属并标记覆盖", async () => {
    const complete = vi.fn();
    const result = await xProvider.search(req(["Khorgos", "Alashankou"], {
      xCoverage: { start: async () => 1000000, complete },
      fetchImpl: async (url, init) => {
        expect(String(url)).toContain("danek~twitter-scraper/run-sync-get-dataset-items");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer apify-test-token");
        const body = JSON.parse(String(init?.body)) as { query: string; search_type: string; max_posts: number };
        expect(body.search_type).toBe("Latest");
        expect(body.max_posts).toBe(25);
        expect(body.query).toContain('"Khorgos"');
        expect(body.query).toContain('"Alashankou"');
        return Response.json([
          {
            type: "tweet",
            tweet_id: "2135246456789389689",
            screen_name: "eautoexport",
            created_at: "Tue Dec 22 05:30:00 +0000 2026",
            text: "FOB Khorgos export update today",
            lang: "en",
            user_info: {
              screen_name: "eautoexport",
              name: "Beijing E-Auto",
              created_at: "Mon Aug 28 09:45:53 +0000 2023",
              followers_count: 30,
            },
          },
          {
            type: "tweet",
            tweet_id: "999",
            screen_name: "noise",
            created_at: "Tue Dec 22 05:31:00 +0000 2026",
            text: "completely unrelated post",
            lang: "en",
          },
        ]);
      },
    }));

    expect(result.calls).toBe(1);
    expect(result.filtered).toBe(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      externalId: "2135246456789389689",
      url: "https://x.com/eautoexport/status/2135246456789389689",
      matchedTerm: "Khorgos",
      authorHandle: "eautoexport",
      authorName: "Beijing E-Auto",
      authorFollowers: 30,
      authorCreatedAt: "2023-08-28T09:45:53.000Z",
      publishedAt: "2026-12-22T05:30:00.000Z",
      sourceLang: "en",
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("apidojo/twitter-scraper-lite 正常解析 fullText 和 author 并跳过 noResults 占位项", async () => {
    const result = await xProvider.search(req(["Khorgos"], {
      apifyActor: "apidojo/twitter-scraper-lite",
      fetchImpl: async (url, init) => {
        expect(String(url)).toContain("apidojo~twitter-scraper-lite/run-sync-get-dataset-items");
        const body = JSON.parse(String(init?.body)) as { searchTerms: string[]; maxItems: number };
        expect(body.searchTerms).toHaveLength(1);
        expect(body.maxItems).toBe(25);
        return Response.json([
          { noResults: true },
          {
            id: "12345",
            url: "https://x.com/alice/status/12345",
            fullText: "Breaking news from Khorgos border crossing",
            createdAt: "Tue Dec 22 05:30:00 +0000 2026",
            lang: "en",
            author: { userName: "alice", name: "Alice", followers: 1200 },
          },
        ]);
      },
    }));
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      externalId: "12345",
      authorHandle: "alice",
      authorName: "Alice",
      authorFollowers: 1200,
    });
  });

  it("503/408 重试后跳过当前词继续推进，402 立即报错，429 抛出 RateLimitError", async () => {
    const skipped: SearchDiagnostic[] = [];
    const complete = vi.fn();
    let flakyHits = 0;
    const result = await xProvider.search(req(["flaky", "healthy"], {
      groupX: false,
      xCoverage: { start: async () => 1000000, complete },
      onDiagnostic: (event) => {
        if (event.event === "skipped") skipped.push(event);
      },
      fetchImpl: async (_, init) => {
        const body = JSON.parse(String(init?.body)) as { query: string };
        if (body.query.includes('"flaky"')) {
          flakyHits += 1;
          return new Response("timeout", { status: 503 });
        }
        return Response.json([{ tweet_id: "7", screen_name: "ok", text: "healthy tweet", created_at: "Tue Dec 22 05:30:00 +0000 2026" }]);
      },
    }));
    expect(flakyHits).toBe(3);
    expect(skipped).toHaveLength(1);
    expect(result.records.map((r) => r.matchedTerm)).toEqual(["healthy"]);
    expect(complete).toHaveBeenCalledTimes(1);

    await expect(
      xProvider.search(req(["test"], { fetchImpl: async () => new Response("payment required", { status: 402 }) })),
    ).rejects.toThrow(/认证失败或额度不足/);

    await expect(
      xProvider.search(req(["test"], { fetchImpl: async () => new Response("limit", { status: 429, headers: { "Retry-After": "12" } }) })),
    ).rejects.toBeInstanceOf(RateLimitError);
  });
});
