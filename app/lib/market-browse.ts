import type { Listing, Marketplace } from "./analysis";

export type BrowseDepth = "quick" | "smart" | "deep";
export type BrowseStream = { query: string; nextPage: number; repeated: number; failures: number; done: boolean; seen: string[]; cursor?: string; paused?: boolean };
export type BrowsePage = { listings: Partial<Listing>[]; hasMore: boolean; status: string; message: string; sourceUrl: string; totalResults?: number; nextCursor?: string; retryable?: boolean };
export const BROWSE_DEPTH = { quick: { variants: 1, pages: 1 }, smart: { variants: 2, pages: 2 }, deep: { variants: 3, pages: 3 } } as const;
const JAPAN = new Set<Marketplace>(["Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma"]);
const JAPANESE: [RegExp, string][] = [
  [/\ba bathing ape\b|\bbape\b/gi, "アベイシングエイプ"], [/\bsupreme\b/gi, "シュプリーム"],
  [/\braf simons\b/gi, "ラフシモンズ"], [/\bvivienne westwood\b/gi, "ヴィヴィアンウエストウッド"],
  [/\balexander mcqueen\b/gi, "アレキサンダーマックイーン"], [/\bcomme des gar[cç]ons\b|\bcdg\b/gi, "コムデギャルソン"],
  [/\bissey miyake\b/gi, "イッセイミヤケ"], [/\bthe north face\b/gi, "ノースフェイス"],
  [/\bbox logo\b/gi, "ボックスロゴ"], [/\bshark\b/gi, "シャーク"],
  [/\bt[ -]?shirts?\b|\btees?\b/gi, "Tシャツ"], [/\bhoodies?\b/gi, "パーカー"],
  [/\bsweatshirts?\b/gi, "スウェット"], [/\bjackets?\b/gi, "ジャケット"], [/\bshirts?\b/gi, "シャツ"],
  [/\bvintage\b/gi, "ヴィンテージ"], [/\barchive\b/gi, "アーカイブ"],
];
export function planBrowseQueries(market: Marketplace, query: string, category: string, depth: BrowseDepth, ai: string[] = []) {
  const normalize = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 160);
  const attach = (s: string) => {
    const labels: Record<string, string> = { "T-Shirts": "T-shirt", "Long Sleeve T-Shirts": "long sleeve tee", "Sweatshirts": "sweatshirt", "Hoodies": "hoodie", "Sweaters & Knitwear": "sweater", "Shirts & Button-Ups": "shirt", "Jackets & Coats": "jacket", "Dresses & Skirts": "dress", "Tank Tops": "tank top" };
    const cat = category === "All clothing" ? "" : labels[category] || category.trim();
    return normalize(cat && !s.toLowerCase().includes(cat.toLowerCase()) && !(cat === "T-shirt" && /\b(?:tee|t[ -]?shirt)s?\b/i.test(s)) ? `${s} ${cat}` : s);
  };
  const literal = attach(query.trim().replace(/\b(t[ -]?shirts?|tees?)\s+\1\b/gi, "$1") || (category === "All clothing" ? "clothing" : ""));
  const candidates = [literal];
  if (JAPAN.has(market)) candidates.push(JAPANESE.reduce((s, [pattern, replacement]) => s.replace(pattern, replacement), literal));
  candidates.push(...ai.filter(s => s.trim()).map(attach));
  const synonym = literal.replace(/\ba bathing ape\b/i, "BAPE").replace(/\bt[ -]?shirts?\b/i, "tee");
  candidates.push(synonym);
  const reverse = literal.replace(/\bbape\b/i, "A Bathing Ape").replace(/\btees?\b/i, "T-shirt").replace(/\bcdg\b/i, "Comme des Garçons");
  candidates.push(reverse);
  return [...new Map(candidates.map(s => [normalize(s).toLowerCase(), normalize(s)])).values()].filter(Boolean).slice(0, BROWSE_DEPTH[depth].variants);
}
export function listingIdentity(item: Partial<Listing>): string {
  const raw = item.url || "";
  try {
    const u = new URL(raw); const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/$/, "");
    const code = u.searchParams.get("itemCode") || u.searchParams.get("itemcode");
    if (host === "zenmarket.jp" && code) return `${item.marketplace}:${code}`;
    if (host === "jp.mercari.com") return `Mercari Japan:${path.split("/").pop()}`;
    if ((host === "auctions.yahoo.co.jp" || host === "page.auctions.yahoo.co.jp") && /\/auction\//.test(path)) return `JDirectItems Auction:${path.split("/").pop()}`;
    if (host === "item.fril.jp") return `Rakuten Rakuma:${path.split("/").pop()}`;
    if (host === "item.rakuten.co.jp") return `Rakuten:${path.slice(1).replace("/", ":")}`;
    if (host === "grailed.com") return `Grailed:${path.match(/\/listings\/(\d+)/)?.[1] || path}`;
    if (host === "poshmark.com") return `Poshmark:${path.match(/(?:-|\/)([a-f0-9]{24})$/i)?.[1] || path}`;
    return `${host}${path}`;
  } catch { return item.id || raw; }
}
export function uniqueBrowseListings(items: Partial<Listing>[]) {
  const out = new Map<string, Partial<Listing>>();
  for (const item of items) {
    const key = listingIdentity(item);
    if (key && item.url && !out.has(key)) out.set(key, item);
  }
  return [...out.values()];
}
// Keep the result window independent of the upstream cursor. A successful
// continuation may append cards beyond the initial render limit or be re-sorted.
export function newListingKeys(previous: Partial<Listing>[], current: Partial<Listing>[]) {
  const existing = new Set(previous.map(listingIdentity));
  return [...new Set(current.map(listingIdentity).filter(key => key && !existing.has(key)))];
}
export function browseResultWindow<T extends Partial<Listing>>(matching: T[], latestKeys: readonly string[], scope: "all" | "latest", limit: number) {
  const keys = new Set(latestKeys);
  const latest = matching.filter(item => keys.has(listingIdentity(item)));
  const selected = scope === "latest" ? latest : matching;
  return { latest, total: selected.length, cards: selected.slice(0, Math.max(0, limit)) };
}
export function newBrowseStreams(queries: string[]): BrowseStream[] {
  return queries.map(query => ({ query, nextPage: 0, repeated: 0, failures: 0, done: false, seen: [] }));
}
export async function browseMarketStreams(streams: BrowseStream[], depth: BrowseDepth, fetchPage: (query: string, page: number, seen: readonly string[], cursor?: string) => Promise<BrowsePage>, signal?: AbortSignal, limits: { maxPages?: number; maxSeen?: number } = {}) {
  const maxPages = limits.maxPages ?? 20;
  const maxSeen = limits.maxSeen ?? 600;
  const next = streams.map(s => ({ ...s, seen: [...s.seen] }));
  const pages: BrowsePage[] = [];
  const listings: Partial<Listing>[] = [];
  let attempted = 0;
  // Round robin: each variant gets a turn before any variant takes another page.
  for (let round = 0; round < BROWSE_DEPTH[depth].pages; round++) {
    for (const stream of next) {
      if (signal?.aborted) throw new DOMException("Search cancelled", "AbortError");
      if (stream.done || stream.nextPage >= maxPages || (stream.failures > 0 || stream.paused) && round > 0) continue;
      attempted++;
      let result: BrowsePage;
      try { result = await fetchPage(stream.query, stream.nextPage, stream.seen, stream.cursor); }
      catch (error) { result = { status: "error", message: String(error), listings: [], hasMore: false, sourceUrl: "" }; }
      if (signal?.aborted) throw new DOMException("Search cancelled", "AbortError");
      pages.push(result);
      if (result.status !== "live") {
        // An adapter may have checked earlier discovery buckets before an error.
        if (result.nextCursor) stream.cursor = result.nextCursor;
        stream.failures++;
        if (stream.failures >= 2) stream.paused = true;
        if (result.retryable) stream.paused = true;
        continue;
      }
      stream.failures = 0;
      stream.paused = false;
      const seen = new Set(stream.seen);
      const fresh = uniqueBrowseListings(result.listings).filter(item => !seen.has(listingIdentity(item)));
      stream.seen.push(...fresh.map(listingIdentity));
      listings.push(...fresh);
      stream.repeated = fresh.length ? 0 : stream.repeated + 1;
      if (result.nextCursor) stream.cursor = result.nextCursor;
      if (!fresh.length && result.hasMore && result.retryable) {
        stream.paused = true;
        // Keep the visible page number until actual new cards arrive.
        continue;
      }
      stream.nextPage++;
      stream.done = !result.hasMore || stream.nextPage >= maxPages || stream.seen.length >= maxSeen;
      if (!stream.done && stream.repeated >= 2) stream.paused = true;
    }
  }
  return { streams: next, pages, listings: uniqueBrowseListings(listings), attempted, hasMore: next.some(s => !s.done && s.nextPage < maxPages) };
}
