/** Retry only known public image hosts; never turn arbitrary listing URLs into proxy requests. */
export function listingImageCandidates(source: string, marketplace: string): string[] {
  const fallback = "/listing-placeholder.svg";
  if (!source || source === fallback) return [fallback];
  try {
    const u = new URL(source);
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.port) return [fallback];
    const host = u.hostname.toLowerCase();
    const hosts = ["img.fril.jp", "image.rakuten.co.jp", "thumbnail.image.rakuten.co.jp", "tshop.r10s.jp", "img.zenmarket.jp", "zenmarket.jp"];
    const approved = hosts.some(h => host === h || host.endsWith(`.${h}`));
    const sources = [u.href];
    if (["Rakuten", "Rakuten Rakuma"].includes(marketplace) && approved && u.protocol === "https:") sources.push(`/api/image-proxy?url=${encodeURIComponent(u.href)}`);
    return [...new Set([...sources, fallback])];
  } catch { return [fallback]; }
}
