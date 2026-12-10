# V31 — Unified market search API

## Main route

`GET /api/market-search` returns version, supported marketplaces, and whether the optional Depop cursor provider is configured. `POST /api/market-search` performs a bounded search. It uses the existing Vinext/Cloudflare application (not a separately deployed Pages Functions project), following the user's ScrapeWebsite federated search pattern.

```json
{
  "query": "Supreme T-shirt",
  "markets": ["Depop", "Grailed", "Poshmark", "Mercari Japan", "JDirectItems Auction", "Rakuten", "Rakuten Rakuma", "Bunjang"],
  "page": 1,
  "cursors": {},
  "seen": {}
}
```

The request's `page` is one-based and represents an application round. Each source token overrides this value. For a subsequent request, include only markets with `hasMore: true`, return each `nextCursor` in `cursors`, and supply previously loaded stable listing identities in `seen[market]`. The website does this automatically per query variant and marketplace. The `listingIdentity` helper lives in `app/lib/market-browse.ts`.

Response fields: `version`, `requestId`, `state`, `query`, `page`, `count`, `results`, `sources`, `hasMore`, `cursors`, `elapsedMs`. Each source provides `marketplace`, `status`, `message`, `listings`, `hasMore`, `nextCursor`, `retryable`, `continuation`, `outcome`, `returnedCount`, `duplicateCount`, `upstreamPage` when applicable, `observedCursor` when applicable, `totalResults` if available, and `diagnostics` (transports, attempted URLs, readable responses, validated upstream cards, ignored filter responses, observed HTTP statuses). No secret or provider cursor is put into attempted URLs. `returnedCount` describes the final candidate batch before duplicate elimination; `diagnostics.upstreamCards` counts validated cards across inspected responses (may include repeats).

`HTTP 200` is not evidence of new listings. `count` and `outcome` show actual results. `503` when all selected sources are temporarily unavailable still returns structured sources with retry state. `400` indicates invalid input. A duplicate page can advance an upstream token without incrementing the visible round; failed requests retain their position. Public discovery may finish at its configured bound even if the marketplace still has listings.

## Marketplace-specific URL and continuation research

| Market | Public search pattern | Implementation |
|---|---|---|
| Depop | `https://www.depop.com/search/?q=Supreme` | Public HTML/RSC first batch, then 20 bounded price/sort discovery partitions; optional authorized cursor feed. No native numbered HTML paging. |
| Grailed | `https://www.grailed.com/shop?query=Supreme` | Retained current public listing-index adapter; zero-based upstream index page, strict validation and limited product hydration. |
| Poshmark | `https://poshmark.com/search?query=Supreme&type=listings&src=ac&page=2` | Existing candidate numbered URL; verified by new distinct products, not by HTTP 200. |
| Mercari Japan | `https://jp.mercari.com/search?keyword=Supreme` | ZenMarket catalog/store 27 `p=2`; direct search on first page only. No fabricated direct numbered Mercari URLs. |
| Yahoo Japan Auctions / JDirectItems Auction | `https://auctions.yahoo.co.jp/search/search?p=Supreme&b=51&n=50` | ZenMarket store 28; direct offset pagination fallback, 50 per requested page. |
| Rakuten | `https://search.rakuten.co.jp/search/mall/Supreme/?p=2` | ZenMarket store 0 and direct numbered URL. Official Rakuten API exists but requires its own credentials; not implemented here. |
| Rakuma | `https://fril.jp/s?query=Supreme&page=2` | ZenMarket store 25 and existing candidate public page URL. Exact free-text page parameter is not live verified. |
| Bunjang Global | `https://globalbunjang.com/search?q=Supreme&page=2` | Public search and existing candidate `page` parameter; native page continuation not confirmed, duplicate detection prevents treating it as successful. |

Public query filters and candidate URL patterns may change. The project checks content rather than assuming the numbered URL works. No third-party account, extension, or headless browser is required for public discovery. Respect each market's terms, robots rules, and request limits; use authorized feeds if restricted.

