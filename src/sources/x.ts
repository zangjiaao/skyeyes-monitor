import { fetchSearchPage } from "./diagnostics";
import { apifyXProvider } from "./x-apify";
import { planX } from "./x-plan";
import { buildXQuery } from "../domain/batch";
import { dedupeRecords, makeDedupeKey } from "../domain/dedupe";
import { cleanText, verifyHit } from "../domain/terms";
import type { BatchResume, CollectedRecord, QueryTarget, SearchDiagnosticContext, SearchRequest, SearchResult, SourceProvider } from "../domain/types";
import { parseRetryAfter, rateAttemptIndex, retryDelaySeconds, shouldWaitInBatch, sleep } from "./x-rate";

const ENDPOINT = "https://api.twexapi.io/twitter/advanced_search/page";
const X_CURSOR_503_SKIP_AT = 2;
const X_PAGE0_503_SKIP_AT = 5;

export class RateLimitError extends Error {
  readonly delaySeconds: number;
  readonly retryAfterSeconds: number | null;
  readonly recorded: boolean;
  /** 含本次在内的连续限流次数，供下一次续跑接着退避。 */
  readonly rateAttempts: number;
  /** 已经确认整个来源在限流，续跑时不要改去试下一条。 */
  readonly rateHold: boolean;

  constructor(message: string, options?: {
    delaySeconds?: number;
    retryAfterSeconds?: number | null;
    recorded?: boolean;
    rateAttempts?: number;
    rateHold?: boolean;
  }) {
    super(message);
    this.name = "RateLimitError";
    this.delaySeconds = options?.delaySeconds ?? 45;
    this.retryAfterSeconds = options?.retryAfterSeconds ?? null;
    this.recorded = options?.recorded ?? false;
    this.rateAttempts = rateAttemptIndex(options?.rateAttempts ?? 1);
    this.rateHold = options?.rateHold === true;
  }
}

interface TweetAuthor {
  screen_name?: string;
  name?: string;
  url?: string;
  followers?: number;
  followersCount?: number;
  followers_count?: number;
  createdAt?: string;
  created_at?: string;
}

interface Tweet {
  tweet_id?: string;
  full_text?: string;
  created_at?: string;
  user?: TweetAuthor;
  is_paid_promotion?: boolean;
  id?: string;
  url?: string;
  text?: string;
  lang?: string;
  createdAt?: string;

