# Optional English Mercari link patch

For a project already using V34, the only change is in `app/lib/analysis.ts`: Mercari home is `https://jp.mercari.com/en/` and the search builder is `https://jp.mercari.com/en/search?keyword=${encodeURIComponent(query)}&order=desc&sort=created_time`. Merge this change rather than overwriting custom edits. Server-side pagination is handled by ScrapeWebsite V35; no client redeploy is required for the server URL change alone. If using V32 without the V34 browse-limit update, apply the earlier V34 client patch before this link change.
