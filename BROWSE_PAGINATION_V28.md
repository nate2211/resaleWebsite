# V28 — Visible next-page results

## Fixes

- V27 stored appended products but the grid rendered the first 96 matching products. In discovery order, this could leave an entire new scan invisible. V28 automatically selects **Latest round** after a successful continuation, displays that round's new unique cards and scrolls to the results heading. **All loaded** retains every previously loaded product. Both views have their own 96-card incremental rendering control.
- The results toolbar offers **Load next page** at the top as well as at the bottom. A completed scan reports the actual count of new unique listings, and reports zero explicitly for repeated or unavailable upstream pages. If a filter hides new cards, the notice shows how many and offers Reset filters. Empty or failed scans do not masquerade as new products.
- The continuation uses the original marketplace stream set (including an automatically included Rakuten stream), not an unrelated current selection. Changing the main query/category/depth or marketplace selection invalidates the old continuation. Dates from source records survive normalization.
- Each adapter receives its stream's already-seen listing identities. New candidates are prioritized before candidate and card caps, and existing bounded public-page alternatives are tried when a ZenMarket catalog repeats known results. Grailed's matching index page is authoritative when available, avoiding generic first-page HTML crowding out real later-page hits. A Grailed index page with filtered-out hits can still indicate later pages.
- No fabricated cards, no new credentials, and no change to the public-source access policy. Marketplaces may ignore page parameters or return no accessible new cards. The new UI reports these outcomes; it does not promise that every market exposes a next page.

## Install and deploy

Use Node.js 22.13+ and extract the ZIP over a clean project directory (preserve your local environment configuration separately). Run:

```sh
npm ci
npm run test:browse
npm run build:verified
npm run deploy
```

After deployment, hard-refresh the Browse page. Run an initial search, then click **Load next page**. Confirm that Latest round displays the newly discovered listings or that a zero-new-results message is shown. Select All loaded to recover earlier cards.

## Validation

Seven local browse tests passed, including the regression fixture with 150 old and 110 new cards, filtered/duplicate results, and adapter cursor identity propagation. Standalone strict TypeScript checking passed for the modified browse module, frontend marketplace adapter and Grailed route. The page TSX parsed without syntax errors. Full dependency-aware production build, browser end-to-end testing, deployment, and live marketplace responses were not verified here. Older source-pattern tests from before V27 still encode the old architecture and may fail independently of this patch.
