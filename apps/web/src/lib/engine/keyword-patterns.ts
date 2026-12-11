// Older campaigns store expanded keywords. Reconstruct their patterns using
// the same town names the generator used, keeping the original keyword IDs.
export function keywordPatterns(
  domains: { location: string | null }[],
  keywords: { keyword: string }[],
) {
  const towns = [...new Set(domains.map((d) => d.location?.trim().toLowerCase()).filter((t): t is string => !!t))]
    .sort((a, b) => b.length - a.length);
  const escape = (town: string) => town.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const places = towns.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${towns.map(escape).join("|")})(?![\\p{L}\\p{N}])`, "gu") : null;
  const byKeyword = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const { keyword } of keywords) {
    const text = keyword.trim().toLowerCase();
    const located = places ? text.replace(places, "{location}") : text;
    const pattern = located !== text
      ? located.replace(/\b[a-z]{1,2}\d{1,2}[a-z]?\b/g, "{postcode}")
      : text;
    byKeyword.set(keyword, pattern);
    counts.set(pattern, (counts.get(pattern) ?? 0) + 1);
  }
  return { byKeyword, counts };
}

export function patternLabel(pattern: string, campaignName: string) {
  const area = /\bLondon\b/i.test(campaignName) ? "London" : "{town}";
  const name = pattern.replaceAll("{location}", area).replaceAll("{postcode}", "Postcode");
  return name.charAt(0).toUpperCase() + name.slice(1);
}
