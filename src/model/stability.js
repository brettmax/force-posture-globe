// The regional stability arithmetic, shared by the data pipeline and the page's method note.
//
// A region starts from its country's World Bank Political Stability score (0-100, higher is
// more stable). Conflict deaths recorded for the region in 2026 take away a share of that
// score: a quarter for every tenfold rise in deaths, up to 95 percent. Scaling the loss to the
// country's own score keeps war zones in already fragile countries from all landing on zero.

export const PENALTY = Object.freeze({
  sharePerTenfold: 0.25, // share of the country score lost each time deaths grow tenfold
  deathsAtOnset: 5,      // deaths at which the loss starts to bite
  maxShare: 0.95,        // a region always keeps at least 5 percent of the country score
});

// Share of the country score a region loses, 0 to maxShare.
export function conflictShare(deaths) {
  if (!(deaths > 0)) return 0;
  const share = PENALTY.sharePerTenfold * Math.log10(1 + deaths / PENALTY.deathsAtOnset);
  return Math.min(PENALTY.maxShare, share);
}

// countryScore: number 0-100, or null when the World Bank publishes none.
export function scoreRegion(countryScore, deaths) {
  if (countryScore == null) return null;
  return Math.round(countryScore * (1 - conflictShare(deaths)) * 10) / 10;
}
