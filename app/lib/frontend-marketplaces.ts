import {
  MARKETPLACE_INFO,
  MARKETPLACES,
  type Listing,
  type Marketplace,
} from "./analysis";
import {
  normalizePublicListingRecord,
  priceFromPublicText,
} from "./public-listing-record";
import { listingIdentity } from "./market-browse";
import { inferApparelType } from "./apparel";
import { parseZenMarketPageSource, zenMarketCanonicalUrl, zenMarketCatalogRecords } from "./zenmarket-source-parsers";
import {
  GRAILED_PUBLIC_CONFIG_FALLBACK,
  grailedHitToRecord,
  isDepopListingImageUrl,
  isGrailedListingImageUrl,
  isGrailedListingRecord,
  parseDepopProductPageSource,
  parseDepopReaderMarkdown,
  parseDepopSearchPageSource,
  parseDepopSearchState,
  parseGrailedProductPageSource,
  parseGrailedPublicConfig,
  type GrailedPublicConfig,
} from "./marketplace-source-parsers";

export type FrontendMarketplaceResult = {
  marketplace: Marketplace;
  status: "live" | "unavailable" | "error";
  message: string;
  sourceUrl: string;
  listings: Partial<Listing>[];
  hasMore: boolean;
  totalResults?: number;
  nextCursor?: string;
  retryable?: boolean;
  diagnostics: {
    transport: string[];
    attemptedUrls: string[];
    readableResponses: number;
    readerFallbackUsed: boolean;
    hydratedListings: number;
    reportedResults?: number;
  };
};

export type FrontendAiSearchResult = {
  searches: string[];
  listings: Partial<Listing>[];
  discoveredCount: number;
  discoveryMode: string;
  targetedSecondhandSources: string[];
};

type TextResponse = {
  ok: boolean;
  status: number;
  url: string;
  contentType: string;
  text: string;
  transport: "frontend-api" | "grailed-algolia" | "direct" | "reader";
  recoveryTransport?: string;
};

const MAX_RESPONSE_CHARS = 5_500_000;
const DIRECT_TIMEOUT_MS = 12_000;
const DEPOP_FRONTEND_API_TIMEOUT_MS = 30_000;
const READER_TIMEOUT_MS = 20_000;
const MARKETPLACE_PAGE_SIZE = 40;
const MAX_MARKETPLACE_PAGES = 20;
const JINA_KEY_STORAGE = "rml:jina-reader-key";
const MARKETPLACE_RELAY_CONCURRENCY = 3;
let marketplaceRelayActive = 0;
const marketplaceRelayQueue: Array<() => void> = [];

async function withMarketplaceRelaySlot<T>(work: () => Promise<T>): Promise<T> {
  await new Promise<void>((resolve) => {
    const start = () => {
      marketplaceRelayActive += 1;
      resolve();
    };
    if (marketplaceRelayActive < MARKETPLACE_RELAY_CONCURRENCY) start();
    else marketplaceRelayQueue.push(start);
  });
  try {
    return await work();
  } finally {
    marketplaceRelayActive = Math.max(0, marketplaceRelayActive - 1);
    marketplaceRelayQueue.shift()?.();
  }
}

const CORS_BLOCKED_MARKETPLACE_HOSTS = [
  "depop.com",
  "grailed.com",
  "poshmark.com",
  "jp.mercari.com",
  "zenmarket.jp",
  "rakuten.co.jp",
  "fril.jp",
  "globalbunjang.com",
  "ebay.com",
  "mercari.com",
  "facebook.com",
  "superbuy.com",
  "goofish.com",
  "2.taobao.com",
] as const;

function hostnameMatches(hostname: string, domain: string) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function directBrowserFetchAllowed(url: string) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return !CORS_BLOCKED_MARKETPLACE_HOSTS.some((domain) => hostnameMatches(hostname, domain));
  } catch {
    return false;
  }
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function absoluteUrl(value: string, base: string) {
  if (!value) return "";
  try {
    return new URL(value.replaceAll("&amp;", "&").replaceAll("\\/", "/"), base).toString();
  } catch {
    return "";
  }
}

