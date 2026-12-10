# V30 — server-side browsing, no extension

## Default deployment (no new credentials)

Run `npm ci`, `npm run test:browse`, `npm run build:verified`, and `npm run deploy`. Start a fresh search after a hard refresh. The browser only calls the existing same-origin `/api/listings` relay; there is no browser extension or background tab.

The original Depop capture demonstrated that `page=2` is not proof of a second page: the React search state still had the initial page parameter, 24 items, and an opaque continuation cursor. The unconfigured/free mode now requests distinct normal price-filtered public searches (0–15, 15–25, 25–40, etc.) rather than sending `page=2` again. These are additional discovery rounds, NOT the exact next Depop infinite-scroll page. A returned card must have a genuine URL, positive price and Depop photo; cards outside the requested price band indicate an ignored filter and are not added. A maximum of two bands per stream per click is checked. Transport failures preserve the failed band's cursor; duplicates do not erase prior results. A completed set of bands is not a claim that all marketplace inventory was browsed. Public access, filters and responses may vary. Use only with appropriate authorization and in compliance with marketplace terms; access restrictions are not circumvented by the new continuation code.

## Optional genuine cursor continuation

For authorized use, the project includes a server-side adapter for the documented API.SH Depop search interface (https://api.sh/docs/depop-search). It requests `q`, `country=us`, `limit=24`, and the previous response's opaque `next_cursor` as `cursor`. Provider mode starts on the provider's first page, never reuses the HTML cursor. A null `next_cursor` is an explicit terminal result. Provider calls may incur charges. The service is third-party, not Depop's official selling API; obtain necessary permissions before enabling. Restrict the deployment to authorized users (e.g. Cloudflare Access) and set provider spend limits before enabling a paid key on the server. The application itself does not implement per-user billing/rate limiting for this optional adapter.

Only after those prerequisites, set a Worker secret with `npx wrangler secret put RML_DEPOP_AUTHORIZED_API_KEY` and redeploy if necessary. For local testing use the same server environment variable. Never put the key in NEXT_PUBLIC variables or frontend source. Without this secret, no requests are made to the provider. If the configured feed fails, the same cursor can be retried; it does not silently switch to unrelated search data.

## UI and validation

New unique listings select Latest round automatically. If there are no new products, the accumulated All loaded view returns and the status explains what happened. The button remains present, becomes retryable for transient failures, and is explicitly disabled only when configured streams finish or the search is invalidated. The prior limits (20 successful pages and 600 seen listings per stream) still apply. Existing marketplace adapters remain in place.

`npm run test:browse` runs regression tests for duplicate responses, continuation, provider cursor forwarding through the server relay, free discovery, retry, cancellation and card visibility. These are local fixture/mock tests, not live marketplace or end-to-end browser verification.
