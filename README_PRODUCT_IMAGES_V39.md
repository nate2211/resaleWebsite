# ResaleMasterLab V39: larger product cards and image recovery

Based on V32 full project with V34 client browse-limit patch and V35 English Mercari links. Uses ScrapeWebsite marketplace proxy wire version 3.2.0. No Browser Bridge.

For an existing deployment, merge these five files (the small client patch contains only these files plus this README):
- app/page.tsx
- app/globals.css
- app/lib/listing-images.ts
- app/api/image-proxy/route.ts
- tests/product-images-v39.test.mjs

Photo cards use responsive columns (220px minimum on wider screens), 4:5 image area, and contain fit so garments are not cropped. Mobile uses two columns, one on very narrow screens. Existing product actions and pagination are unchanged. Direct photos load lazily. If an approved Rakuma/Rakuten HTTPS image fails, the card tries the existing same-origin image relay once and then a clearly visible placeholder. It never loops indefinitely. The relay accepts only allowed hosts, uses bounded response reads and rejects active SVG/non-raster content. No new API keys or credentials.

Run `node --test tests/product-images-v39.test.mjs tests/market-browse-v27.test.mjs tests/market-proxy-v32.test.mjs` (17 passed here). The tests include strict TypeScript compilation of the image helper and image relay, simulated image requests, and browse/gateway regressions. CSS and component wiring were checked statically; full Vinext production build and actual browser rendering were not tested here because dependencies are not installed. Deploy with your existing verified command, or `npm ci`, `npm run build:verified`, then `npx wrangler deploy --config dist/server/wrangler.json` after verifying the generated artifact. Deploy the matching ScrapeWebsite proxy V39 first. Refresh the site and start a fresh search.

The full source archive retains the original V32 deployment script; if your local project already has the corrected Wrangler deployment command or other custom changes, use the small patch instead of overwriting the whole project.