Research links (checked December 10, 2026):
- Depop selling API (seller inventory, not public market-wide search): https://partnerapi.depop.com/api-docs/reference/
- Third-party API.SH documented market-wide Depop cursor: https://api.sh/docs/depop-search
- Independent public-page pagination observations: https://browse.sh/skills/depop.com/search-listings-p8xawn
- Depop public price filters / newly listed sort evidence: https://apify.com/romantic_boysenberry/depop-product-search-scraper/input-schema and https://apify.com/ahmed_jasarevic/depop-scraper/input-schema
- Grailed data provider paging reference: https://api.sh/docs/grailed-search
- Poshmark official search help: https://support.poshmark.com/s/topic/0TO1I000000kJqqWAE/faqs?language=en_US
- Mercari JP search example: https://www.searchapi.org/docs/mercari-jp-search-api
- ZenMarket cross-site search: https://zenmarket.jp/en/blog/post/13489/search-functionality-improvements
- Yahoo Auctions offset example: https://www.octoparse.jp/template/yahoo-auctions-product-scraper
- Rakuten official item search page/hits parameters: https://webservice.rakuten.co.jp/documentation/ichiba-item-search
- Rakuma public numbered brand listing example: https://fril.jp/brand/782/keyword/452/page/10
- Bunjang public search and product examples: https://globalbunjang.com/search?q=q7 and https://globalbunjang.com/product/363658630

## Free versus true Depop continuation

The supplied HTML had 24 valid cards, 62,600 marketplace-reported matches, and a native `page_info` continuation cursor. The public search URL's numbered page parameter did not advance the embedded state. This new endpoint **does not** pass an observed native HTML cursor to an undocumented protected API. The no-credential path uses ordinary filtered public searches, verifies their returned prices, skips duplicate-only or demonstrably ignored filters, and keeps the next discovery token. A blocked response stops the current attempt. This is additional discovery, not true sequential infinite scroll. It can still yield zero new products.

For true sequential Depop cursor paging, the documented third-party API.SH adapter is optional. It must be configured before starting a fresh search, with authorized access and an API key. It may incur charges. Protect `/api/market-search` with Cloudflare Access or appropriate per-client rate limits and configure provider spend limits **before** enabling the key, because the route otherwise accepts public requests. Do not embed the key in frontend code. The optional provider is not Depop's official seller API.

```powershell
npx wrangler secret put RML_DEPOP_AUTHORIZED_API_KEY --config wrangler.jsonc
```

Each feed response uses its own `next_cursor`; `null` indicates explicit provider exhaustion. The free and paid cursor namespaces are never mixed.

## Deployment

```powershell
npm ci
npm run test:browse
npm run build:verified
npm run deploy
```

After deployment, GET `https://resalemasterlab.cloud-cord.com/api/market-search` should return version `3.1.0` and eight markets. Use the browser Network tab to inspect POST responses for `count`, `sources[].outcome`, `sources[].hasMore`, and `cursors`. A new search is required after upgrading. Use `npm run check:production` for the existing smoke test, which now also checks the unified endpoint.

## Verification

- 8 new unified API fixture tests: all eight adapters, normalized products, ignored/duplicate responses, next-page retries, exact authorized cursor forwarding, source failure, URL formats and new-card rendering past 96.
- 12 retained V27/V30 browse regressions.
- Real supplied Depop HTML parsed offline: 24 valid products, has_more true, observed cursor, reported total 62,600.
- Strict TypeScript compilation for the endpoint and its imports using the installed compiler.
- Full Vinext production build and live deployment not performed in the environment: required project dependencies are not installed. Marketplace responses are mocked in automated tests. Live free and credentialed pagination remain unverified.

The main search route is new; older relay and comparison endpoints remain for other application tools. No extension is included or used by this route. Upstream provider requests are bounded, no arbitrary user-provided URL is accepted, public direct redirects are limited to the same host (www alias permitted), and direct challenges are not bypassed. Existing legacy catalog/index adapters are retained; their live availability is not guaranteed. Keep the configured page and rate limits in production.
