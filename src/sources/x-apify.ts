import { buildXQuery } from "../domain/batch";
import { dedupeRecords, makeDedupeKey } from "../domain/dedupe";
import { cleanText, verifyHit } from "../domain/terms";
import type {
  BatchResume,
  CollectedRecord,
  QueryTarget,
  SearchDiagnosticContext,
  SearchRequest,
  SearchResult,
  SourceProvider,
} from "../domain/types";
import { fetchSearchPage } from "./diagnostics";
import { planX } from "./x-plan";
import { parseRetryAfter, rateAttemptIndex, retryDelaySeconds, sleep } from "./x-rate";
import { parseXCreatedAt, RateLimitError } from "./x";

export const APIFY_ACTOR_DEFAULT = "danek/twitter-scraper";
export const APIFY_ACTOR_OPTIONS = [
  "danek/twitter-scraper",
  "apidojo/twitter-scraper-lite",
] as const;
export const APIFY_MAX_POSTS_DEFAULT = 50;
export const APIFY_MAX_POSTS_MIN = 5;
export const APIFY_MAX_POSTS_MAX = 200;

const APIFY_SYNC_TIMEOUT_SECONDS = 45;
const APIFY_TRANSIENT_MAX_RETRIES = 2;

export function normalizeApifyActor(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return APIFY_ACTOR_DEFAULT;
  return trimmed.replace(/~/g, "/");
}

export function isValidApifyActor(value: string): boolean {
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value);
}

export function buildApifyEndpoint(actor: string): URL {
  const normalized = normalizeApifyActor(actor).replace("/", "~");
  return new URL(
    `https://api.apify.com/v2/acts/${encodeURIComponent(normalized)}/run-sync-get-dataset-items?timeout=${APIFY_SYNC_TIMEOUT_SECONDS}`,
  );
}

export function toApifyQuery(query: string): string {
  return query.replace(/(^|\s)-is:retweet(?=\s|$)/g, "$1-filter:retweets");
}

export function buildApifyBody(actor: string, query: string, maxPosts: number): Record<string, unknown> {
  const normalized = normalizeApifyActor(actor).toLowerCase();
  const apifyQuery = toApifyQuery(query);
  if (normalized.startsWith("apidojo/")) {
    return {
      searchTerms: [apifyQuery],
      sort: "Latest",
      maxItems: maxPosts,
      includeSearchTerms: true,
    };
  }
  return {
    query: apifyQuery,
    search_type: "Latest",
    max_posts: maxPosts,
  };
}

interface ApifyAuthor {
  screen_name?: string;
  userName?: string;
  username?: string;
  name?: string;
  url?: string;
  followers?: number;
  followersCount?: number;
  followers_count?: number;
  createdAt?: string;
  created_at?: string;
}

interface ApifyItem {
  noResults?: boolean;
  tweet_id?: string;
  id?: string;
  url?: string;
  twitterUrl?: string;
  text?: string;
  fullText?: string;
  full_text?: string;
  lang?: string;
  created_at?: string;
  createdAt?: string;
  screen_name?: string;
  user_info?: ApifyAuthor;
  author?: ApifyAuthor;
  user?: ApifyAuthor;
  isRetweet?: boolean;
  retweeted_tweet?: unknown;
  is_paid_promotion?: boolean;
  promoted?: boolean;
  isAd?: boolean;
  is_promoted?: boolean;
}

