export const rankViews = [
  { view: "top20", cutoff: 20, label: "Top 20" },
  { view: "top10", cutoff: 10, label: "Top 10" },
  { view: "top3", cutoff: 3, label: "Top 3" },
  { view: "first", cutoff: 1, label: "#1" },
] as const;

export function homeRanksWithin(
  row: { check: { error: string | null } | null; home: { position: number } | null },
  cutoff: number,
) {
  return !!row.check && !row.check.error && !!row.home &&
    row.home.position >= 1 && row.home.position <= cutoff;
}