function safeImage(value: string, base: string) {
  const url = absoluteUrl(value, base);
  if (!url) return "";
  try {
    const parsed = new URL(url);
    const lower = `${parsed.hostname}${parsed.pathname}`.toLowerCase();
    if (/favicon|\.ico(?:$|\?)|logo|sprite|avatar|qr[-_]?code|duckduckgo\.com\/ip3\//.test(lower)) return "";
    if (!/^https?:$/.test(parsed.protocol)) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function numberValue(value: unknown) {
  const parsed = Number.parseFloat(String(value ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function toUsd(amount: number, currency: string) {
  const normalized = currency.toUpperCase();
  if (!amount) return 0;
  if (normalized === "JPY") return amount / 155;
  if (normalized === "KRW") return amount / 1_390;
  if (normalized === "CNY" || normalized === "RMB") return amount / 7.2;
  if (normalized === "EUR") return amount * 1.08;
  if (normalized === "GBP") return amount * 1.28;
  return amount;
}

function slugify(value: string) {
  return value.toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function encodeZenMarketQuery(value: string) {
  return value.trim().split(/\s+/).filter(Boolean).map(encodeURIComponent).join("%2B");
}

export function frontendMarketplaceUrls(
  marketplace: Marketplace,
  query: string,
  page = 0,
  mode: "active" | "sold" = "active",
) {
  const q = encodeURIComponent(query);
  const zenQ = encodeZenMarketQuery(query);
  const p = String(page + 1);
  if (marketplace === "Depop") {
    const slug = slugify(query);
    return [
      // Use Depop's real public search pages. Their server-rendered/React page
      // source contains product links, prices, sizes and photo records.
      `https://www.depop.com/search/?q=${q}&page=${p}`,
      ...(slug ? [`https://www.depop.com/brands/${slug}/?page=${p}`] : []),
      ...(slug ? [`https://www.depop.com/theme/${slug}/?page=${p}`] : []),
    ];
  }
  if (marketplace === "Grailed") return [mode === "sold"
    ? `https://www.grailed.com/sold?query=${q}&page=${p}`
    : `https://www.grailed.com/shop?query=${q}&page=${p}`];
  if (marketplace === "Poshmark") return [`https://poshmark.com/search?query=${q}&type=listings&src=ac&page=${p}`];
  if (marketplace === "Mercari Japan") return [
    `https://zenmarket.jp/en/search.aspx?q=${zenQ}&p=${p}&searchMode=custom&stores=27`,
    `https://zenmarket.jp/en/mercari.aspx?q=${q}&p=${p}`,
  ];
  if (marketplace === "JDirectItems Auction") return [
    `https://zenmarket.jp/en/search.aspx?q=${zenQ}&p=${p}&searchMode=custom&stores=28`,
    `https://zenmarket.jp/en/yahoo.aspx?q=${q}&p=${p}`,
    `https://auctions.yahoo.co.jp/search/search?p=${q}&b=${page * 50 + 1}&n=50`,
  ];
  if (marketplace === "Rakuten") return [
    `https://zenmarket.jp/en/search.aspx?q=${zenQ}&p=${p}&searchMode=custom&stores=0`,
    `https://zenmarket.jp/en/rakuten.aspx?q=${q}&p=${p}`,
    `https://search.rakuten.co.jp/search/mall/${q}/?p=${p}`,
  ];
  if (marketplace === "Rakuten Rakuma") return [
    `https://zenmarket.jp/en/search.aspx?q=${zenQ}&p=${p}&searchMode=custom&stores=25`,
    `https://zenmarket.jp/en/rakuma.aspx?q=${q}&p=${p}`,
    `https://fril.jp/s?query=${q}&page=${p}`,
  ];
  if (marketplace === "Bunjang") return [`https://globalbunjang.com/search?q=${q}&page=${p}`];
  if (marketplace === "Goofish") return [
    `https://www.superbuy.com/en/page/search/?nTag=Home-search&from=search-input&keyword=${q}`,
    `https://www.goofish.com/search?q=${q}`,
  ];
  const fallbackMarketplace = marketplace as keyof typeof MARKETPLACE_INFO;
  return [MARKETPLACE_INFO[fallbackMarketplace].search(query)];
}

function mergeAbortSignals(primary: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (primary?.aborted) controller.abort();
  else primary?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup() {
      window.clearTimeout(timer);
      primary?.removeEventListener("abort", onAbort);
    },
  };
}


async function frontendApiFetchText(url: string, signal?: AbortSignal, depop?: { mode: "start" | "provider" | "discovery"; cursor?: string }): Promise<TextResponse> {
  return withMarketplaceRelaySlot(async () => {
    let timeoutMs = DIRECT_TIMEOUT_MS + 5_000;
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      if (hostname === "depop.com" || hostname.endsWith(".depop.com")) {
        timeoutMs = DEPOP_FRONTEND_API_TIMEOUT_MS;
      }
    } catch { /* URL validation happens in the API route. */ }
    const merged = mergeAbortSignals(signal, timeoutMs);
    try {
    const response = await fetch(`/api/listings?source=${encodeURIComponent(url)}${depop ? `&${new URLSearchParams({ rml_depop: depop.mode, ...(depop.cursor ? { cursor: depop.cursor } : {}) })}` : ""}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: merged.signal,
      headers: { Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.6" },
    });
    const relayError = response.headers.get("x-rml-relay-error") === "1";
    const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
    if (!response.ok || relayError) {
      let message = `Marketplace page-source relay HTTP ${response.status}`;
      try {
        const payload = JSON.parse(text) as { error?: unknown };
        if (typeof payload.error === "string" && payload.error) message = payload.error;
      } catch { /* raw error text */ }
      throw new Error(message);
    }
    const upstreamStatus = Number(response.headers.get("x-rml-upstream-status") || "200") || 0;
    const recoveryTransport = response.headers.get("x-rml-recovery-transport") || "official";
    const emptyRecovery = recoveryTransport === "depop-empty";
    return {
      ok: !emptyRecovery && upstreamStatus >= 200 && upstreamStatus < 400,
      status: upstreamStatus,
      url: response.headers.get("x-rml-final-url") || url,
      contentType: response.headers.get("x-rml-upstream-content-type")
        || response.headers.get("content-type") || "",
      text,
      transport: recoveryTransport === "depop-reader" ? "reader" : "frontend-api",
      recoveryTransport,
    };
    } finally {
      merged.cleanup();
    }
  });
}

async function directFetchText(url: string, signal?: AbortSignal): Promise<TextResponse> {
  const merged = mergeAbortSignals(signal, DIRECT_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      redirect: "follow",
      cache: "no-store",
      signal: merged.signal,
      headers: {
        Accept: "application/json,text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.7",
      },
    });
    const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
    return {
      ok: response.ok,
      status: response.status,
      url: response.url || url,
      contentType: response.headers.get("content-type") || "",
      text,
      transport: "direct",
    };
  } finally {
    merged.cleanup();
  }
}

function grailedIndexHosts(appId: string) {
  const normalized = appId.toLowerCase();
  return [
    `${normalized}-dsn.algolia.net`,
    `${normalized}.algolia.net`,
    `${normalized}-1.algolianet.com`,
    `${normalized}-2.algolianet.com`,
    `${normalized}-3.algolianet.com`,
  ];
}

function grailedSearchPayload(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const root = value as Record<string, unknown>;
  const results = Array.isArray(root.results) ? root.results : [];
  return results[0] && typeof results[0] === "object" && !Array.isArray(results[0])
    ? results[0] as Record<string, unknown>
    : root;
}

function grailedSearchMeta(text: string) {
  try {
    const payload = grailedSearchPayload(JSON.parse(text));
    const hits = Array.isArray(payload.hits) ? payload.hits.length : 0;
    const candidates = Array.isArray(payload.candidates) ? payload.candidates.length : 0;
    const page = Math.max(0, Number(payload.page) || 0);
    const nbPages = Math.max(0, Number(payload.nbPages) || 0);
    const pageSize = Math.max(1, Number(payload.pageSize) || MARKETPLACE_PAGE_SIZE);
    // Raw Algolia nbHits can represent a broad historical corpus. Only show the
    // validated floor returned by our API, or the rows actually present in a
    // direct browser fallback.
    const total = payload.totalIsValidatedFloor === true
      ? Math.max(0, Number(payload.nbHits) || 0)
      : page * pageSize + hits;
    const hasMore = typeof payload.hasMore === "boolean" ? payload.hasMore : page + 1 < nbPages;
    return { total, hits, candidates, page, nbPages, pageSize, hasMore, partial: payload.partial === true };
  } catch {
    return { total: 0, hits: 0, candidates: 0, page: 0, nbPages: 0, pageSize: MARKETPLACE_PAGE_SIZE, hasMore: false, partial: true };
  }
}

function grailedAlgoliaParams(query: string, page: number) {
  const cleaned = query.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
  const exactQuery = cleaned.includes(" ") ? `"${cleaned}"` : cleaned;
  return new URLSearchParams({
    query: exactQuery,
    page: String(page),
    hitsPerPage: String(MARKETPLACE_PAGE_SIZE),
    typoTolerance: "min",
    advancedSyntax: "true",
    removeWordsIfNoResults: "none",
    queryType: "prefixLast",
    distinct: "true",
    getRankingInfo: "true",
    attributesToRetrieve: "*",
  }).toString();
}

async function directGrailedAlgoliaFetch(
  config: GrailedPublicConfig,
  query: string,
  page: number,
  mode: "active" | "sold",
  signal: AbortSignal,
): Promise<TextResponse | null> {
  const index = mode === "sold" ? config.soldIndex : config.activeIndex;
  const url = `https://www.grailed.com/${mode === "sold" ? "sold" : "shop"}?query=${encodeURIComponent(query)}&page=${page + 1}`;
  for (const host of grailedIndexHosts(config.appId).slice(0, 3)) {
    try {
      const response = await fetch(`https://${host}/1/indexes/*/queries`, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        redirect: "follow",
        cache: "no-store",
        signal,
        headers: {
          Accept: "application/json",
          "content-type": "application/json",
          "x-algolia-application-id": config.appId,
          "x-algolia-api-key": config.apiKey,
        },
        body: JSON.stringify({
          requests: [{ indexName: index, params: grailedAlgoliaParams(query, page) }],
        }),
      });
      const raw = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
      if (!response.ok) continue;
      const parsed = JSON.parse(raw) as unknown;
      const payload = grailedSearchPayload(parsed);
      return {
        ok: true,
        status: response.status,
        url,
        contentType: response.headers.get("content-type") || "application/json",
        text: JSON.stringify(payload),
        transport: "grailed-algolia",
      };
    } catch {
      // Try the next standard Algolia host.
    }
  }
  return null;
}

async function frontendGrailedAlgoliaFetch(
  config: GrailedPublicConfig,
  query: string,
  page: number,
  mode: "active" | "sold",
  signal?: AbortSignal,
): Promise<TextResponse> {
  const merged = mergeAbortSignals(signal, DIRECT_TIMEOUT_MS + 7_000);
  const url = `https://www.grailed.com/${mode === "sold" ? "sold" : "shop"}?query=${encodeURIComponent(query)}&page=${page + 1}`;
  try {
    let apiResponse: TextResponse | null = null;
    try {
      const response = await fetch("/api/grailed-search", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        signal: merged.signal,
        headers: { "content-type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          query, page, mode,
          index: mode === "sold" ? config.soldIndex : config.activeIndex,
          appId: config.appId,
          apiKey: config.apiKey,
        }),
      });
      const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
      const upstreamStatus = Number(response.headers.get("x-rml-upstream-status") || (response.ok ? "200" : "0")) || 0;
      apiResponse = {
        ok: response.ok && upstreamStatus >= 200 && upstreamStatus < 300 && !grailedSearchMeta(text).partial,
        status: upstreamStatus || response.status,
        url,
        contentType: response.headers.get("content-type") || "application/json",
        text: response.ok ? text : JSON.stringify({ hits: [], candidates: [], page, nbHits: 0, partial: true }),
        transport: "grailed-algolia",
      };
      if (apiResponse.ok) return apiResponse;
    } catch {
      // The browser-side public index request below is the extension-free fallback.
    }

    const direct = await directGrailedAlgoliaFetch(config, query, page, mode, merged.signal);
    if (direct) return direct;
    return apiResponse || {
      ok: false,
      status: 0,
      url,
      contentType: "application/json",
      text: JSON.stringify({ hits: [], candidates: [], page, nbHits: 0, partial: true }),
      transport: "grailed-algolia",
    };
  } finally {
    merged.cleanup();
  }
}

function jinaApiKey() {
  try {
    return localStorage.getItem(JINA_KEY_STORAGE)?.trim() || "";
  } catch {
    return "";
  }
}

async function readerFetchText(url: string, signal?: AbortSignal): Promise<TextResponse> {
  const key = jinaApiKey();
  if (!key) throw new Error("Readable-page fallback is disabled until a Jina API key is configured.");
  const merged = mergeAbortSignals(signal, READER_TIMEOUT_MS);
  const readerUrl = `https://r.jina.ai/${url}`;
  try {
    const response = await fetch(readerUrl, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      redirect: "follow",
      signal: merged.signal,
      headers: {
        Accept: "text/plain,application/json;q=0.9,*/*;q=0.5",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        "X-Return-Format": "markdown",
      },
    });
    const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
    return {
      ok: response.ok,
      status: response.status,
      url,
      contentType: response.headers.get("content-type") || "text/plain",
      text,
      transport: "reader",
    };
  } finally {
    merged.cleanup();
  }
}

async function fetchReadableText(
  url: string,
  signal?: AbortSignal,
  options: { allowReader?: boolean } = {},
): Promise<TextResponse> {
  const failures: string[] = [];

  // The same-origin frontend API is the primary transport for every supported
  // marketplace, including Depop. The API performs the official-page request
  // and applies its own Depop readable/indexed fallbacks when the origin returns
  // a challenge page, so no browser extension or background tab is required.
  try {
    const relayed = await frontendApiFetchText(url, signal);
    if (relayed.ok && relayed.text.trim()) return relayed;
    failures.push(`marketplace API upstream HTTP ${relayed.status}`);
  } catch (error) {
    failures.push(error instanceof Error ? error.message : "frontend marketplace API unavailable");
  }

  // Only attempt page-origin fetches for hosts known to permit CORS. Depop,
  // Grailed and the other marketplace sites remain API-only in the frontend.
  if (directBrowserFetchAllowed(url)) {
    try {
      const direct = await directFetchText(url, signal);
      if (direct.ok && direct.text.trim()) return direct;
      failures.push(`direct HTTP ${direct.status}`);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "direct fetch blocked");
    }
  }

  // Preserve the user-configurable Jina reader as a final client-side fallback.
  // Depop normally reaches the same reader through /api/listings first, so this
  // path is only used when the frontend API itself is unavailable.
  if (options.allowReader !== false && jinaApiKey()) {
    try {
      const reader = await readerFetchText(url, signal);
      if (reader.ok && reader.text.trim()) return reader;
      failures.push(`reader HTTP ${reader.status}`);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "reader unavailable");
    }
  }

  throw new Error(failures.filter(Boolean).join("; ") || "No marketplace-results transport succeeded.");
}

function walkJson(value: unknown, visit: (record: Record<string, unknown>) => void) {
  const queue: unknown[] = [value];
  const seen = new Set<object>();
  let count = 0;
  while (queue.length && count < 12_000) {
    const current = queue.shift();
    count += 1;
    if (!current || typeof current !== "object") continue;
    if (seen.has(current as object)) continue;
    seen.add(current as object);
    if (Array.isArray(current)) {
      queue.push(...current.slice(0, 2_000));
      continue;
    }
    const record = current as Record<string, unknown>;
    visit(record);
    queue.push(...Object.values(record).slice(0, 400));
  }
}

function recordValue(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  const entries = new Map(Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]));
  for (const key of keys) {
    const value = entries.get(key.toLowerCase());
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function recordText(record: Record<string, unknown>, keys: string[]) {
  const value = recordValue(record, keys);
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function marketplaceRecordWithUrl(
  record: Record<string, unknown>,
  marketplace: Marketplace,
) {
  const enriched = { ...record };
  const assignAlias = (target: string, keys: string[]) => {
    if (enriched[target] !== undefined && enriched[target] !== null && String(enriched[target]).trim()) return;
    const value = recordValue(record, keys);
    if (value !== undefined && value !== null && String(value).trim()) enriched[target] = value;
  };
  assignAlias("title", ["ClearTitle", "ItemTitle", "ProductTitle", "TranslatedTitle", "GoodsName", "Name"]);
  assignAlias("itemCode", ["ItemCode", "ProductCode", "AuctionId", "WatchCode"]);
  assignAlias("imageUrl", ["PreviewImageUrl", "ImageUrl", "ImageURL", "ThumbnailUrl", "ItemImage"]);
  assignAlias("description", ["Description", "ItemDescription", "StoreName"]);
  if (marketplace === "Poshmark") {
    assignAlias("image", ["cover_shot", "coverShot", "picture"]);
    assignAlias("price", ["listing_price", "price_amount", "priceAmount"]);
    assignAlias("size", ["size_name", "sizeName"]);
  }
  if (marketplace === "Bunjang") {
    assignAlias("title", ["productName", "name", "product_name"]);
    assignAlias("itemCode", ["pid", "productId", "product_id"]);
    assignAlias("image", ["imageUrl", "productImage", "product_image", "image_url"]);
  }
  assignAlias("storeId", ["StoreId", "StoreID", "ShopId"]);
  assignAlias("storeName", ["StoreName", "Marketplace", "Source"]);
  const priceControl = recordText(record, ["PriceTextControl", "priceTextControl", "PriceHtml", "priceHtml"]);
  if (!recordValue(enriched, ["price", "currentPrice", "priceValue"]) && priceControl) {
    const dataPrices: Array<[string, RegExp]> = [
      ["JPY", /data-(?:jpy|yen)=["']([\d,.]+)["']/i],
      ["USD", /data-(?:usd|dollar)=["']([\d,.]+)["']/i],
      ["EUR", /data-eur=["']([\d,.]+)["']/i],
    ];
    for (const [currency, pattern] of dataPrices) {
      const amount = Number.parseFloat(priceControl.match(pattern)?.[1]?.replaceAll(",", "") || "0");
      if (Number.isFinite(amount) && amount > 0) {
        enriched.price = amount;
        enriched.currency = currency;
        break;
      }
    }
    if (!enriched.price) {
      const parsed = priceFromPublicText(priceControl.replace(/<[^>]+>/g, " "));
      if (parsed.amount) {
        enriched.price = parsed.amount;
        enriched.currency = parsed.currency || "JPY";
      }
    }
  }
  if (marketplace === "Grailed") {
    const prettyPath = recordText(enriched, ["pretty_path", "prettyPath"]);
    if (!recordText(enriched, ["url", "web_url", "path"]) && prettyPath) enriched.url = prettyPath;
    const cover = enriched.cover_photo && typeof enriched.cover_photo === "object"
      ? enriched.cover_photo as Record<string, unknown>
      : enriched.coverPhoto && typeof enriched.coverPhoto === "object"
        ? enriched.coverPhoto as Record<string, unknown> : undefined;
    if (!recordText(enriched, ["image", "image_url", "imageUrl"]) && cover) {
      enriched.image = recordText(cover, ["url", "original_url", "originalUrl"]);
    }
    if (!recordText(enriched, ["brand"]) && Array.isArray(enriched.designers)) {
      const designers = enriched.designers.map((value) => value && typeof value === "object"
        ? recordText(value as Record<string, unknown>, ["name", "title"]) : String(value || "").trim())
        .filter(Boolean).join(" × ");
      if (designers) enriched.brand = designers;
    }
  }
  const existing = recordText(enriched, [
    "url", "web_url", "path", "productUrl", "product_url", "itemUrl", "item_url",
    "detailUrl", "detail_url", "shareUrl", "share_url", "href", "link", "targetUrl",
    "pretty_path", "prettyPath",
  ]);
  if (existing) return enriched;

  const id = recordText(enriched, [
    "itemCode", "ItemCode", "item_code", "productCode", "ProductCode", "auctionId", "AuctionId", "auction_id", "productId", "product_id",
    "itemId", "item_id", "objectID", "id",
  ]);
  const storeId = recordText(enriched, ["storeId", "StoreId", "store_id", "shopId", "shop_id"]);
  const storeName = recordText(enriched, ["storeName", "StoreName", "store_name", "store", "source", "marketplace"]);
  if (!id) return enriched;

  if (marketplace === "Poshmark" && /^[a-f0-9]{24}$/i.test(id) && recordText(enriched, ["title", "name"])) {
    enriched.url = `https://poshmark.com/listing/${id}`;
  } else if (marketplace === "Bunjang" && /^\d+$/.test(id) && recordText(enriched, ["title", "name", "productName"])) {
    enriched.url = `https://globalbunjang.com/product/${id}`;
  } else if (marketplace === "Grailed") {
    if (!isGrailedListingRecord(enriched)) return enriched;
    const slug = recordText(enriched, ["slug"]);
    enriched.url = `/listings/${id}${slug ? `-${slug.replace(new RegExp(`^${id}-?`), "")}` : ""}`;
  } else if (marketplace === "Mercari Japan"
    && (storeId === "27" || /mercari/i.test(storeName) || (!storeId && !storeName))) {
    enriched.url = zenMarketCanonicalUrl("Mercari Japan", id);
  } else if (marketplace === "Rakuten"
    && (storeId === "0" || /rakuten/i.test(storeName) || (!storeId && !storeName))) {
    enriched.url = zenMarketCanonicalUrl("Rakuten", id);
  } else if (marketplace === "JDirectItems Auction"
    && (storeId === "28" || /auction|yahoo|jdirect/i.test(storeName) || (!storeId && !storeName))) {
    enriched.url = zenMarketCanonicalUrl("JDirectItems Auction", id);
  } else if (marketplace === "Rakuten Rakuma"
    && (storeId === "25" || /rakuma|fril/i.test(storeName) || (!storeId && !storeName))) {
    enriched.url = zenMarketCanonicalUrl("Rakuten Rakuma", id);
  }
  return enriched;
}

export function canonicalListingUrl(value: string, marketplace: Marketplace, base: string) {
  const absolute = absoluteUrl(value, base);
  if (!absolute) return "";
  try {
    const parsed = new URL(absolute);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;
    if (parsed.protocol !== "https:") return "";
    const hostMatches = (domain: string) => host === domain || host.endsWith(`.${domain}`);

    if (marketplace === "Depop") {
      const slug = path.match(/^\/products\/([^/]+)\/?$/i)?.[1] || "";
      if (!hostMatches("depop.com") || !slug.includes("-") || !/-[a-z0-9]{4,12}$/i.test(slug)) return "";
      parsed.search = "";
      parsed.hash = "";
      if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
    } else if (marketplace === "Grailed") {
      if (!hostMatches("grailed.com") || !/\/listings\//i.test(path)) return "";
    } else if (marketplace === "Poshmark") {
      if (!hostMatches("poshmark.com") || !/\/listing\//i.test(path)) return "";
    } else if (marketplace === "Mercari Japan") {
      const directMercari = host === "jp.mercari.com" && /(?:\/en)?\/item\/m\d+/i.test(path);
      const zenMarketMercari = hostMatches("zenmarket.jp")
        && /mercari(?:product)?\.aspx/i.test(path)
        && [...parsed.searchParams.keys()].some((key) => /item|code|id/i.test(key));
      if (!directMercari && !zenMarketMercari) return "";
      if (directMercari) parsed.search = "";
      else parsed.pathname = "/mercariproduct.aspx";
    } else if (marketplace === "Rakuten") {
      const valid = (hostMatches("zenmarket.jp") && /rakutenproduct\.aspx/i.test(path))
        || (host === "item.rakuten.co.jp" && path.split("/").filter(Boolean).length >= 2);
      if (!valid) return "";
      if (hostMatches("zenmarket.jp")) parsed.pathname = "/rakutenproduct.aspx";
    } else if (marketplace === "JDirectItems Auction") {
      const valid = (hostMatches("zenmarket.jp") && /(?:auction|yahoo).*\.aspx/i.test(path)
          && [...parsed.searchParams.keys()].some((key) => /item|code|id|auction/i.test(key)))
        || (hostMatches("auctions.yahoo.co.jp") && /\/auction\//i.test(path));
      if (!valid) return "";
      if (hostMatches("zenmarket.jp")) parsed.pathname = "/auction.aspx";
    } else if (marketplace === "Rakuten Rakuma") {
      const valid = (hostMatches("zenmarket.jp") && /rakuma.*\.aspx/i.test(path)
          && [...parsed.searchParams.keys()].some((key) => /item|code|id/i.test(key)))
        || (host === "item.fril.jp" && path.length > 1)
        || (hostMatches("fril.jp") && /\/(?:shop|item)\//i.test(path));
      if (!valid) return "";
      if (hostMatches("zenmarket.jp")) parsed.pathname = "/rakumaproduct.aspx";
    } else if (marketplace === "Bunjang") {
      if (!hostMatches("globalbunjang.com") || !/(?:product|products|item)\//i.test(path)) return "";
    }

    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "scid", "ref", "source"]) {
      parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

function marketplaceImage(value: string, marketplace: Marketplace, base: string) {
  const image = safeImage(value, base);
  if (!image) return "";
  try {
    const parsed = new URL(image);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (marketplace === "Depop") {
      if (!isDepopListingImageUrl(parsed.toString())) return "";
    }
    if (marketplace === "Grailed") {
      if (!isGrailedListingImageUrl(parsed.toString())) return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

export function partialFromRecord(record: Record<string, unknown>, marketplace: Marketplace, base: string) {
  if (marketplace === "Grailed" && !isGrailedListingRecord(record)) return null;
  const enriched = marketplaceRecordWithUrl(record, marketplace);
  const normalized = normalizePublicListingRecord(enriched, marketplace, base);
  if (!normalized) return null;
  const url = canonicalListingUrl(normalized.rawUrl, marketplace, base);
  if (!url) return null;
  const image = marketplaceImage(normalized.image, marketplace, base);
  const price = toUsd(normalized.amount, normalized.currency);
  return {
    id: `${marketplace}-${url}`,
    marketplace,
    title: normalized.title,
    brand: normalized.brand || "Unspecified",
    price,
    shipping: 0,
    condition: normalized.condition || (price > 0 ? "Check listing" : `Price unavailable — open ${marketplace}`),
    size: normalized.size || "Unknown",
    articleType: inferApparelType(normalized.title, `${normalized.category} ${normalized.description}`),
    image,
    url,
    description: [
      normalized.description,
      normalized.amount > 0 && normalized.currency && normalized.currency !== "USD"
        ? `Original price ${normalized.amount.toLocaleString("en-US")} ${normalized.currency}; displayed USD value is an estimate.`
        : "",
    ].filter(Boolean).join(" "),
    live: true,
  } satisfies Partial<Listing>;
}

function isCompleteDepopListing(listing: Partial<Listing>) {
  const url = canonicalListingUrl(String(listing.url || ""), "Depop", "https://www.depop.com/");
  const title = String(listing.title || "").trim();
  const image = String(listing.image || "").trim();
  return Boolean(url)
    && title.length >= 3
    && !/^(?:depop|depop listing|marketplace listing|untitled listing)$/i.test(title)
    && Number(listing.price) > 0
    && isDepopListingImageUrl(image);
}

function isCompleteGrailedListing(listing: Partial<Listing>) {
  const url = canonicalListingUrl(String(listing.url || ""), "Grailed", "https://www.grailed.com/");
  const title = String(listing.title || "").trim();
  const image = String(listing.image || "").trim();
  return Boolean(url)
    && title.length >= 3
    && !/^(?:grailed|marketplace|untitled|listing)(?: listing)?$/i.test(title)
    && Number(listing.price) > 0
    && isGrailedListingImageUrl(image);
}

function recordsFromJson(value: unknown, marketplace: Marketplace, base: string) {
  const output: Partial<Listing>[] = [];
  walkJson(value, (record) => {
    const item = partialFromRecord(record, marketplace, base);
    if (item) output.push(item);
  });
  return output;
}

function balancedJsonAt(source: string, start: number) {
  const opening = source[start];
  const closing = opening === "{" ? "}" : opening === "[" ? "]" : "";
  if (!closing) return "";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < source.length && index - start < 1_800_000; index += 1) {
    const char = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === opening) depth += 1;
    else if (char === closing) {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return "";
}

function jsonPayloadsFromScript(content: string) {
  const payloads: unknown[] = [];
  const tryParse = (candidate: string) => {
    try { payloads.push(JSON.parse(candidate)); } catch { /* not standalone JSON */ }
  };
  tryParse(content.trim());

  for (const match of content.matchAll(/(?:window\.)?(?:__NEXT_DATA__|__INITIAL_STATE__|__APOLLO_STATE__|__PRELOADED_STATE__)\s*=\s*/g)) {
    const from = (match.index || 0) + match[0].length;
    const start = content.slice(from).search(/[\[{]/);
    if (start >= 0) {
      const candidate = balancedJsonAt(content, from + start);
      if (candidate) tryParse(candidate);
    }
  }

  const decodedFlight: string[] = [];
  for (const match of content.matchAll(/self\.__next_f\.push\(\[\d+,\s*("(?:\\.|[^"\\])*")\s*\]\)/g)) {
    try { decodedFlight.push(JSON.parse(match[1])); } catch { /* malformed flight line */ }
  }
  for (const source of decodedFlight) {
    const normalized = source.replaceAll("\\u002F", "/").replaceAll("\\/", "/");
    for (let index = 0, found = 0; index < normalized.length && found < 80; index += 1) {
      if (normalized[index] !== "{" && normalized[index] !== "[") continue;
      const candidate = balancedJsonAt(normalized, index);
      if (!candidate || !/(?:\/products\/|\/listings\/|\/listing\/|item\.rakuten|rakutenproduct|itemCode|productId|itemId)/i.test(candidate)) continue;
      tryParse(candidate);
      index += candidate.length - 1;
      found += 1;
    }
  }
  return payloads;
}

function parseJsonScripts(document: Document, marketplace: Marketplace, base: string) {
  const output: Partial<Listing>[] = [];
  for (const script of document.querySelectorAll("script")) {
    const content = script.textContent?.trim();
    if (!content || content.length > 2_000_000) continue;
    const type = script.getAttribute("type") || "";
    if (!/json/i.test(type) && script.id !== "__NEXT_DATA__"
      && !/(?:__next_f|__INITIAL_STATE__|__APOLLO_STATE__|itemListElement|itemCode|mercari|\/products\/|\/listings\/|\/listing\/|item\.rakuten)/i.test(content)) continue;
    for (const payload of jsonPayloadsFromScript(content)) {
      output.push(...recordsFromJson(payload, marketplace, base));
    }
  }
  return output;
}

function marketplaceHrefPattern(marketplace: Marketplace) {
  if (marketplace === "Depop") return /\/products\//i;
  if (marketplace === "Grailed") return /\/listings\//i;
  if (marketplace === "Poshmark") return /\/listing\//i;
  if (marketplace === "Mercari Japan") return /(?:\/item\/|mercari(?:product)?\.aspx)/i;
  if (marketplace === "JDirectItems Auction") return /(?:auction|yahoo|product\.aspx|auctionproduct\.aspx)/i;
  if (marketplace === "Rakuten") return /(?:rakutenproduct\.aspx|item\.rakuten\.co\.jp)/i;
  if (marketplace === "Rakuten Rakuma") return /(?:rakuma|fril\.jp\/shop|fril\.jp\/item)/i;
  if (marketplace === "Bunjang") return /(?:product|products|item)\//i;
  return /./;
}

function bestImageFromElement(root: Element, marketplace: Marketplace, base: string) {
  const candidates: string[] = [];
  for (const image of root.querySelectorAll("img")) {
    const srcset = image.getAttribute("srcset") || image.getAttribute("data-srcset") || "";
    candidates.push(...srcset.split(",").map((entry) => entry.trim().split(/\s+/)[0]).filter(Boolean));
    candidates.push(
      image.getAttribute("src") || "",
      image.getAttribute("data-src") || "",
      image.getAttribute("data-original") || "",
      image.getAttribute("data-lazy-src") || "",
    );
  }
  for (const candidate of candidates.reverse()) {
    const image = marketplaceImage(candidate, marketplace, base);
    if (image) return image;
  }
  return "";
}

function bestPublicImageFromElement(root: Element, base: string) {
  const candidates: string[] = [];
  for (const image of root.querySelectorAll("img")) {
    const srcset = image.getAttribute("srcset") || image.getAttribute("data-srcset") || "";
    candidates.push(...srcset.split(",").map((entry) => entry.trim().split(/\s+/)[0]).filter(Boolean));
    candidates.push(
      image.getAttribute("src") || "",
      image.getAttribute("data-src") || "",
      image.getAttribute("data-original") || "",
      image.getAttribute("data-lazy-src") || "",
    );
  }
  for (const candidate of candidates.reverse()) {
    const image = safeImage(candidate, base);
    if (image) return image;
  }
  return "";
}

function textFromSelector(root: Element, selectors: string) {
  return (root.querySelector(selectors)?.textContent || "").replace(/\s+/g, " ").trim();
}

function listingContainerForAnchor(anchor: HTMLAnchorElement, marketplace: Marketplace) {
  if (marketplace === "Depop") {
    // Depop nests the link inside a productImageContainer. Selecting the nearest
    // generic [class*=product] ancestor stops before the sibling price/brand
    // fields. The card/list item contains all required product evidence.
    return anchor.closest("li,[class*='productCardRoot'],[data-testid*='product-card'],article") || anchor;
  }
  return anchor.closest("article,li,[data-testid],[data-item-id],[data-product-id],[class*='card'],[class*='item'],[class*='product']") || anchor;
}

function lastUsdPrice(value: string) {
  const matches = [...value.matchAll(/(?:USD|US\$|\$)\s*([\d,.]+)/gi)]
    .map((match) => Number.parseFloat(match[1].replaceAll(",", "")))
    .filter((amount) => Number.isFinite(amount) && amount > 0);
  return matches.at(-1) || 0;
}

function listingFromAnchor(anchor: HTMLAnchorElement, marketplace: Marketplace, base: string) {
  const url = canonicalListingUrl(anchor.getAttribute("href") || "", marketplace, base);
  if (!url || !marketplaceHrefPattern(marketplace).test(url)) return null;
  const container = listingContainerForAnchor(anchor, marketplace);
  const visibleText = (container.textContent || anchor.textContent || "").replace(/\s+/g, " ").trim();
  const title = (
    anchor.getAttribute("aria-label") || anchor.getAttribute("title") ||
    textFromSelector(container, "h1,h2,h3,h4,[data-testid*='title'],[class*='title'],[class*='name']") ||
    container.querySelector("img")?.getAttribute("alt") || visibleText
  ).replace(/\s+/g, " ").trim().slice(0, 320);
  if (!title || title.length < 3) return null;
  const publicPrice = priceFromPublicText(visibleText);
  const defaultCurrency = ["Rakuten", "Rakuten Rakuma", "JDirectItems Auction", "Mercari Japan"].includes(marketplace)
    ? "JPY" : marketplace === "Bunjang" ? "KRW" : "USD";
  const price = marketplace === "Depop"
    ? lastUsdPrice(visibleText) || toUsd(publicPrice.amount, publicPrice.currency || defaultCurrency)
    : toUsd(publicPrice.amount, publicPrice.currency || defaultCurrency);
  const image = bestImageFromElement(container, marketplace, base);
  const brand = textFromSelector(container, "[class*='brand'],[data-testid*='brand']") || "Unspecified";
  const size = textFromSelector(container, "[class*='size'],[data-testid*='size']") || "Unknown";
  const conditionText = textFromSelector(container, "[class*='condition'],[data-testid*='condition']");
  if (marketplace === "Depop" && (!image || price <= 0 || /^(?:depop|depop listing|listing)$/i.test(title))) return null;
  if (marketplace === "Grailed" && (!image || price <= 0 || /^(?:grailed|listing)$/i.test(title))) return null;
  return {
    id: `${marketplace}-${url}`,
    marketplace,
    title,
    brand,
    price,
    shipping: 0,
    condition: conditionText || (price > 0 ? "Check listing" : `Price unavailable — open ${marketplace}`),
    size,
    articleType: inferApparelType(title, visibleText),
    image,
    url,
    description: visibleText.slice(0, 900) || "Public listing link discovered in the marketplace page source.",
    live: true,
  } satisfies Partial<Listing>;
}


function embeddedListingPathPattern(marketplace: Marketplace) {
  if (marketplace === "Depop") return /(?:https?:\/\/[^"'\s<>]+)?\/products\/[a-z0-9_-]+\/?/gi;
  if (marketplace === "Grailed") return /(?:https?:\/\/[^"'\s<>]+)?\/listings\/\d+[^"'\s<>]*/gi;
  if (marketplace === "Poshmark") return /(?:https?:\/\/[^"'\s<>]+)?\/listing\/[a-z0-9_-]+[^"'\s<>]*/gi;
  if (marketplace === "Mercari Japan") return /(?:https?:\/\/(?:jp\.mercari\.com\/(?:en\/)?item\/m\d+|zenmarket\.jp\/[^"\'\s<>]*mercari(?:product)?\.aspx\?[^"\'\s<>]+))/gi;
  if (marketplace === "Rakuten") return /https?:\/\/(?:item\.rakuten\.co\.jp\/[^"'\s<>]+|zenmarket\.jp\/[^"'\s<>]*rakutenproduct\.aspx\?[^"'\s<>]+)/gi;
  if (marketplace === "JDirectItems Auction") return /https?:\/\/(?:auctions\.yahoo\.co\.jp\/auction\/[^"'\s<>]+|zenmarket\.jp\/[^"'\s<>]*(?:auction|yahoo)[^"'\s<>]*\.aspx\?[^"'\s<>]+)/gi;
  if (marketplace === "Rakuten Rakuma") return /https?:\/\/(?:item\.fril\.jp\/[^"'\s<>]+|fril\.jp\/(?:shop|item)\/[^"'\s<>]+|zenmarket\.jp\/[^"'\s<>]*rakuma[^"'\s<>]*\.aspx\?[^"'\s<>]+)/gi;
  if (marketplace === "Bunjang") return /(?:https?:\/\/[^"'\s<>]+)?\/(?:product|products|item)\/[a-z0-9_-]+/gi;
  return /$a/gi;
}

function parseEmbeddedSourceLinks(source: string, marketplace: Marketplace, base: string) {
  const normalized = source
    .replaceAll("\\u002F", "/")
    .replaceAll("\\/", "/")
    .replaceAll("&amp;", "&")
    .replaceAll('\\"', '"');
  const output: Partial<Listing>[] = [];
  const pattern = embeddedListingPathPattern(marketplace);
  let count = 0;
  for (const match of normalized.matchAll(pattern)) {
    if (count >= 120) break;
    const url = canonicalListingUrl(match[0], marketplace, base);
    if (!url) continue;
    const index = match.index || 0;
    const context = normalized.slice(Math.max(0, index - 1_500), Math.min(normalized.length, index + 2_500));
    const title = (
      context.match(/"(?:display_?title|product_?name|item_?name|itemTitle|productTitle|title|name)"\s*:\s*"([^"\n]{3,320})"/i)?.[1]
      || context.match(/(?:aria-label|title|alt)\s*=\s*"([^"]{3,320})"/i)?.[1]
      || `${marketplace} listing`
    ).replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
      .replace(/\\n/g, " ").replace(/\s+/g, " ").trim();
    const priceInfo = priceFromPublicText(context);
    const currency = priceInfo.currency || (["Rakuten", "Rakuten Rakuma", "JDirectItems Auction", "Mercari Japan"].includes(marketplace)
      ? "JPY" : marketplace === "Bunjang" ? "KRW" : "USD");
    const imageRaw = context.match(/"(?:imageUrl|image_url|thumbnailUrl|thumbnail_url|cover_image|image|thumbnail|src)"\s*:\s*"(https?:\/\/[^"\s]+)"/i)?.[1]
      || context.match(/<img\b[^>]*(?:src|data-src|data-original)\s*=\s*"([^"]+)"/i)?.[1]
      || "";
    const image = marketplaceImage(imageRaw, marketplace, base);
    if (marketplace === "Depop" && (!image || !priceInfo.amount || /^(?:depop|depop listing|listing)$/i.test(title))) continue;
    if (marketplace === "Grailed" && (!image || !priceInfo.amount || /^(?:grailed|grailed listing|listing)$/i.test(title))) continue;
    output.push({
      id: `${marketplace}-${url}`,
      marketplace,
      title,
      brand: "Unspecified",
      price: toUsd(priceInfo.amount, currency),
      shipping: 0,
      condition: priceInfo.amount ? "Check listing" : `Price unavailable — open ${marketplace}`,
      size: "Unknown",
      articleType: inferApparelType(title, context),
      image,
      url,
      description: context.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 900),
      live: true,
    });
    count += 1;
  }
  return output;
}

function parseHtml(text: string, marketplace: Marketplace, base: string) {
  const document = new DOMParser().parseFromString(text, "text/html");
  const output = parseJsonScripts(document, marketplace, base);
  for (const anchor of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const listing = listingFromAnchor(anchor, marketplace, base);
    if (listing) output.push(listing);
  }
  output.push(...parseEmbeddedSourceLinks(text, marketplace, base));

  if (!output.length) {
    const rawCanonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href
      || document.querySelector<HTMLMetaElement>('meta[property="og:url"]')?.content || base;
    const canonical = canonicalListingUrl(rawCanonical, marketplace, base);
    const title = document.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content
      || document.querySelector<HTMLMetaElement>('meta[name="twitter:title"]')?.content
      || document.querySelector("h1")?.textContent || document.title;
    const image = marketplaceImage(
      document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content
        || document.querySelector<HTMLMetaElement>('meta[name="twitter:image"]')?.content || "",
      marketplace, canonical || base,
    );
    const priceAmount = document.querySelector<HTMLMetaElement>('meta[property="product:price:amount"]')?.content || "";
    const priceCurrency = document.querySelector<HTMLMetaElement>('meta[property="product:price:currency"]')?.content || "";
    const priceText = `${priceCurrency} ${priceAmount} ${document.body.textContent || ""}`;
    const publicPrice = priceFromPublicText(priceText);
    if (title && canonical) {
      output.push({
        id: `${marketplace}-${canonical}`,
        marketplace,
        title: title.replace(/\s+/g, " ").trim(),
        brand: "Unspecified",
        price: toUsd(publicPrice.amount, publicPrice.currency),
        shipping: 0,
        condition: publicPrice.amount ? "Check listing" : `Price unavailable — open ${marketplace}`,
        size: "Unknown",
        articleType: inferApparelType(title, document.body.textContent || ""),
        image,
        url: canonical,
        description: document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content
          || document.querySelector<HTMLMetaElement>('meta[property="og:description"]')?.content || "Public product page.",
        live: true,
      });
    }
  }
  return output;
}

function depopMarkdownListings(text: string, base: string) {
  return parseDepopReaderMarkdown(text)
    .map((record) => partialFromRecord(record as unknown as Record<string, unknown>, "Depop", base))
    .filter(Boolean) as Partial<Listing>[];
}

function grailedAlgoliaListings(text: string, mode: "active" | "sold", base: string) {
  try {
    const payload = grailedSearchPayload(JSON.parse(text));
    const rawHits = (Array.isArray(payload.hits) ? payload.hits : [])
      .filter((hit): hit is Record<string, unknown> => Boolean(hit) && typeof hit === "object" && !Array.isArray(hit));
    const strict = rawHits
      .map((hit) => grailedHitToRecord(hit, mode))
      .filter(Boolean)
      .map((record) => partialFromRecord(record as Record<string, unknown>, "Grailed", base))
      .filter((listing) => Boolean(listing) && isCompleteGrailedListing(listing as Partial<Listing>)) as Partial<Listing>[];
    const rawCandidates = rawHits.flatMap((hit) => {
      const id = String(hit.id || hit.objectID || "").trim();
      const title = String(hit.title || hit.display_title || hit.displayTitle || hit.name || "").trim();
      const explicit = String(hit.url || hit.web_url || hit.webUrl || hit.pretty_path || hit.prettyPath || hit.path || "").trim();
      const slug = String(hit.slug || "").replace(new RegExp(`^${id}-?`), "");
      const url = canonicalListingUrl(explicit || (id ? `/listings/${id}${slug ? `-${slug}` : ""}` : ""), "Grailed", base);
      const strongSignals = [
        Number(hit.price || hit.sold_price || hit.soldPrice || 0) > 0,
        Boolean(hit.designers || hit.designer_names || hit.designerNames || hit.brand),
        Boolean(hit.category || hit.category_path || hit.categoryPath || hit.subcategory),
        Boolean(hit.created_at || hit.createdAt || hit.sold_at || hit.soldAt),
        Boolean(hit.pretty_path || hit.prettyPath || hit.slug),
      ].filter(Boolean).length;
      if (!/^\d+$/.test(id) || !url || title.length < 3 || strongSignals < 2) return [];
      return [{ id, title, url } as Record<string, unknown>];
    });
    const candidates = [
      ...(Array.isArray(payload.candidates) ? payload.candidates : []),
      ...rawCandidates,
    ]
      .filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value))
      .flatMap((candidate) => {
        const url = canonicalListingUrl(String(candidate.url || ""), "Grailed", base);
        const title = String(candidate.title || "").trim();
        if (!url || title.length < 3) return [];
        return [{
          id: `Grailed-${url}`,
          marketplace: "Grailed" as Marketplace,
          title,
          brand: "Unspecified",
          price: 0,
          shipping: 0,
          condition: "Check listing",
          size: "Unknown",
          articleType: inferApparelType(title, ""),
          image: "",
          url,
          description: "Grailed index candidate awaiting official product-page hydration.",
          live: true,
        } satisfies Partial<Listing>];
      });
    return dedupeListings([...strict, ...candidates], 40);
  } catch {
    return [] as Partial<Listing>[];
  }
}

function parseMarkdown(text: string, marketplace: Marketplace, base: string) {
  const output: Partial<Listing>[] = [];
  if (marketplace === "Depop") output.push(...depopMarkdownListings(text, base));
  const linkPattern = /\[([^\]]{3,300})\]\((https?:\/\/[^)\s]+)\)/g;
  const images = [...text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)]
    .map((match) => ({ index: match.index || 0, url: marketplaceImage(match[1], marketplace, base) }))
    .filter((entry) => entry.url);
  for (const match of text.matchAll(linkPattern)) {
    const url = canonicalListingUrl(match[2], marketplace, base);
    if (!url || !marketplaceHrefPattern(marketplace).test(url)) continue;
    const start = Math.max(0, (match.index || 0) - 250);
    const end = Math.min(text.length, (match.index || 0) + match[0].length + 500);
    const context = text.slice(start, end).replace(/\s+/g, " ").trim();
    const publicPrice = priceFromPublicText(context);
    const nearestImage = images
      .map((entry) => ({ ...entry, distance: Math.abs(entry.index - (match.index || 0)) }))
      .sort((a, b) => a.distance - b.distance)[0]?.url || "";
    if (marketplace === "Grailed" && (!nearestImage || !publicPrice.amount)) continue;
    output.push({
      id: `${marketplace}-${url}`,
      marketplace,
      title: match[1].replace(/\s+/g, " ").trim(),
      brand: "Unspecified",
      price: toUsd(publicPrice.amount, publicPrice.currency),
      shipping: 0,
      condition: publicPrice.amount ? "Check listing" : `Price unavailable — open ${marketplace}`,
      size: "Unknown",
      articleType: inferApparelType(match[1], context),
      image: nearestImage,
      url,
      description: context.slice(0, 900),
      live: true,
    });
  }
  return output;
}

function parseResponse(response: TextResponse, marketplace: Marketplace) {
  const source = response.text.trim();
  if (!source) return [];
  const normalizedSource = source.replaceAll("\u002F", "/").replaceAll("\u0026", "&")
    .replaceAll("\/", "/").replaceAll("&amp;", "&");
  const output: Partial<Listing>[] = [];
  if (marketplace === "Depop") {
    const state = parseDepopSearchState(source);
    if (state.records.length) return state.records.map(record => partialFromRecord(record as unknown as Record<string, unknown>, "Depop", response.url)).filter(Boolean) as Partial<Listing>[];
    output.push(...parseDepopSearchPageSource(source, response.url)
      .map((record) => partialFromRecord(record as unknown as Record<string, unknown>, "Depop", response.url))
      .filter(Boolean) as Partial<Listing>[]);
    output.push(...depopMarkdownListings(source, response.url));
    const product = parseDepopProductPageSource(source, response.url);
    if (product) {
      const listing = partialFromRecord(product as unknown as Record<string, unknown>, "Depop", response.url);
      if (listing) {
        listing.condition = product.condition || listing.condition;
        output.push(listing);
      }
    }
  }
  if (marketplace === "Grailed") {
    const product = parseGrailedProductPageSource(source, response.url);
    if (product) {
      const listing = partialFromRecord(product as Record<string, unknown>, "Grailed", response.url);
      if (listing && isCompleteGrailedListing(listing)) output.push(listing);
    }
  }
  if (/json/i.test(response.contentType) || /^[\[{]/.test(source)) {
    try {
      let payload: unknown = JSON.parse(source);
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const wrapped = recordValue(payload as Record<string, unknown>, ["d", "data", "result"]);
        if (typeof wrapped === "string" && /^[\[{]/.test(wrapped.trim())) {
          try { payload = JSON.parse(wrapped); } catch { /* keep outer JSON */ }
        }
      }
      if (["Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma"].includes(marketplace)) {
        output.push(...zenMarketCatalogRecords(payload, marketplace as "Mercari Japan" | "JDirectItems Auction" | "Rakuten" | "Rakuten Rakuma")
          .map((record) => partialFromRecord(record, marketplace, response.url)).filter(Boolean) as Partial<Listing>[]);
      }
      output.push(...recordsFromJson(payload, marketplace, response.url));
    } catch {
      // Continue with page-source parsing.
    }
  }
  if (["Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma"].includes(marketplace)) {
    output.push(...parseZenMarketPageSource(
      normalizedSource,
      marketplace as "Mercari Japan" | "JDirectItems Auction" | "Rakuten" | "Rakuten Rakuma",
      response.url,
    ).map((record) => partialFromRecord(record, marketplace, response.url)).filter(Boolean) as Partial<Listing>[]);
  }
  if (/<(?:!doctype|html|body|script|a)\b/i.test(source)) {
    output.push(...parseHtml(source, marketplace, response.url));
  } else {
    output.push(...parseMarkdown(normalizedSource, marketplace, response.url));
  }
  // Always inspect serialized/escaped product paths. React HTML often contains
  // valid listing records even when no matching anchor is server-rendered.
  output.push(...parseEmbeddedSourceLinks(normalizedSource, marketplace, response.url));
  return marketplace === "Grailed" ? output.filter(isCompleteGrailedListing) : output;
}

/** Server-safe parsing: never executes third-party scripts, never associates a
 * price or image with an unrelated nearby product link. */
export function parseServerMarketplaceSource(source: string, marketplace: Marketplace, base: string): Partial<Listing>[] {
  if (!source.trim()) return [];
  const output: Partial<Listing>[] = [];
  if (marketplace === "Depop") {
    const state = parseDepopSearchState(source);
    const records = state.records.length ? state.records : parseDepopSearchPageSource(source, base);
    return dedupeListings(records.map(record => partialFromRecord(record as unknown as Record<string, unknown>, marketplace, base)).filter((item): item is NonNullable<typeof item> => Boolean(item) && isCompleteDepopListing(item!)), 120);
  }
  const zen = ["Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma"].includes(marketplace);
  const fromPayload = (payload: unknown) => {
    if (zen && new URL(base).hostname === "zenmarket.jp") output.push(...zenMarketCatalogRecords(payload, marketplace as "Mercari Japan" | "JDirectItems Auction" | "Rakuten" | "Rakuten Rakuma").map(record => partialFromRecord(record, marketplace, base)).filter((item): item is NonNullable<typeof item> => Boolean(item)));
    else walkJson(payload, record => {
      if (record.sold === true || record.isSold === true || /^(sold|sold_out|reserved|not_for_sale|status_sold)$/i.test(String(record.status || record.inventory_status || ""))) return;
      const item = partialFromRecord(record, marketplace, base); if (item) output.push(item);
    });
  };
  try { fromPayload(JSON.parse(source)); } catch { /* HTML */ }
  for (const script of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    if (script[1].length > 2_000_000) continue;
    if (!/(?:__next_f|__INITIAL_STATE__|__APOLLO_STATE__|itemListElement|itemCode|product|listing|item\.rakuten)/i.test(script[1])) continue;
    for (const payload of jsonPayloadsFromScript(script[1])) fromPayload(payload);
  }
  if (zen && new URL(base).hostname === "zenmarket.jp") output.push(...parseZenMarketPageSource(source, marketplace as "Mercari Japan" | "JDirectItems Auction" | "Rakuten" | "Rakuten Rakuma", base).map(record => partialFromRecord(record, marketplace, base)).filter((item): item is NonNullable<typeof item> => Boolean(item)));
  if (marketplace === "Grailed") {
    const record = parseGrailedProductPageSource(source, base);
    if (record) { const item = partialFromRecord(record, marketplace, base); if (item) output.push(item); }
  }
  // Public cards where the image, title and price belong to the same anchor or
  // single-product container. Do not use the legacy nearest-image heuristic.
  const attr = (tag: string, name: string) => tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))?.slice(1).find(v => v !== undefined) || "";
  const clean = (text: string) => text.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#(?:39|x27);/gi, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  const cardSource = source.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "").replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
  // Collect explicitly card-like containers, balancing nested divs so sibling
  // prices can be recovered on Poshmark/Bunjang without crossing listing IDs.
  const ranges: Array<{start:number;end:number}> = [];
  const stack: Array<{tag:string;start:number;candidate:boolean}> = [];
  let scanned = 0;
  for (const token of cardSource.matchAll(/<\/?(?:div|li|article)\b[^>]*>/gi)) {
    if (++scanned > 60000) break;
    const tag = token[0].match(/^<\/?(div|li|article)/i)?.[1].toLowerCase();
    if (!tag) continue;
    const start = token.index || 0;
    if (!token[0].startsWith("</")) {
      const candidate = tag !== "div" || /(?:class|data-testid)\s*=\s*["'][^"']*(?:card|tile|listing|product|item)[^"']*["']/i.test(token[0]);
      stack.push({tag,start,candidate});
    } else {
      let at=stack.length-1;while(at>=0&&stack[at].tag!==tag)at--;
      if (at < 0) continue;
      const entry = stack[at];stack.length=at;
      const end=start+token[0].length;
      if(entry.candidate&&end-entry.start<=20000&&ranges.length<8000)ranges.push({start:entry.start,end});
    }
  }
  let anchorCount=0;
  for (const chunk of cardSource.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    if(++anchorCount>2500)break;
    const url = canonicalListingUrl(attr(chunk[1], "href"), marketplace, base);
    if (!url) continue;
    let card = chunk[2];
    // Choose the smallest complete container holding exactly this listing.
    const position=chunk.index||0;
    for(const range of ranges.filter(r=>r.start<position&&r.end>=position+chunk[0].length).sort((a,b)=>(a.end-a.start)-(b.end-b.start)).slice(0,8)){
      const candidate=cardSource.slice(range.start,range.end);
      const ids=new Set([...candidate.matchAll(/<a\b([^>]*)>/gi)].map(a=>canonicalListingUrl(attr(a[1],"href"),marketplace,base)).filter(Boolean).map(v=>listingIdentity({marketplace,url:v})));
      if(ids.size!==1||!ids.has(listingIdentity({marketplace,url})))continue;
      if(/<img\b/i.test(candidate)&&priceFromPublicText(clean(candidate)).amount){card=candidate;break;}
    }
    const imgs = [...card.matchAll(/<img\b([^>]*)>/gi)];
    const photo = imgs.map(m => ({ tag:m[1], url: marketplaceImage(attr(m[1], "data-src") || attr(m[1], "src") || attr(m[1], "srcset").split(/[ ,]/)[0], marketplace, base) })).find(m => m.url);
    const title = clean(attr(chunk[1], "aria-label") || attr(chunk[1], "title") || card.match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i)?.[1] || (photo ? attr(photo.tag, "alt") : ""));
    const price = priceFromPublicText(clean(card));
    if (!title || !photo || !price.amount || !price.currency) continue;
    const item = partialFromRecord({ title, url, image: photo.url, price: price.amount, currency: price.currency, description: title }, marketplace, base);
    if (item) output.push(item);
  }
  return dedupeListings(output.filter(item => item.url && item.image && item.title && Number(item.price) > 0 && (marketplace !== "Grailed" || isCompleteGrailedListing(item))), 120);
}

function dedupeListings(values: Partial<Listing>[], limit = 40) {
  const output = new Map<string, Partial<Listing>>();
  for (const listing of values) {
    const key = listingIdentity(listing);
    if (!key) continue;
    const previous = output.get(key);
    if (!previous) {
      output.set(key, listing);
      continue;
    }
    output.set(key, {
      ...previous,
      ...listing,
      title: String(listing.title || previous.title || "Untitled listing"),
      image: marketplaceImage(String(listing.image || previous.image || ""), String(listing.marketplace || previous.marketplace) as Marketplace, String(listing.url || previous.url || "")),
      price: Number(listing.price) > 0 ? Number(listing.price) : Number(previous.price) || 0,
      description: String(listing.description || previous.description || ""),
    });
  }
  return [...output.values()].slice(0, limit);
}


function mergeListingDetails(baseListing: Partial<Listing>, detail: Partial<Listing>) {
  const chooseText = (primary: unknown, fallback: unknown, emptyValues: string[] = []) => {
    const first = String(primary || "").trim();
    if (first && !emptyValues.includes(first)) return first;
    return String(fallback || "").trim();
  };
  return {
    ...baseListing,
    ...detail,
    id: baseListing.id || detail.id,
    marketplace: baseListing.marketplace || detail.marketplace,
    url: baseListing.url || detail.url,
    title: chooseText(detail.title, baseListing.title, ["Marketplace listing", "Untitled listing"]),
    brand: chooseText(detail.brand, baseListing.brand, ["Unspecified"]),
    price: Number(detail.price) > 0 ? Number(detail.price) : Number(baseListing.price) || 0,
    shipping: Number(detail.shipping) > 0 ? Number(detail.shipping) : Number(baseListing.shipping) || 0,
    image: marketplaceImage(
      String(detail.image || baseListing.image || ""),
      String(baseListing.marketplace || detail.marketplace) as Marketplace,
      String(baseListing.url || detail.url || ""),
    ),
    condition: chooseText(detail.condition, baseListing.condition, ["Check listing", `Price unavailable — open ${baseListing.marketplace}`]),
    size: chooseText(detail.size, baseListing.size, ["Unknown"]),
    description: chooseText(detail.description, baseListing.description, ["Public product page."]),
  } satisfies Partial<Listing>;
}

async function hydrateListingPages(
  listings: Partial<Listing>[],
  marketplace: Marketplace,
  signal?: AbortSignal,
  options: { maxCandidates?: number; maxWorkers?: number } = {},
) {
  const maxCandidates = Math.max(0, options.maxCandidates ?? 4);
  const maxWorkers = Math.max(1, options.maxWorkers ?? 3);
  const candidates = listings.filter((listing) => listing.url && (
    !listing.image || Number(listing.price) <= 0 || !listing.description
    || listing.brand === "Unspecified" || listing.size === "Unknown"
  )).slice(0, maxCandidates);
  if (!candidates.length) return { listings, hydrated: 0, transports: [] as string[] };

  const updates = new Map<string, Partial<Listing>>();
  const transports = new Set<string>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(maxWorkers, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const index = cursor;
      cursor += 1;
      const listing = candidates[index];
      const url = String(listing.url || "");
      try {
        const response = await fetchReadableText(url, signal, { allowReader: false });
        transports.add(response.transport);
        const parsed = dedupeListings(parseResponse(response, marketplace), 12);
        const detail = parsed.find((item) => listingIdentity(item) === listingIdentity(listing));
        if (detail) updates.set(url, detail);
      } catch {
        // Search-page data remains usable when a product page blocks hydration.
      }
    }
  });
  await Promise.allSettled(workers);
  let hydrated = 0;
  const merged = listings.map((listing) => {
    const update = updates.get(String(listing.url || ""));
    if (!update) return listing;
    hydrated += 1;
    return mergeListingDetails(listing, update);
  });
  return { listings: merged, hydrated, transports: [...transports] };
}

const ZENMARKET_BACKED = new Set<Marketplace>([
  "Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma",
]);

async function frontendZenMarketCatalogFetch(
  marketplace: Marketplace,
  query: string,
  page: number,
  signal?: AbortSignal,
): Promise<TextResponse | null> {
  if (!ZENMARKET_BACKED.has(marketplace)) return null;
  return withMarketplaceRelaySlot(async () => {
    const merged = mergeAbortSignals(signal, DIRECT_TIMEOUT_MS + 5_000);
    try {
      const response = await fetch("/api/zenmarket-search", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        signal: merged.signal,
        headers: { "content-type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ marketplace, query, page }),
      });
      const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
      if (!response.ok) return null;
      const payload = JSON.parse(text) as { ok?: boolean; partial?: boolean; data?: unknown; sourceUrl?: string };
      if (!payload.ok || payload.data === undefined || payload.data === null) return null;
      return {
        ok: true,
        status: 200,
        url: payload.sourceUrl || frontendMarketplaceUrls(marketplace, query, page)[0],
        contentType: "application/json",
        text: JSON.stringify(payload.data),
        transport: "frontend-api",
      };
    } catch {
      return null;
    } finally {
      merged.cleanup();
    }
  });
}

// Normal public price-filtered searches provide additional discovery without
// pretending that page=2 returns the next infinite-scroll batch. Use a separate
// cursor namespace for these searches and for an explicitly authorized feed.
const DEPOP_DISCOVERY_BANDS = [[0, 15], [15, 25], [25, 40], [40, 60], [60, 100], [100, 150], [150, 250], [250, 500], [500, 1000], [1000, 100000]] as const;
async function searchDepopContinuation(query: string, page: number, cursor: string | undefined, seen: Set<string>, signal?: AbortSignal): Promise<FrontendMarketplaceResult> {
  const sourceUrl = frontendMarketplaceUrls("Depop", query, 0)[0];
  const diagnostics = { transport: ["frontend-api"], attemptedUrls: [] as string[], readableResponses: 0, readerFallbackUsed: false, hydratedListings: 0 };
  const reply = (listings: Partial<Listing>[], message: string, hasMore: boolean, nextCursor?: string, status: FrontendMarketplaceResult["status"] = "live", totalResults?: number): FrontendMarketplaceResult => ({ marketplace: "Depop", status, message, sourceUrl, listings, hasMore, nextCursor, retryable: true, diagnostics, totalResults });
  const fresh = (records: Partial<Listing>[]) => dedupeListings(records.filter(isCompleteDepopListing).filter(item => !seen.has(listingIdentity(item))), 120);
  if (page === 0 || cursor?.startsWith("provider:")) {
    try {
      diagnostics.attemptedUrls.push(sourceUrl);
      const response = await frontendApiFetchText(sourceUrl, signal, page === 0 ? { mode: "start" } : { mode: "provider", cursor: cursor!.slice(9) });
      if (!response.ok) throw new Error("Depop returned an unavailable response.");
      diagnostics.readableResponses++;
      if (response.recoveryTransport === "depop-authorized-feed") {
        const data = JSON.parse(response.text) as { items?: Record<string, unknown>[]; next_cursor?: string | null; total?: number };
        if (!Array.isArray(data.items) || !(data.next_cursor === null || typeof data.next_cursor === "string" && data.next_cursor.length > 0)) throw new Error("Invalid feed continuation response.");
        const cards = fresh(data.items.filter(item => item.sold !== true && (!item.status || item.status === "STATUS_ONSALE")).map(item => partialFromRecord({ ...item, title: item.title || String(item.description || "").split(/\r?\n/)[0], size: Array.isArray(item.sizes) ? item.sizes[0] : item.size }, "Depop", sourceUrl)).filter(item => item !== null));
        const token = data.next_cursor === null ? undefined : `provider:${data.next_cursor}`;
        if (data.next_cursor !== null && token === cursor) return reply(cards, "Authorized feed repeated its cursor; retry the current page.", true, cursor, cards.length ? "live" : "unavailable", data.total);
        return reply(cards, `Authorized Depop feed: ${cards.length} new products${data.next_cursor === null ? " · end of results" : ""}.`, data.next_cursor !== null, token, "live", data.total);
      }
      if (page > 0) throw new Error("Authorized feed unavailable; cannot mix different cursor sources.");
      const state = parseDepopSearchState(response.text);
      const parsed = parseResponse(response, "Depop");
      const complete = parsed.filter(isCompleteDepopListing);
      const hydrated = complete.length ? { listings: complete, hydrated: 0 } : await hydrateListingPages(parsed, "Depop", signal, { maxCandidates: 8, maxWorkers: 2 });
      diagnostics.hydratedListings = hydrated.hydrated;
      const cards = fresh(hydrated.listings);
      if (cards.length) return reply(cards, `Loaded ${cards.length} Depop products from the public search. Further free discovery uses separate price-filtered searches.`, state.hasMore !== false, "discovery:0", "live", state.totalResults);
      // Preserve existing first-page recovery for readable product sources.
    } catch (error) {
      if (signal?.aborted) throw error;
      return reply([], error instanceof Error ? error.message : "Depop search unavailable.", true, cursor, "unavailable");
    }
    return reply([], "No validated Depop products in this response. Retry the search.", true, cursor, "unavailable");
  }
  let index = cursor?.startsWith("discovery:") ? Number(cursor.slice(10)) : 0;
  if (!Number.isInteger(index) || index < 0 || index > DEPOP_DISCOVERY_BANDS.length) index = 0;
  // Check at most two different public filters per click; retry on transport
  // errors, but advance past an inspected duplicate-only band.
  for (let attempts = 0; attempts < 2 && index < DEPOP_DISCOVERY_BANDS.length; attempts++) {
    const [min, max] = DEPOP_DISCOVERY_BANDS[index];
    const url = new URL(sourceUrl);
    url.searchParams.delete("page");
    url.searchParams.set("priceMin", String(min));
    url.searchParams.set("priceMax", String(max));
    diagnostics.attemptedUrls.push(url.toString());
    try {
      const response = await frontendApiFetchText(url.toString(), signal, { mode: "discovery" });
      if (!response.ok) throw new Error("Filtered search unavailable.");
      diagnostics.readableResponses++;
      const all = parseResponse(response, "Depop").filter(isCompleteDepopListing);
      // Refuse a response that demonstrably ignored the requested price filter.
      if (all.some(item => Number(item.price) < min || Number(item.price) > max)) {
        index++;
        continue; // This source ignored the filter; try the next distinct search.
      }
      if (!all.length && parseDepopSearchState(response.text).hasMore !== false) return reply([], "Filtered response did not contain validated products or an explicit empty result; retry.", true, `discovery:${index}`, "unavailable");
      const cards = fresh(all);
      index++;
      if (cards.length) return reply(cards, `Additional Depop discovery: ${cards.length} new products in the $${min}–$${max} public price search (not a numbered Depop page).`, index < DEPOP_DISCOVERY_BANDS.length, `discovery:${index}`);
    } catch (error) {
      if (signal?.aborted) throw error;
      return reply([], error instanceof Error ? error.message : "Filtered search unavailable.", true, `discovery:${index}`, "unavailable");
    }
  }
  return reply([], index < DEPOP_DISCOVERY_BANDS.length ? "No unique products in these price searches (duplicate cards or ignored filters). Continue to check the remaining price bands." : "All configured public price searches checked. True Depop pagination requires an authorized feed.", index < DEPOP_DISCOVERY_BANDS.length, `discovery:${index}`);
}

export async function searchMarketplaceFrontend(input: {
  marketplace: Marketplace;
  query: string;
  page?: number;
  mode?: "active" | "sold";
  signal?: AbortSignal;
  scanMode?: "standard" | "all-markets";
  seenIdentities?: readonly string[];
  cursor?: string;
}): Promise<FrontendMarketplaceResult> {
  const { marketplace, query, page = 0, mode = "active", signal, scanMode = "standard" } = input;
  const seen = new Set(input.seenIdentities ?? []);
  const isFresh = (item: Partial<Listing>) => !seen.has(listingIdentity(item));
  const freshFirst = (items: Partial<Listing>[]) => [...items.filter(isFresh), ...items.filter(item => !isFresh(item))];
  const urls = frontendMarketplaceUrls(marketplace, query, page, mode);
  const allMarketsMode = scanMode === "all-markets";
  const useDepopContinuation = (value: Marketplace): boolean => value === "Depop";
  if (useDepopContinuation(marketplace)) return searchDepopContinuation(query, page, input.cursor, seen, signal);
  const requestLimit = allMarketsMode
    ? (["Depop", "Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma"].includes(marketplace) ? 2 : 1)
    : (["Depop", "Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma"].includes(marketplace) ? 3 : 2);
  const values: Array<{ response: TextResponse; responses: TextResponse[]; listings: Partial<Listing>[] }> = [];
  const rejected: string[] = [];
  let grailedReportedResults: number | undefined;
  let grailedHasMore = false;
  let grailedSearchCompleted = false;

  // ZenMarket's catalog response is compact and already contains paired item
  // codes, titles, images and price markup. Try it once, then use ordinary page
  // sources only when it returns no cards.
  const zenCatalog = await frontendZenMarketCatalogFetch(marketplace, query, page, signal);
  if (zenCatalog) {
    const listings = parseResponse(zenCatalog, marketplace);
    values.push({ response: zenCatalog, responses: [zenCatalog], listings });
  }

  // If a catalog repeats page one, try the existing bounded public-page
  // alternatives rather than allowing old cards to suppress new candidates.
  const hasCatalogCards = values.some((entry) => entry.listings.some(isFresh));
  if (!hasCatalogCards) {
    // Run fallback pages sequentially within one marketplace. The outer search
    // still processes several marketplaces together, but this prevents one
    // marketplace from producing a burst of redundant page requests.
    for (const url of urls.slice(0, requestLimit)) {
      try {
        const responses: TextResponse[] = [];
        const response = await fetchReadableText(url, signal);
        responses.push(response);
        let listings = parseResponse(response, marketplace);
        if (marketplace === "Depop" && !listings.length && response.transport !== "reader" && jinaApiKey()) {
          try {
            const reader = await readerFetchText(url, signal);
            responses.push(reader);
            listings = parseResponse(reader, marketplace);
          } catch { /* preserve the official page response */ }
        }
        values.push({ response, responses, listings });
        if (listings.filter(isFresh).length >= 8) break;
      } catch (error) {
        rejected.push(error instanceof Error ? error.message : "Request blocked");
      }
    }
  }

  if (marketplace === "Grailed") {
    const config = values.map((entry) => parseGrailedPublicConfig(entry.response.text)).find(Boolean)
      || GRAILED_PUBLIC_CONFIG_FALLBACK;
    try {
      const algoliaResponse = await frontendGrailedAlgoliaFetch(config, query, page, mode, signal);
      const meta = grailedSearchMeta(algoliaResponse.text);
      if (!meta.partial && meta.page === page) {
        grailedSearchCompleted = true;
        grailedReportedResults = meta.total;
        grailedHasMore = meta.hasMore;
      }
      const listings = algoliaResponse.ok && grailedSearchCompleted
        ? grailedAlgoliaListings(algoliaResponse.text, mode, algoliaResponse.url) : [];
      // A verified index page is authoritative. Generic HTML can repeat page
      // one; it must not crowd out actual later-page hits before the 40-card cap.
      if (grailedSearchCompleted) values.length = 0;
      values.unshift({ response: algoliaResponse, responses: [algoliaResponse], listings });
    } catch {
      // Distinguish an unavailable index from an actual empty search.
      grailedSearchCompleted = false;
      grailedReportedResults = undefined;
    }
  }

  const depopState = marketplace === "Depop" ? values.map(entry => parseDepopSearchState(entry.response.text)).find(state => state.hasMore !== undefined) : undefined;
  const searchListings = dedupeListings(freshFirst(values.flatMap((entry) => entry.listings)), 120);
  const hydrated = await hydrateListingPages(searchListings, marketplace, signal, {
    // Grailed index candidates are hydrated through their official /listings/
    // pages when the public index omits a usable first product photo.
    maxCandidates: allMarketsMode ? 2 : marketplace === "Grailed" ? 8 : marketplace === "Depop" ? 12 : 4,
    maxWorkers: allMarketsMode ? 1 : 3,
  });
  const listings = marketplace === "Grailed"
    ? dedupeListings(freshFirst(hydrated.listings.filter(isCompleteGrailedListing)), MARKETPLACE_PAGE_SIZE)
    : marketplace === "Depop"
      ? dedupeListings(freshFirst(hydrated.listings.filter(isCompleteDepopListing)), MARKETPLACE_PAGE_SIZE)
      : dedupeListings(freshFirst(hydrated.listings.filter(item => Number(item.price) > 0 && item.image && item.title)), 120);
  const transport = [...new Set([
    ...values.flatMap((entry) => entry.responses.map((response) => response.transport)),
    ...hydrated.transports,
  ])];
  const readerFallbackUsed = transport.includes("reader");
  const sourceUrl = urls[0] || MARKETPLACE_INFO[marketplace].search(query);
  if (listings.length) {
    const reported = marketplace === "Grailed"
      ? Math.max(listings.length, grailedReportedResults ?? listings.length)
      : undefined;
    return {
      marketplace,
      status: "live",
      message: marketplace === "Grailed"
        ? `Loaded ${listings.length} current, query-relevant Grailed post${listings.length === 1 ? "" : "s"} on page ${page + 1}${grailedHasMore ? " · more current pages available" : ""}${hydrated.hydrated ? ` · ${hydrated.hydrated} product page${hydrated.hydrated === 1 ? "" : "s"} hydrated` : ""}.`
        : `Loaded ${listings.length} real listing${listings.length === 1 ? "" : "s"} through the frontend marketplace API and official public page sources${readerFallbackUsed ? " with readable-page recovery" : ""}${hydrated.hydrated ? `; enriched ${hydrated.hydrated} product page${hydrated.hydrated === 1 ? "" : "s"}` : ""}.`,
      sourceUrl,
      listings,
      hasMore: marketplace === "Grailed" ? grailedHasMore : (depopState?.hasMore ?? true) && page + 1 < MAX_MARKETPLACE_PAGES,
      nextCursor: depopState?.nextCursor,
      retryable: marketplace === "Depop",
      totalResults: depopState?.totalResults ?? reported,
      diagnostics: {
        transport,
        attemptedUrls: urls,
        readableResponses: values.length,
        readerFallbackUsed,
        hydratedListings: hydrated.hydrated,
        reportedResults: reported,
      },
    };
  }

  if (marketplace === "Grailed" && grailedSearchCompleted) {
    const reported = Math.max(0, grailedReportedResults ?? 0);
    return {
      marketplace,
      status: "live",
      message: reported > 0
        ? `${reported} Grailed posts matched, but no card passed strict product-photo and price validation after product-page hydration.`
        : "0 Grailed posts matched this search.",
      sourceUrl,
      listings: [],
      hasMore: grailedHasMore,
      totalResults: reported,
      diagnostics: {
        transport, attemptedUrls: urls, readableResponses: values.length, readerFallbackUsed,
        hydratedListings: hydrated.hydrated, reportedResults: reported,
      },
    };
  }

  if (marketplace === "Grailed") {
    return {
      marketplace,
      status: "unavailable",
      message: "No Grailed posts loaded after the bounded public page and listing-index checks. Retry the search or open the live Grailed link; no placeholder cards were created.",
      sourceUrl,
      listings: [],
      hasMore: false,
      totalResults: undefined,
      diagnostics: {
        transport,
        attemptedUrls: urls,
        readableResponses: values.length,
        readerFallbackUsed,
        hydratedListings: 0,
        reportedResults: 0,
      },
    };
  }

  return {
    marketplace,
    status: "unavailable",
    message: marketplace === "Depop"
      ? (rejected.find((entry) => /timeout|network|reader|indexed/i.test(entry))
          || "No current Depop product cards matched this search after checking the live page, public catalog data, readable page content, and indexed product links. Open the live search link to review the query directly.")
      : `No readable ${marketplace} cards were found through the frontend marketplace API or official page-source fallbacks.`,
    sourceUrl,
    listings: [],
    hasMore: false,
    diagnostics: {
      transport,
      attemptedUrls: urls,
      readableResponses: values.length,
      readerFallbackUsed,
      hydratedListings: 0,
      reportedResults: grailedReportedResults,
    },
  };
}

function outsideSource(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    if (host.endsWith("ebay.com")) return "eBay";
    if (host.endsWith("mercari.com")) return "Mercari US";
    if (host.endsWith("facebook.com")) return "Facebook Marketplace";
    return host;
  } catch {
    return "Outside marketplace";
  }
}

function supportedHost(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return [
      "depop.com", "grailed.com", "poshmark.com", "jp.mercari.com", "zenmarket.jp",
      "rakuten.co.jp", "fril.jp", "globalbunjang.com", "superbuy.com", "goofish.com",
    ].some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

async function searchJina(query: string, signal?: AbortSignal) {
  const key = jinaApiKey();
  if (!key) return [];
  const merged = mergeAbortSignals(signal, READER_TIMEOUT_MS);
  try {
    const response = await fetch(`https://s.jina.ai/?q=${encodeURIComponent(query)}`, {
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      signal: merged.signal,
      headers: {
        Accept: "application/json,text/plain;q=0.9,*/*;q=0.5",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
    });
    const text = (await response.text()).slice(0, MAX_RESPONSE_CHARS);
    if (!response.ok) throw new Error(`Search reader HTTP ${response.status}`);
    const results: Array<{ title: string; url: string; description: string; image: string }> = [];
    try {
      const value = JSON.parse(text) as unknown;
      walkJson(value, (record) => {
        const url = stringValue(record.url) || stringValue(record.link);
        const title = stringValue(record.title) || stringValue(record.name);
        if (!url || !title) return;
        results.push({
          title,
          url,
          description: stringValue(record.description) || stringValue(record.content) || stringValue(record.snippet),
          image: safeImage(stringValue(record.image) || stringValue(record.thumbnail), url),
        });
      });
    } catch {
      for (const match of text.matchAll(/\[([^\]]{3,300})\]\((https?:\/\/[^)\s]+)\)/g)) {
        results.push({ title: match[1], url: match[2], description: "", image: "" });
      }
    }
    return [...new Map(results.map((item) => [item.url, item])).values()].slice(0, 12);
  } finally {
    merged.cleanup();
  }
}

export async function searchAiWebFrontend(input: {
  query: string;
  queries?: string[];
  signal?: AbortSignal;
}): Promise<FrontendAiSearchResult> {
  const literal = input.query.trim();
  const queries = [...new Set([literal, ...(input.queries || [])].map((value) => value.trim()).filter(Boolean))].slice(0, 5);
  const targets = [
    { name: "eBay", url: (q: string) => `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(q)}&_sop=10` },
    { name: "Mercari US", url: (q: string) => `https://www.mercari.com/search/?keyword=${encodeURIComponent(q)}` },
    { name: "Facebook Marketplace", url: (q: string) => `https://www.facebook.com/marketplace/search/?query=${encodeURIComponent(q)}` },
  ];

  const candidates: Array<{ title: string; url: string; description: string; image: string }> = [];
  const targetedAttempts = await Promise.allSettled(targets.flatMap((target) => queries.slice(0, 2).map(async (query) => {
    const url = target.url(query);
    const response = await fetchReadableText(url, input.signal);
    const text = response.text;
    const document = /<html|<body|<a\b/i.test(text) ? new DOMParser().parseFromString(text, "text/html") : null;
    if (document) {
      for (const anchor of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
        const href = absoluteUrl(anchor.getAttribute("href") || "", response.url);
        if (!href) continue;
        const allowed = target.name === "eBay" ? /\/itm\//.test(href)
          : target.name === "Mercari US" ? /\/us\/item\//.test(href)
            : /\/marketplace\/item\//.test(href);
        if (!allowed) continue;
        const container = anchor.closest("article,li,[class*='item'],[class*='card'],[class*='product']") || anchor;
        candidates.push({
          title: (anchor.getAttribute("title") || anchor.getAttribute("aria-label") || container.textContent || "Listing").replace(/\s+/g, " ").trim().slice(0, 300),
          url: href,
          description: (container.textContent || "").replace(/\s+/g, " ").trim().slice(0, 900),
          image: bestPublicImageFromElement(container, response.url),
        });
      }
    }
    for (const match of text.matchAll(/\[([^\]]{3,300})\]\((https?:\/\/[^)\s]+)\)/g)) {
      const href = absoluteUrl(match[2], response.url);
      if (!href) continue;
      const allowed = target.name === "eBay" ? /\/itm\//.test(href)
        : target.name === "Mercari US" ? /\/us\/item\//.test(href)
          : /\/marketplace\/item\//.test(href);
      if (!allowed) continue;
      const start = Math.max(0, (match.index || 0) - 180);
      const end = Math.min(text.length, (match.index || 0) + match[0].length + 420);
      candidates.push({
        title: match[1].replace(/\s+/g, " ").trim(),
        url: href,
        description: text.slice(start, end).replace(/\s+/g, " ").trim(),
        image: "",
      });
    }
  })));
  void targetedAttempts;

  const jinaAttempts = await Promise.allSettled(queries.slice(0, 3).map((query) =>
    searchJina(`${query} (site:ebay.com/itm OR site:mercari.com/us/item OR site:facebook.com/marketplace/item)`, input.signal),
  ));
  for (const attempt of jinaAttempts) {
    if (attempt.status === "fulfilled") candidates.push(...attempt.value);
  }

  const unique = [...new Map(candidates
    .filter((item) => item.url && !supportedHost(item.url))
    .map((item) => [item.url, item])).values()].slice(0, 18);
  const hydrated = await Promise.allSettled(unique.map(async (item) => {
    let title = item.title;
    let description = item.description;
    let image = item.image;
    let price = priceFromPublicText(`${title} ${description}`).amount;
    try {
      const response = await fetchReadableText(item.url, input.signal, { allowReader: false });
      const sourceName = outsideSource(item.url);
      const generic = parseHtml(response.text, "Depop", response.url)[0];
      title = String(generic?.title || title);
      description = String(generic?.description || description);
      image = safeImage(String(generic?.image || image), item.url);
      price = Number(generic?.price) || priceFromPublicText(response.text).amount || price;
      return {
        id: `web-${item.url}`,
        marketplace: "Depop" as Marketplace,
        sourceName,
        sourceHost: new URL(item.url).hostname,
        webDiscovered: true,
        title,
        brand: "Unspecified",
        price,
        shipping: 0,
        condition: price > 0 ? "Check listing" : "Price unavailable — open source",
        size: "Unknown",
        articleType: inferApparelType(title, description),
        image,
        url: item.url,
        description,
        live: true,
      } satisfies Partial<Listing>;
    } catch {
      return {
        id: `web-${item.url}`,
        marketplace: "Depop" as Marketplace,
        sourceName: outsideSource(item.url),
        sourceHost: new URL(item.url).hostname,
        webDiscovered: true,
        title,
        brand: "Unspecified",
        price,
        shipping: 0,
        condition: price > 0 ? "Check listing" : "Price unavailable — open source",
        size: "Unknown",
        articleType: inferApparelType(title, description),
        image: safeImage(image, item.url),
        url: item.url,
        description,
        live: true,
      } satisfies Partial<Listing>;
    }
  }));

  const listings = dedupeListings(hydrated.flatMap((attempt) => attempt.status === "fulfilled" ? [attempt.value] : []), 18);
  return {
    searches: queries,
    listings,
    discoveredCount: unique.length,
    discoveryMode: "bounded frontend API + official-page parsing + readable/indexed fallbacks",
    targetedSecondhandSources: targets.map((target) => target.name),
  };
}

/** Unified server search. The main browse screen uses this instead of raw HTML relay. */
export async function searchMarketplaceApi(input: Parameters<typeof searchMarketplaceFrontend>[0]): Promise<FrontendMarketplaceResult> {
  const { marketplace, query, page = 0, cursor, signal, seenIdentities = [] } = input;
  const response = await fetch("/api/market-search", {
    method: "POST", credentials: "same-origin", cache: "no-store", signal,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, markets: [marketplace], page: page + 1, cursors: cursor ? { [marketplace]: cursor } : {}, seen: { [marketplace]: [...new Set(seenIdentities)].slice(-1200) } }),
  });
  const data = await response.json() as { sources?: FrontendMarketplaceResult[]; error?: string };
  const result = data.sources?.find(entry => entry.marketplace === marketplace);
  if (!result || !Array.isArray(result.listings)) throw new Error(data.error || `Marketplace API HTTP ${response.status}`);
  return result;
}
