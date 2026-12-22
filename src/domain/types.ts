export const TARGET_KINDS = ["person", "organization", "keyword", "handle"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const SOURCE_IDS = ["x", "google_news", "gdelt"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

export const X_PROVIDER_IDS = ["twexapi", "apify"] as const;
export type XProviderId = (typeof X_PROVIDER_IDS)[number];

export const MATCH_MODES = ["phrase", "all_words", "any_word", "unfiltered"] as const;
export type MatchMode = (typeof MATCH_MODES)[number];

export interface QueryTarget {
  matchMode?: MatchMode;
  id: string;
  kind: TargetKind;
  name: string;
  /** 第一条检索词。完整列表在 terms。 */
  query: string;
  terms?: string[];
  excludeTerms?: string[];
  caseSensitive?: boolean;
  description?: string;
}

export interface TimeWindow {
  start: Date;
  end: Date;
}

export interface CollectedRecord {
  dedupeKey: string;
  source: SourceId;
  externalId: string | null;
  url: string;
  countryName: string;
  matchedTargetId: string | null;
  matchedTarget: string;
  matchedTerm?: string | null;
  authorHandle: string;
  authorName: string;
  authorUrl: string;
  authorFollowers?: number | null;
  authorCreatedAt?: string | null;
  isRetweet?: boolean;
  isAd?: boolean;
  text: string;
  publishedAt: string | null;
  /** X 等来源自带的语言代码。没有时由正文识别。Google News 用版本里的语言作提示。 */
  sourceLang?: string | null;
  /** Google News 的版本，例如 en-US、zh-CN、ar。 */
  newsEdition?: string | null;
}

export interface RateLimitNotice {
  status: number;
  retryAfterSeconds: number | null;
  delaySeconds: number;
}

/** 下次醒来从哪一条检索、哪一页继续。队列延迟不占用 attempts。 */
export interface BatchResume {
  source: SourceId;
  step: number;
  page: number;
  cursor: string;
  /** 到这次暂停为止，连续遇到的限流次数。成功后清零。 */
  rateAttempts?: number;
  /** X 组合达到翻页上限后，按词继续。本次查询变化时不能沿用旧游标。 */
  xQuery?: string;
  xStart?: number;
  emptyPage?: boolean;
  splitUntil?: number;
  pendingX?: { records: CollectedRecord[]; next: BatchResume; complete?: boolean };
  /** 非 X 来源在页内因预算或耗时暂停时，保存未处理尾部，避免下次重抓重打分。 */
  pendingPage?: { records: CollectedRecord[]; next: BatchResume; diagnostic?: SearchDiagnosticContext };
  /** 同一条连续失败后先搁置，等其余检索结束再试一次。 */
  parkedSteps?: number[];
  /** 下一条也失败过，整个来源在限流，不要再跳过别的检索。 */
  rateHold?: boolean;
}

export interface PageCheckpoint {
  complete?: boolean;
  diagnostic?: SearchDiagnosticContext;
  records: CollectedRecord[];
  /** 这一页全部入库后，下次从这里继续。 */
  resume: BatchResume;
  /** 这一页还有没解读完的条目时，下次重抓这一页，而不是跳到 resume。 */
  repeatResume?: BatchResume;
  calls: number;
  filtered: number;
}

export interface SearchDiagnosticContext {
  matchMode?: MatchMode;
  targetId: string;
  terms: string[];
  query: string;
  step: number;
  page: number;
  edition?: string;
}

export type SearchDiagnostic = SearchDiagnosticContext & {
  event: "request" | "response" | "result" | "cached" | "error" | "wait" | "skipped";
  delaySeconds?: number;
  reason?: string;
  status?: number;
  elapsedMs?: number;
  estimatedCredits?: number;
  truncated?: boolean;
  rawItems?: number;
  matchedItems?: number;
  rejectedItems?: number;
  error?: string;
};

export interface SearchRequest {
  onDiagnostic?: (diagnostic: SearchDiagnostic) => void | Promise<void>;
  targets: QueryTarget[];
  window: TimeWindow;
  countryName: string;
  fetchImpl: typeof fetch;
  apiKey?: string;
  xProvider?: XProviderId;
  apifyActor?: string;
  apifyMaxPosts?: number;
  maxPages?: number;
  groupX?: boolean;
  xCoverage?: import("../sources/x-coverage").XCoverage;
  excludeRetweets?: boolean;
  /** Google News 版本列表，逗号分隔。空则用 en-US 和 zh-CN。 */
  googleNewsEditions?: string;
  beforeRequest?: (context?: SearchDiagnosticContext) => Promise<void>;
  onRateLimit?: (info: RateLimitNotice) => Promise<void>;
  onPage?: (page: PageCheckpoint) => Promise<void>;
  resume?: BatchResume | null;
  sleepImpl?: (ms: number) => Promise<void>;
  /** 连续限流次数，下一次 429/503 用它选择退避。不含预算续跑。 */
  rateAttempt?: number;
}

export interface SearchResult {
  records: CollectedRecord[];
  calls: number;
  filtered?: number;
}

export interface SourceProvider {
  id: SourceId;
  search(request: SearchRequest): Promise<SearchResult>;
}
