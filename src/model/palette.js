// The data colours that the globe draws with. The page chrome takes its colours from the CSS
// tokens in index.html; these are kept here as well because the WebGL layers and the tests
// need them as numbers.

// Stability ramp, from calm (score 100) to hot (score 0). One family of warm hues, and it runs
// one way in lightness: toward dark on a light page, toward bright on a dark page, so the calm
// end recedes into the land colour and the unstable end stands out in both.
export const HEAT_STOPS = {
  light: ['#f4efe2', '#f5dc9c', '#f2aa4c', '#db5a35', '#7a1626'],
  dark: ['#1f2b37', '#46283c', '#a3302f', '#e7782d', '#ffd65c'],
};

// Who is involved in a report. Checked for colour-blind separation with the dataviz validator.
export const GROUP_COLORS = {
  light: { us: '#1f6fd0', allied: '#00856b' },
  dark: { us: '#338ced', allied: '#00a888' },
};