  retweeted_tweet?: unknown;
  promoted?: boolean;
  isAd?: boolean;
  is_promoted?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

export function parseXCreatedAt(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function readFollowers(author: TweetAuthor | undefined): number | null {
  const value = author?.followers ?? author?.followersCount ?? author?.followers_count;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function tweetsToRecords(
  tweets: Tweet[],
  request: SearchRequest,
  target: QueryTarget,
  term: string,
): CollectedRecord[] {
  const records: CollectedRecord[] = [];
  for (const tweet of tweets) {
    const id = tweet.tweet_id?.trim() || tweet.id?.trim() || "";
    const url = tweet.url?.trim() || (id ? `https://x.com/i/status/${id}` : "");
    const text = cleanText(tweet.full_text?.trim() || tweet.text?.trim() || "");
    if (!url || !text) continue;
    const handle = tweet.user?.screen_name?.trim() ?? "";
    const matched = { id: target.id, name: target.name };
    const retweet = Boolean(tweet.retweeted_tweet) || /^rt\s+@/i.test(text);
    records.push({
      dedupeKey: makeDedupeKey("x", id || null, url),
      source: "x",
      externalId: id || null,
      url,
      countryName: request.countryName,
      matchedTargetId: matched.id,
      matchedTarget: matched.name,
      matchedTerm: term,
      authorHandle: handle,
      authorName: tweet.user?.name?.trim() ?? "",
      authorUrl: tweet.user?.url?.trim() || (handle ? `https://x.com/${handle}` : ""),
      authorFollowers: readFollowers(tweet.user),
      authorCreatedAt: parseXCreatedAt(tweet.user?.createdAt ?? tweet.user?.created_at),
      isRetweet: retweet,
      isAd: tweet.is_paid_promotion === true || tweet.promoted === true || tweet.isAd === true || tweet.is_promoted === true,
      text,
      publishedAt: parseXCreatedAt(tweet.created_at ?? tweet.createdAt),
      sourceLang: tweet.lang?.trim() || null,
    });
  }
  return records;
}

async function noteRateLimit(
  request: SearchRequest,
  status: number,
  retryAfterSeconds: number | null,
  delaySeconds: number,
): Promise<boolean> {
  if (!request.onRateLimit) return false;
  try {
    await request.onRateLimit({ status, retryAfterSeconds, delaySeconds });
    return true;
  } catch {
    return false;
  }
}

interface TwexPage {
  tweets: Tweet[];
  token: string;
  more: boolean;
  rejected: boolean;
  skipped503?: boolean;
}

async function readPage(
  request: SearchRequest, diagnostic: SearchDiagnosticContext, cursor: string,
  counters: { calls: number; consecutive: number; waits: number },
): Promise<TwexPage | null> {
  const response = await fetchSearchPage(request, diagnostic, new URL(ENDPOINT), {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: "Bearer " + request.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ searchTerms: [diagnostic.query], sortBy: "Latest", ...(cursor ? { next_cursor: cursor } : {}) }),
  });
  counters.calls++;
  if (response.status === 429 || response.status === 503) {
    const skipThreshold = diagnostic.page > 0 ? X_CURSOR_503_SKIP_AT : X_PAGE0_503_SKIP_AT;
    if (response.status === 503 && counters.consecutive >= skipThreshold) {
      counters.consecutive = 0;
      counters.waits = 0;
      return { tweets: [], token: "", more: false, rejected: false, skipped503: true };
    }
    const retryAfterSeconds = parseRetryAfter(response.headers.get("Retry-After"), Date.now());
    const delaySeconds = retryDelaySeconds({ attempt: counters.consecutive, retryAfterSeconds });
    const recorded = await noteRateLimit(request, response.status, retryAfterSeconds, delaySeconds);
    counters.consecutive++;
    if (shouldWaitInBatch(delaySeconds, counters.waits)) {
      counters.waits++;
      await request.onDiagnostic?.({ ...diagnostic, event: "wait", delaySeconds, reason: "TwexAPI 限流或繁忙，等待重试" });
      await (request.sleepImpl ?? sleep)(delaySeconds * 1000);
      return null;
    }
    throw new RateLimitError(`TwexAPI 限流 ${response.status}`, {
      delaySeconds, retryAfterSeconds, recorded, rateAttempts: counters.consecutive,
    });
  }
  const canSplit = diagnostic.terms.length > 1;
  const rejected = canSplit && [400, 413, 422].includes(response.status);
  if (!response.ok && !rejected) throw new Error(`TwexAPI HTTP ${response.status}`);
  counters.consecutive = 0;
  counters.waits = 0;
  const payload = rejected ? { data: [] } : asRecord(await response.json());
  if (!Array.isArray(payload?.data) || (payload.code != null && payload.code !== 200)) {
    throw new Error("TwexAPI 搜索响应异常");
  }
  const tweets = payload.data as Tweet[];
  if (tweets.some(tweet => !tweet || !(tweet.tweet_id || tweet.id || tweet.url) || !(tweet.full_text || tweet.text))
      || (payload.has_next_page != null && typeof payload.has_next_page !== "boolean")) {
    throw new Error("TwexAPI 搜索响应异常");
  }
  const token = typeof payload.next_cursor === "string" ? payload.next_cursor : "";
  const more = payload.has_next_page === true || (payload.has_next_page == null && !!token);
  return { tweets, token, more, rejected };
}

export const xProvider: SourceProvider = {
  id: "x",
  async search(request: SearchRequest): Promise<SearchResult> {
    if (request.xProvider === "apify") {
      return apifyXProvider.search(request);
    }
    if (!request.apiKey) throw new Error("未配置 TWEXAPI_KEY");
    const maxPages = request.maxPages ?? 5;
    const records: CollectedRecord[] = [];
    let filtered = 0;
    const counters = { calls: 0, waits: 0, consecutive: rateAttemptIndex(request.rateAttempt ?? request.resume?.rateAttempts) };
    const groups = planX(request);
    // Only identical requests may share an answer. Each target still verifies its own hits.
    const unique = new Set<string>();
    const repeated = new Set<string>();
    for (const group of groups) {
      if (unique.has(group.query)) repeated.add(group.query);
      unique.add(group.query);
    }
    const shared = new Map<string, TwexPage>();
    let cacheBudget = 2 * 1024 * 1024;
    const resume = request.resume?.source === "x" ? request.resume : null;
    // Never send an old provider's cursor to TwexAPI.
    let state: BatchResume = resume?.xQuery ? resume : { source: "x", step: 0, page: 0, cursor: "" };
    for (const group of groups) {
      if (group.end <= state.step) continue;
      while (state.step < group.end) {
        const split = state.splitUntil === group.end && group.terms.length > 1
          && state.step >= group.start && state.step - group.start < group.terms.length;
        const index = split ? state.step - group.start : 0;
        const terms = split ? [group.terms[index]] : group.terms;
        const target = group.target;
        const step = split ? state.step : group.start;
        const continuing = state.step === step && (state.page > 0 || state.pendingX || state.emptyPage);
        const prior = continuing && state.xStart != null ? state.xStart : undefined;
        const xStart = prior != null && state.xQuery === buildXQuery(target, terms, { ...request.window, start: new Date(prior) }, request)
          ? prior
          : await request.xCoverage?.start(target, terms, request.window) ?? request.window.start.getTime();
        const window = { ...request.window, start: new Date(xStart) };
        const query = buildXQuery(target, terms, window, request);
        const same = state.xQuery === query && state.step === step;
        const page = same ? state.page : 0;
        const cursor = same ? state.cursor : "";
        const diagnostic = { matchMode: target.matchMode ?? "phrase", targetId: target.id, terms, query, step, page };
        const current: BatchResume = { source: "x", step, page, cursor, xStart, xQuery: query, ...(split ? { splitUntil: group.end } : {}) };
        if (same && state.pendingX && state.pendingX.records.every(r => r.matchedTargetId === target.id)) {
          const { next, records: remaining } = state.pendingX;
          if (request.onPage) {
            await request.onPage({ diagnostic, records: remaining, resume: next, repeatResume: current, calls: counters.calls, filtered, complete: state.pendingX.complete });
          } else {
            records.push(...remaining);
          }
          if (state.pendingX.complete) await request.xCoverage?.complete(target, terms, request.window);
          state = next;
          continue;
        }
        const canSplit = terms.length > 1;
        const cacheKey = JSON.stringify([query, cursor]);
        const cached = shared.get(cacheKey);
        const result = cached ?? await readPage(request, diagnostic, cursor, counters);
        if (!result) continue;
        if (result.skipped503) {
          const next: BatchResume = split && index + 1 < group.terms.length
            ? { ...current, step: step + 1, page: 0, cursor: "", xStart: undefined }
            : { source: "x", step: group.end, page: 0, cursor: "", xQuery: query };
          await request.onDiagnostic?.({
            ...diagnostic,
            event: "skipped",
            status: 503,
            reason: page > 0
              ? "TwexAPI 翻页连续 503，跳过后续翻页继续下一条"
              : "TwexAPI 连续 503 超过上限，本轮先跳过这条检索继续后续词条",
          });
          if (request.onPage) {
            await request.onPage({ diagnostic, records: [], resume: next, repeatResume: current, calls: counters.calls, filtered, complete: false });
          }
          state = next;
          continue;
        }
        const { tweets, more, token, rejected } = result;
        if (!cached && repeated.has(group.query) && !rejected && (tweets.length || !more)) {
          const bytes = JSON.stringify(result).length * 2;
          if (bytes <= cacheBudget) {
            shared.set(cacheKey, result);
            cacheBudget -= bytes;
          }
        }
        const pageRecords: CollectedRecord[] = [];
        const preferred = terms.reduce((a, b) => a.length >= b.length ? a : b);
        const local = { ...target, terms, query: preferred };
        for (const record of tweetsToRecords(tweets, request, target, terms[0])) {
          const verdict = verifyHit({
            text: record.text, authorHandle: record.authorHandle, target: local, queriedTerm: preferred,
          });
          if (!verdict.ok || !verdict.term) {
            filtered++;
            continue;
          }
          pageRecords.push({ ...record, matchedTerm: verdict.term });
        }
        // TwexAPI sometimes keeps issuing fresh cursors even on consecutive empty pages.
        const empty = tweets.length === 0;
        const confirmEmpty = empty && more && !(same && state.emptyPage);
        const advance = !empty && more && token && token !== cursor && page + 1 < maxPages;
        const fallback = rejected || (!empty && more && !advance && canSplit);
        const truncated = more && !advance && !confirmEmpty && !fallback;
        let next: BatchResume;
        if (confirmEmpty) {
          // Retry the same cursor once: moving to the advertised token can skip results.
          next = { ...current, emptyPage: true };
        } else if (advance) {
          next = { ...current, page: page + 1, cursor: token };
        } else if (fallback) {
          next = { source: "x", step: group.start, page: 0, cursor: "", xQuery: query, splitUntil: group.end };
        } else if (split && index + 1 < group.terms.length) {
          next = { ...current, step: step + 1, page: 0, cursor: "", xStart: undefined };
        } else {
          next = { source: "x", step: group.end, page: 0, cursor: "", xQuery: query };
        }
        if (!rejected) {
          const cost = target.kind === "handle" && !target.excludeTerms?.length ? 5 : 15;
          await request.onDiagnostic?.({
            ...diagnostic, event: cached ? "cached" : "result", rawItems: tweets.length, matchedItems: pageRecords.length,
            rejectedItems: tweets.length - pageRecords.length, estimatedCredits: cached ? 0 : Math.max(1, tweets.length) * cost, truncated,
          });
        }
        if (fallback) {
          await request.onDiagnostic?.({ ...diagnostic, event: "skipped", reason: "组合无法完整覆盖，切换到逐词检索" });
        }
        const complete = !more && !rejected;
        if (request.onPage) {
          await request.onPage({ diagnostic, records: pageRecords, resume: next, repeatResume: current, calls: counters.calls, filtered, complete });
        } else {
          records.push(...pageRecords);
        }
        if (complete) await request.xCoverage?.complete(target, terms, request.window);
        state = next;
      }
    }
    return { records: dedupeRecords(records), calls: counters.calls, filtered };
  },
};
