export const runtime = "edge";

export async function GET() {
  return Response.json({
    ok: true,
    release: "v32-scrapewebsite-marketplace-proxy",
    marketSearch: { endpoint: "/api/market-search", version: "3.2.0", upstream: "https://scrapewebsite.pages.dev/api/marketplace-proxy", serverParsing: true, browserBridgeRequired: false },
    revision: "live-source-ranking-v26",
    marketplaceRequests: "scrapewebsite-proxy-for-main-browse",
    grailedSearch: "quality-ranked-current-index-and-product-page-parser",
    grailedCardValidation: "canonical-url-positive-price-real-listing-photo",
    grailedImagePolicy: "prd-listing-only-no-measurement-misc-placeholder",
    browserBindingAvailable: false,
    cloudflareMarketplaceFetches: "ordered-depop-official-api-reader-index-recovery",
    grailedPublicIndexFetches: "one-40-hit-json-page-per-active-or-sold-search",
    marketplacePagination: "append-unique-pages-up-to-20",
    depopCardValidation: "listing-slug-positive-price-media-photos-only",
    productionDomain: "resalemasterlab.cloud-cord.com",
    navigation: "complete-sticky-responsive-menu",
    marketplaceBatchSize: { standard: 3, allMarkets: 2 },
    marketplaceRelayConcurrency: 3,
    depopDiscovery: "public-search-partitions-or-authorized-provider-cursor",
    mercariJapanDiscovery: "zenmarket-mercari-store-27-catalog-and-page-sources",
    zenMarketDiscovery: {
      mercariJapan: "store-27-catalog-plus-mercari-and-cross-site-pages",
      jdirectItems: "store-28-catalog-plus-yahoo-and-cross-site-pages",
      rakuten: "store-0-catalog-plus-rakuten-and-cross-site-pages",
      rakuma: "store-25-catalog-plus-rakuma-and-cross-site-pages",
    },
    tools: ["thrift-check", "listing-template"],
    visualComparisonProxy: "bounded-approved-image-hosts",
  }, {
    headers: { "cache-control": "no-store" },
  });
}
