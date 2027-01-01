// How dates, places and numbers are written on the page.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-12-18' -> '18 Dec 2026'; '2027-03' -> 'Mar 2027'. Day first, as military and wire copy write it.
export function formatDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  const month = MONTHS[Number(m) - 1];
  if (!month) return iso;
  return d ? `${Number(d)} ${month} ${y}` : `${month} ${y}`;
}

export function formatWindow(start, end) {
  if (start && end) return `${formatDate(start)} to ${formatDate(end)}`;
  if (start) return `from ${formatDate(start)}`;
  if (end) return `until ${formatDate(end)}`;
  return '';
}

// 52.38, 17.85 -> '52°23′N 17°51′E'
export function formatCoord(lat, lng) {
  const part = (v, pos, neg) => {
    const a = Math.abs(v);
    let deg = Math.floor(a);
    let min = Math.round((a - deg) * 60);
    if (min === 60) { deg += 1; min = 0; }
    return `${deg}°${String(min).padStart(2, '0')}′${v >= 0 ? pos : neg}`;
  };
  return `${part(lat, 'N', 'S')} ${part(lng, 'E', 'W')}`;
}

export const formatCount = n => (n == null ? '' : Math.round(n).toLocaleString('en-US'));

export function formatScore(score) {
  return score == null ? 'No score' : score.toFixed(score < 10 ? 1 : 0);
}

// Folds a name for matching: accents, case and punctuation are dropped, so "Côte d'Ivoire",
// "cote d ivoire" and "COTE D'IVOIRE" all compare equal, and "Turkiye" finds "Türkiye".
export function foldText(text) {
  return String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
