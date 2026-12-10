# V27 — Intelligent marketplace browsing

## How to use

1. Start the existing application (`npm ci`, then `npm run dev`). Use Node 22.13+.
2. Open Browse, choose the marketplaces, and open International Markets if needed.
3. Enter a search such as `Supreme box logo tee`, `BAPE shark hoodie`, or `Raf Simons T-shirt`.
4. Choose Quick, Smart (default), or Deep, then **Load real listings**.
5. Use **Browse more listings** to continue independent query streams. Use **Show more loaded cards** to reveal already downloaded results without another request.
6. Review price, source URL, listing photos, actual availability, shipping, and authenticity before buying.

## What's changed

- Quick schedules 1 page per market. Smart schedules up to 2 queries × 2 pages = 4 page searches per market per round. Deep schedules up to 3 queries × 3 pages = 9 page searches per market per round. Each page search may use existing adapter fallbacks. The actual count depends on available variants, source pagination and failures; it is not a guaranteed listing count.
- Independent continuation state per marketplace and query. Round-robin scheduling gives each variant a turn. Transient unavailable results retain their page cursor for a later retry; two failed rounds stop the stream. Two consecutive duplicate-only pages, 20 pages, or at least 600 unique records per stream also stop it. At most one page search per marketplace runs at a time; the existing shared relay concurrency limit is retained.
- Query expansion uses curated Japanese brand and apparel aliases, English synonyms, and available local-model query suggestions. It is deterministic without an AI model. It does not generate fabricated marketplace products. Japanese/Korean apparel keywords also improve category classification.
- Listing identity deduplicates ZenMarket item codes independent of search tracking parameters and recognizes equivalent official product URLs. Grailed and Poshmark stable IDs also deduplicate slug changes. Only records with positive prices, titles and images enter the new browse result pipeline; existing strict Depop/Grailed checks remain. Per-page candidates are retained until validation (up to 120 for other sources; 40 for Grailed/Depop).
- Product hydration cannot assign an unrelated first parsed product to another listing. Later Depop pages do not re-use the known first-page-only catalog/index fallbacks. Mercari's direct first-page search fallback is not repeated for every subsequent ZenMarket page.
- Comparables use an inverted token index and precomputed tokens. Results display in groups of 96 cards instead of mounting the entire inventory at once. Cancellation stops queued scan work at page boundaries; in-flight requests use abort signals. Search status reports completed requests.
- The existing Cloudflare/Vinext app, adapters, domain, account settings, and resale tools remain intact.

## Validation

`npm run test:browse` exercises localization, multi-page round robin, stable identities, exhausted streams, repeated pages, retry and cancellation. Standalone strict TypeScript checks cover the browse module, frontend marketplace adapter and modified routes. This package was not deployed; full production build and real-time marketplace availability were not verified in the packaging environment. Existing older source-pattern tests may need updating for the new scan architecture.

## Deploy

`npm ci`, `npm run test:browse`, `npm run build:verified`, then `npm run deploy` with your existing authenticated Cloudflare account. Verify `/api/health` and the Browse workspace afterward.

## Limits

Marketplaces may require credentials, restrict automated access, rate-limit, omit pagination, or return dynamic content; a public search URL does not guarantee a server-rendered listing page. This update doesn't add CAPTCHA circumvention, login automation, new marketplace API credentials, or a headless browser. It keeps the existing adapters and shows unavailable or exhausted streams rather than promising complete catalog access. Price conversions remain the previous approximate exchange-rate presets; source asking prices are not sold comps or guaranteed profit.
