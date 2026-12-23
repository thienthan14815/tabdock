const KIB = 1024;
const MIB = 1024 * KIB;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Every bound of the web-collection module, so the numbers are stated in one place. */
export const LIMITS = {
  /** Pages one crawl may visit, and URLs one batch may list. */
  maxPagesPerJob: 1000,
  /** Crawl and batch jobs running at the same time, counted together. */
  maxActiveJobs: 5,
  /** Jobs kept on disk, finished ones included, until they expire. */
  maxStoredJobs: 500,
  /** Pages of one job worked on at the same time. */
  jobParallelism: 4,
  /** How long results stay readable after a job ends. */
  retentionMs: 24 * HOUR,
  /** How long an expired job keeps answering 410 before its files are removed. */
  expiredGraceMs: HOUR,
  sweepIntervalMs: 10 * MINUTE,
  /** Lifetime of a signed content link. */
  contentUrlTtlMs: HOUR,
  /** Bytes of result files one job may write. */
  maxJobBytes: 512 * MIB,
  /** Largest single result file. */
  maxPageResultBytes: 32 * MIB,
  /** Entries in one status response. */
  statusPageSize: 1000,
  /** Largest HTML or text document that is parsed. */
  maxDocumentBytes: 5 * MIB,
  /** Links kept from one page. */
  maxLinksPerPage: 5000,
  /** Longest URL a job will visit or a request may name. */
  maxUrlLength: 2048,
  /** Links of finished pages that one crawl holds while they wait to be looked at. */
  maxPendingLinks: 100_000,
  /** URLs one crawl remembers as already considered. */
  maxSeenUrls: 200_000,
  /** Longest a background page waits for a free browser slot. */
  capacityWaitMs: 5 * MINUTE,
  defaultPageTimeoutMs: 150_000,
  minPageTimeoutMs: 1000,
  maxPageTimeoutMs: 180_000,
  maxWaitForMs: 30_000,
  /** Share of a page's time budget the plain HTTP attempt may use. */
  httpAttemptMaxMs: 20_000,
  maxSelectors: 100,
  maxSelectorLength: 200,
  maxHeaderBytes: 65_536,
  robotsMaxBytes: 512 * KIB,
  robotsTimeoutMs: 10_000,
  sitemapFileMaxBytes: 5 * MIB,
  sitemapTotalMaxBytes: 15 * MIB,
  sitemapMaxFiles: 50,
  /** `<loc>` entries read from one sitemap file. */
  sitemapMaxLocations: 50_000,
  sitemapTimeoutMs: 15_000,
  mapMaxLinks: 5000,
  searchMaxResults: 20,
  searchDefaultResults: 10,
  searchMaxQueryLength: 500,
  searchProviderMaxBytes: 5 * MIB,
  searchProviderTimeoutMs: 20_000,
  searchScrapeParallelism: 3,
  webhookTimeoutMs: 10_000,
  webhookAttempts: 3,
  /** Deliveries waiting for one job; older `page` events are dropped beyond this. */
  webhookMaxQueued: 2000,
  pathPatternMaxLength: 200,
  pathPatternMaxCount: 50,
  /** Longest URL path a pattern is tested against; longer paths are not crawled. */
  pathPatternMaxInput: 1024,
  pathPatternMaxProgram: 1000,
  metadataTextMax: 2000,
  /** Longest `jsonOptions.schema`, counted in characters of its JSON text. */
  jsonSchemaMaxChars: 20_000,
  jsonPromptMaxChars: 10_000,
  /** A language model is only asked when at least this much of the page's time limit is left. */
  modelMinBudgetMs: 3000,
} as const;
