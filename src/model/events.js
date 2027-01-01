// What the page knows about a news report, apart from how it is drawn.

export const CATEGORIES = [
  { id: 'concentration', label: 'Concentrations', one: 'Concentration', hint: 'Where forces are massed or stationed' },
  { id: 'movement', label: 'Movements', one: 'Movement', hint: 'Forces that deployed, rotated, transited or withdrew' },
  { id: 'planned', label: 'Planned actions', one: 'Planned action', hint: 'Announced deployments, exercises and posture changes' },
];

export const THEATERS = [
  { id: 'eucom', label: 'Europe', command: 'EUCOM' },
  { id: 'centcom', label: 'Middle East', command: 'CENTCOM' },
  { id: 'indopacom', label: 'Indo-Pacific', command: 'INDOPACOM' },
  { id: 'americas', label: 'Americas', command: 'NORTHCOM / SOUTHCOM' },
  { id: 'africom', label: 'Africa', command: 'AFRICOM' },
];

export const PERIODS = [
  { id: '30', label: 'Last 30 days', days: 30 },
  { id: '60', label: 'Last 60 days', days: 60 },
  { id: 'all', label: 'Whole snapshot', days: null },
];

// The reports arrive as one list per sweep, plus the ids no longer shown (replaced by a newer
// report, folded into another, or too old). Returns what is shown, newest first.
export function mergeSweeps(lists, hidden = []) {
  const gone = new Set(hidden);
  return lists.flat().filter(e => !gone.has(e.id)).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id.localeCompare(b.id)));
}

// A report counts as "US forces" when the United States is among the actors, alone or not.
export const involvesUS = event => event.actors.includes('USA');
export const groupOf = event => (involvesUS(event) ? 'us' : 'allied');

export function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso + 'T00:00:00Z') - Date.parse(fromIso + 'T00:00:00Z')) / 86400000);
}

// filters: { categories: Set, groups: Set, theater: 'all' | id, period: id, text: string }
// asOf: the day the snapshot was taken, 'YYYY-MM-DD'.
export function filterEvents(events, filters, asOf) {
  const period = PERIODS.find(p => p.id === filters.period) || PERIODS[PERIODS.length - 1];
  const needle = (filters.text || '').trim().toLowerCase();
  return events.filter(e => {
    if (!filters.categories.has(e.category)) return false;
    if (!filters.groups.has(groupOf(e))) return false;
    if (filters.theater !== 'all' && e.theater !== filters.theater) return false;
    if (period.days != null && daysBetween(e.date, asOf) > period.days) return false;
    if (needle) {
      const hay = (e.title + ' ' + e.summary + ' ' + e.place + ' ' + (e.units || '') + ' ' + e.actors.join(' ')).toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

// Pin radius in CSS pixels. A concentration is drawn in one of four sizes by its reported
// headcount, and the legend shows the four. Sizes are classes, not a continuous scale: a pin
// must stay big enough to see and click, which a true area scale from 60 troops to 80,000
// cannot do. A report with no headcount gets the smallest size, as the legend says.
export const PIN_SIZES = [
  { min: 50000, r: 16, label: '50,000 or more' },
  { min: 10000, r: 12.5, label: '10,000 to 49,999' },
  { min: 1000, r: 9, label: '1,000 to 9,999' },
  { min: 0, r: 6.5, label: 'Under 1,000, or no figure reported' },
];
export const PIN_MIN = 6.5;
export const PIN_MAX = 16;
// A numbered pin, which groups several reports, is one size: big enough for two digits, and not
// one of the four sizes above, so it is not read as a headcount. It only grows to the size of a
// concentration of 10,000 or more inside it, which would otherwise disappear into the group.
export const PIN_GROUP = 10;
export function pinRadius(event) {
  if (event.category !== 'concentration' || !event.troops) return PIN_MIN;
  return PIN_SIZES.find(s => event.troops >= s.min).r;
}

// Groups pins that would overlap on screen. points: [{ x, y, r, index }] in pixels, already
// limited to the visible side of the globe. Returns clusters: { x, y, r, members: [index] }.
export function clusterPins(points, gap = 3) {
  const sorted = [...points].sort((a, b) => b.r - a.r || a.index - b.index);
  const clusters = [];
  for (const p of sorted) {
    let home = null;
    for (const c of clusters) {
      const reach = c.r + p.r + gap;
      const dx = c.x - p.x, dy = c.y - p.y;
      if (dx * dx + dy * dy < reach * reach * 0.6) { home = c; break; }
    }
    if (home) home.members.push(p.index);
    else clusters.push({ x: p.x, y: p.y, r: p.r, members: [p.index] });
  }
  return clusters;
}
