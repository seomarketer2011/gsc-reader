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

/** Applies only when the domain was absent from a successful search. */
export function absenceStatus(organicCount: number | null) {
  return organicCount !== null && organicCount >= 100 ? "not_ranking" : "coverage_incomplete";
}

export function homeAbsenceView(row: {
  hasHome: boolean;
  check: { error: string | null; organicCount: number | null } | null;
  home: { position: number } | null;
}) {
  if (!row.hasHome || !row.check || row.check.error || row.home) return null;
  return absenceStatus(row.check.organicCount) === "not_ranking" ? "missing" : "incomplete";
}