function readFollowers(author: ApifyAuthor | undefined): number | null {
  if (!author) return null;
  const value = author.followers ?? author.followersCount ?? author.followers_count;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function apifyItemsToRecords(
  items: ApifyItem[],
  request: SearchRequest,
  target: QueryTarget,
  term: string,
): CollectedRecord[] {
  const records: CollectedRecord[] = [];
  for (const item of items) {
    if (!item || item.noResults === true) continue;
    const id = String(item.tweet_id ?? item.id ?? "").trim();
    const author = item.user_info ?? item.author ?? item.user;
    const handle = (
      item.screen_name
      ?? author?.screen_name
      ?? author?.userName
      ?? author?.username
      ?? ""
    ).trim().replace(/^@/, "");
    const url = (
      item.url?.trim()
      || item.twitterUrl?.trim()
      || (id && handle ? `https://x.com/${handle}/status/${id}` : id ? `https://x.com/i/status/${id}` : "")
    );
    const text = cleanText((item.fullText ?? item.full_text ?? item.text ?? "").trim());
    if (!url || !text) continue;
    const retweet = item.isRetweet === true || Boolean(item.retweeted_tweet) || /^rt\s+@/i.test(text);
    records.push({
      dedupeKey: makeDedupeKey("x", id || null, url),
      source: "x",
      externalId: id || null,
      url,
      countryName: request.countryName,
      matchedTargetId: target.id,
      matchedTarget: target.name,
      matchedTerm: term,
      authorHandle: handle,
      authorName: author?.name?.trim() || handle,
      authorUrl: author?.url?.trim() || (handle ? `https://x.com/${handle}` : ""),
      authorFollowers: readFollowers(author),
      authorCreatedAt: parseXCreatedAt(author?.created_at ?? author?.createdAt),
      isRetweet: retweet,
      isAd: item.is_paid_promotion === true || item.promoted === true || item.isAd === true || item.is_promoted === true,
      text,
      publishedAt: parseXCreatedAt(item.created_at ?? item.createdAt),
      sourceLang: item.lang?.trim() || null,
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

interface ApifyQueryOutcome {
  items: ApifyItem[];
  skipped?: boolean;
  skipStatus?: number;
}

async function runApifyQuery(
  request: SearchRequest,
  diagnostic: SearchDiagnosticContext,
  actor: string,
  maxPosts: number,
  counters: { calls: number; consecutive: number },
): Promise<ApifyQueryOutcome> {
  const endpoint = buildApifyEndpoint(actor);
  const body = JSON.stringify(buildApifyBody(actor, diagnostic.query, maxPosts));

  for (let attempt = 0; attempt <= APIFY_TRANSIENT_MAX_RETRIES; attempt += 1) {
    const response = await fetchSearchPage(request, diagnostic, endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        "Content-Type": "application/json",
      },
      body,
    });
    counters.calls += 1;

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get("Retry-After"), Date.now());
      const delaySeconds = retryDelaySeconds({ attempt: counters.consecutive, retryAfterSeconds });
      const recorded = await noteRateLimit(request, response.status, retryAfterSeconds, delaySeconds);
      counters.consecutive += 1;
      throw new RateLimitError(`Apify 限流 ${response.status}`, {
        delaySeconds,
        retryAfterSeconds,
        recorded,
        rateAttempts: counters.consecutive,
      });
    }

    if (response.status === 401 || response.status === 402 || response.status === 403) {
      throw new Error(`Apify 认证失败或额度不足 (HTTP ${response.status})`);
    }

    if ([408, 502, 503, 504].includes(response.status)) {
      if (attempt < APIFY_TRANSIENT_MAX_RETRIES) {
        const delaySeconds = (attempt + 1) * 5;
        await request.onDiagnostic?.({
          ...diagnostic,
          event: "wait",
          status: response.status,
          delaySeconds,
          reason: `Apify 上游繁忙 (${response.status})，等待重试`,
        });
        await (request.sleepImpl ?? sleep)(delaySeconds * 1000);
        continue;
      }
      return { items: [], skipped: true, skipStatus: response.status };
    }

    if (!response.ok) {
      throw new Error(`Apify HTTP ${response.status}`);
    }

    counters.consecutive = 0;
    const payload = await response.json();
    if (!Array.isArray(payload)) {
      throw new Error("Apify 搜索响应格式异常");
    }
    return { items: payload as ApifyItem[] };
  }

  return { items: [], skipped: true };
}

export const apifyXProvider: SourceProvider = {
  id: "x",
  async search(request: SearchRequest): Promise<SearchResult> {
    if (!request.apiKey) throw new Error("未配置 APIFY_TOKEN");
    const actor = normalizeApifyActor(request.apifyActor);
    const maxPosts = Math.min(
      APIFY_MAX_POSTS_MAX,
      Math.max(APIFY_MAX_POSTS_MIN, Math.floor(request.apifyMaxPosts ?? APIFY_MAX_POSTS_DEFAULT)),
    );
    const records: CollectedRecord[] = [];
    let filtered = 0;
    const counters = { calls: 0, consecutive: rateAttemptIndex(request.rateAttempt ?? request.resume?.rateAttempts) };
    const groups = planX(request);

    const unique = new Set<string>();
    const repeated = new Set<string>();
    for (const group of groups) {
      if (unique.has(group.query)) repeated.add(group.query);
      unique.add(group.query);
    }
    const shared = new Map<string, ApifyItem[]>();
    let cacheBudget = 2 * 1024 * 1024;

    const resume = request.resume?.source === "x" ? request.resume : null;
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
        const continuing = state.step === step && Boolean(state.pendingX);
        const prior = continuing && state.xStart != null ? state.xStart : undefined;
        const xStart = prior != null && state.xQuery === buildXQuery(target, terms, { ...request.window, start: new Date(prior) }, request)
          ? prior
          : await request.xCoverage?.start(target, terms, request.window) ?? request.window.start.getTime();
        const window = { ...request.window, start: new Date(xStart) };
        const query = buildXQuery(target, terms, window, request);
        const same = state.xQuery === query && state.step === step;
        const diagnostic: SearchDiagnosticContext = {
          matchMode: target.matchMode ?? "phrase",
          targetId: target.id,
          terms,
          query,
          step,
          page: 0,
        };
        const current: BatchResume = {
          source: "x",
          step,
          page: 0,
          cursor: "",
          xStart,
          xQuery: query,
          ...(split ? { splitUntil: group.end } : {}),
        };

        if (same && state.pendingX && state.pendingX.records.every((r) => r.matchedTargetId === target.id)) {
          const { next, records: remaining } = state.pendingX;
          if (request.onPage) {
            await request.onPage({
              diagnostic,
              records: remaining,
              resume: next,
              repeatResume: current,
              calls: counters.calls,
              filtered,
              complete: state.pendingX.complete,
            });
          } else {
            records.push(...remaining);
          }
          if (state.pendingX.complete) await request.xCoverage?.complete(target, terms, request.window);
          state = next;
          continue;
        }

        const cached = shared.get(query);
        const outcome = cached
          ? { items: cached }
          : await runApifyQuery(request, diagnostic, actor, maxPosts, counters);

        const next: BatchResume = split && index + 1 < group.terms.length
          ? { ...current, step: step + 1, page: 0, cursor: "", xStart: undefined }
          : { source: "x", step: group.end, page: 0, cursor: "", xQuery: query };

        if (outcome.skipped) {
          await request.onDiagnostic?.({
            ...diagnostic,
            event: "skipped",
            status: outcome.skipStatus,
            reason: `Apify 连续异常 (${outcome.skipStatus ?? "timeout"})，本轮先跳过继续下一条`,
          });
          if (request.onPage) {
            await request.onPage({
              diagnostic,
              records: [],
              resume: next,
              repeatResume: current,
              calls: counters.calls,
              filtered,
              complete: false,
            });
          }
          state = next;
          continue;
        }

        const rawItems = outcome.items;
        if (!cached && repeated.has(group.query)) {
          const bytes = JSON.stringify(rawItems).length * 2;
          if (bytes <= cacheBudget) {
            shared.set(query, rawItems);
            cacheBudget -= bytes;
          }
        }

        const pageRecords: CollectedRecord[] = [];
        const preferred = terms.reduce((a, b) => (a.length >= b.length ? a : b));
        const local = { ...target, terms, query: preferred };
        for (const record of apifyItemsToRecords(rawItems, request, target, terms[0])) {
          const verdict = verifyHit({
            text: record.text,
            authorHandle: record.authorHandle,
            target: local,
            queriedTerm: preferred,
          });
          if (!verdict.ok || !verdict.term) {
            filtered += 1;
            continue;
          }
          pageRecords.push({ ...record, matchedTerm: verdict.term });
        }

        const truncated = rawItems.length >= maxPosts;
        const complete = !truncated;
        await request.onDiagnostic?.({
          ...diagnostic,
          event: cached ? "cached" : "result",
          rawItems: rawItems.length,
          matchedItems: pageRecords.length,
          rejectedItems: rawItems.length - pageRecords.length,
          estimatedCredits: 0,
          truncated,
        });

        if (request.onPage) {
          await request.onPage({
            diagnostic,
            records: pageRecords,
            resume: next,
            repeatResume: current,
            calls: counters.calls,
            filtered,
            complete,
          });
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
