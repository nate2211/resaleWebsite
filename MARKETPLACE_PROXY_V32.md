# ScrapeWebsite marketplace proxy — V32

This is an additive patch for the existing ScrapeWebsite Cloudflare Pages project, not a replacement website. Copy the contents of this ZIP into its root, merging `functions/` and `tests/`. Keep its existing search/scrape endpoints, frontend, package.json and deployment configuration. The patch requires no additional npm dependencies. The `_shared/resale-marketplace-v32` directory contains the compiled portable adapters from ResaleMasterLab V31 (strict TypeScript compilation was performed before packaging).

## Deployment order

1. In ScrapeWebsite project root merge this patch. Confirm `functions/api/marketplace-proxy.js` exists next to the existing search and scrape Functions. Check any existing `_routes.json` and middleware so `/api/marketplace-proxy` is included and not intercepted. Use your existing production Pages deployment command (run `npm run deploy` if that is how your project deploys Pages Functions; otherwise use its configured Pages CI or `npx wrangler pages deploy <existing build output> --project-name scrapewebsite`). The Functions folder must be included from the project root; do not deploy static files only.
2. GET `https://scrapewebsite.pages.dev/api/marketplace-proxy` (or use authenticated GET if configured). Expected: `service: scrapewebsite-marketplace-proxy`, `version: 3.2.0`, `markets` with eight entries.
3. Deploy ResaleMasterLab V32. Its existing `/api/market-search` route now forwards GET and POST to the fixed ScrapeWebsite URL. The UI continues calling its same-origin route; no CORS or browser extension is required. No silent fallback to the V31 search engine occurs. Previous unrelated legacy marketplace endpoints are retained for other features.
4. Start a fresh Browse search and inspect `count`, `hasMore`, `sources[].outcome`, `sources[].nextCursor`, and `x-rml-marketplace-upstream` in the browser's Network tab.

## Request

```json
{"query":"Supreme T-shirt","markets":["Depop","Grailed"],"page":1,"cursors":{},"seen":{}}
```

`POST` requires application/json. `page` is one-based; continuation cursor per marketplace overrides that round. Keep the query unchanged for continuation. Send `nextCursor` for each active market and stable listing identities (see `listingIdentity` in the bundled lib). The gateway preserves request and response fields, including a zero-count response with `hasMore:true` and cursor. API accepts eight named marketplaces only, not arbitrary URLs. GET provides schema/example. No browser CORS headers: this endpoint is intended for server-to-server calls.

Market adapters: Depop (bounded public price/sort discovery or separately authorized cursor feed); Grailed (public index adapter); Poshmark (candidate page); Mercari Japan (ZenMarket catalog); JDirectItems Auction (ZenMarket and Yahoo offset); Rakuten (ZenMarket and numbered search); Rakuten Rakuma (ZenMarket and candidate page); Bunjang (candidate numbered search). Depop public discovery is not native infinite scroll. Changing the host does not make native pagination possible or bypass an access challenge. Upstream requests may be unavailable or return duplicates, and free discovery may exhaust its bounded search partitions. No paid service required for public discovery.

## Optional server authentication

Set `MARKETPLACE_PROXY_TOKEN` to the same strong random secret on both ScrapeWebsite Pages production environment and ResaleMasterLab Worker. On ScrapeWebsite use Pages project Variables and Secrets (or `npx wrangler pages secret put MARKETPLACE_PROXY_TOKEN --project-name scrapewebsite`); on ResaleMasterLab use `npx wrangler secret put MARKETPLACE_PROXY_TOKEN --config wrangler.jsonc`. Never put this value in frontend JS or a NEXT_PUBLIC variable. With no secret set on ScrapeWebsite, proxy requests are public by default. Configure rate limits on both the public gateway and the proxy and respect marketplace terms and quotas. If using a separately authorized paid Depop feed, set `RML_DEPOP_AUTHORIZED_API_KEY` only on ScrapeWebsite; this patch requires the proxy token before enabling that feed. Protect the public ResaleMasterLab gateway with user authentication/rate and spend limits before enabling a paid key. The shared token authenticates the gateway but does not authenticate its end users.

## Test

`node --test tests/marketplace-proxy-v32.test.mjs` (Node 22). All ten fixture tests passed, including Pages handler, eight-market normalization, duplicate then new results, exact authorized cursor, 403/429 retry, and auth. Actual marketplace networking and Pages deployment not verified. The full ScrapeWebsite repository was not supplied in this turn, so this is a standalone merge patch, not a tested full ScrapeWebsite build.
