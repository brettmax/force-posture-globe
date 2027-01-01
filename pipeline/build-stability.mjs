// Stability scores per country and per region.
//
// Country score: World Bank Worldwide Governance Indicators, Political Stability, 0-100.
// Regional score: the country score minus a penalty that grows with the conflict deaths the
// Uppsala Conflict Data Program recorded in that region in 2026. The penalty is this project's
// own arithmetic, not an official index.
//
// Usage: node pipeline/build-stability.mjs <dataDir> <workDir> <worldbankDir> <ucdpDir>
// Reads  <dataDir>/world.json, <workDir>/regions.base.json, <workDir>/countries.base.json
// Writes <dataDir>/regions.json, <dataDir>/countries.json, <workDir>/stability.meta.json

import fs from 'node:fs';
import { scoreRegion, PENALTY } from '../src/model/stability.js';
import { makeLocator } from './lib/locate.mjs';


const [dataDir, workDir, wbDir, ucdpDir] = process.argv.slice(2);
if (!dataDir || !workDir || !wbDir || !ucdpDir) {
  console.error('usage: node build-stability.mjs <dataDir> <workDir> <worldbankDir> <ucdpDir>');
  process.exit(1);
}
const readJSON = p => JSON.parse(fs.readFileSync(p, 'utf8'));

// --- regions ------------------------------------------------------------------------------------

const regions = readJSON(workDir + '/regions.base.json');
const countries = readJSON(workDir + '/countries.base.json');
const { mustMatch, regionNear, regionNearWhere } = makeLocator(dataDir + '/world.json');
mustMatch(regions, 'regions.base.json');

// --- World Bank ----------------------------------------------------------------------------------

const rows = name => readJSON(wbDir + '/' + name)[1] || [];
const latestYear = '2025';
const score = new Map();
const history = new Map();
// The World Bank's data service returns a few economies with no ISO code; they are matched by
// name. Three more are French overseas regions, which this map draws as regions of France:
// each keeps its own World Bank score as its starting point.
const WB_NAME_TO_ISO = { 'Taiwan, China': 'TWN', Anguilla: 'AIA', 'Cook Islands': 'COK', Jersey: 'JEY', Niue: 'NIU' };
const WB_NAME_TO_REGION = { 'French Guiana': 'FRA:Guyane française', Martinique: 'FRA:Martinique', Reunion: 'FRA:Réunion' };
const isoOf = r => r.countryiso3code || WB_NAME_TO_ISO[r.country.value] || null;
const regionScore = new Map();
const unmatched = new Set();
for (const r of rows('pv_sc_2020_2025.json')) {
  if (r.value == null) continue;
  const regionId = WB_NAME_TO_REGION[r.country.value];
  if (regionId) { if (r.date === latestYear) regionScore.set(regionId, +r.value.toFixed(1)); continue; }
  const iso = isoOf(r);
  if (!iso) { unmatched.add(r.country.value); continue; }
  if (!history.has(iso)) history.set(iso, {});
  history.get(iso)[r.date] = +r.value.toFixed(1);
  if (r.date === latestYear) score.set(iso, r.value);
}
if (unmatched.size) console.log('World Bank rows with no ISO code and no name match, left out:', [...unmatched].join(', '));
const pick = name => new Map(rows(name).filter(r => r.value != null && r.date === latestYear && isoOf(r)).map(r => [isoOf(r), r.value]));
const estimate = pick('pv_est_2025.json');
const lower = pick('pv_lb_2025.json');
const upper = pick('pv_ub_2025.json');
const wbUpdated = readJSON(wbDir + '/pv_sc_2020_2025.json')[0].lastupdated;

// De facto separate administrations the World Bank does not score on their own.
const SCORED_WITH = { SOL: 'SOM', CYN: 'CYP' };
const byCode = new Map(countries.map(c => [c.code, c]));
for (const c of countries) {
  // A territory filed under its sovereign's ISO code has no score of its own.
  const sovereignIso = c.sovereign ? byCode.get(c.sovereign)?.iso3 : null;
  let source = null;
  if (c.iso3 && c.iso3 !== sovereignIso && score.has(c.iso3)) source = { iso3: c.iso3, how: 'own', of: null };
  else if (SCORED_WITH[c.code] && score.has(SCORED_WITH[c.code])) source = { iso3: SCORED_WITH[c.code], how: 'parent', of: SCORED_WITH[c.code] };
  else if (sovereignIso && score.has(sovereignIso)) source = { iso3: sovereignIso, how: 'sovereign', of: c.sovereign };
  c.score = source ? +score.get(source.iso3).toFixed(1) : null;
  c.scoreFrom = source ? source.how : null;
  c.scoreOf = source ? source.of : null;
  c.estimate = source && estimate.has(source.iso3) ? +estimate.get(source.iso3).toFixed(2) : null;
  c.low = source && lower.has(source.iso3) ? +lower.get(source.iso3).toFixed(1) : null;
  c.high = source && upper.has(source.iso3) ? +upper.get(source.iso3).toFixed(1) : null;
  const h = source ? history.get(source.iso3) : null;
  c.history = h ? ['2020', '2021', '2022', '2023', '2024', '2025'].map(y => (h[y] == null ? null : h[y])) : null;
}

// --- UCDP ----------------------------------------------------------------------------------------

function parseCSV(text) {
  const out = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); out.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); out.push(row); }
  return out;
}

// Candidate events UCDP itself flags as doubtful on the points this map depends on.
const EXCLUDED_STATUS = new Set(['Check deaths', 'Check geography', 'Check vague or biased source']);
const files = fs.readdirSync(ucdpDir).filter(f => f.endsWith('.csv')).sort();
const events = new Map(); // later releases replace earlier versions of the same event id
for (const file of files) {
  const table = parseCSV(fs.readFileSync(ucdpDir + '/' + file, 'utf8').replace(/^\uFEFF/, ''));
  const head = table[0];
  const col = Object.fromEntries(head.map((h, i) => [h, i]));
  for (const r of table.slice(1)) {
    if (r.length !== head.length) continue;
    events.set(r[col.id], {
      status: r[col.code_status],
      precision: +r[col.where_prec],
      lat: +r[col.latitude],
      lng: +r[col.longitude],
      deaths: +r[col.best] || 0,
      start: r[col.date_start].slice(0, 10),
      end: r[col.date_end].slice(0, 10),
      dyad: r[col.dyad_name],
      country: r[col.country],
      adm1: col.adm_1 == null ? '' : r[col.adm_1],
    });
  }
}

// UCDP keeps the historical name of some states in brackets; readers know them by today's.
const tidyActors = s => s.replace(/ \((Soviet Union|North Yemen|Zaire|Burma|Kampuchea|Yugoslavia|Malagasy|Rhodesia|North Vietnam)\)/g, '').replace(/XXX\d+/g, 'unidentified armed group').replace(/ - /g, ' \u2013 ');

const tally = { total: events.size, excludedStatus: 0, excludedDeaths: 0, countryOnly: 0, countryOnlyDeaths: 0, noPlace: 0, noPlaceDeaths: 0, offMap: 0, offMapDeaths: 0, placed: 0, placedDeaths: 0, movedAcrossBorder: 0, movedDeaths: 0, movedByName: 0, movedByNameDeaths: 0 };

// UCDP names countries its own way ("DR Congo (Zaire)"). Which map country each name means is
// learned from where its precisely located events land: any country that takes a tenth or more
// of a name's events counts as that name's country. The map country of the same name always
// counts as well, however few events land there: UCDP files Israel and the Palestinian
// territories under "Israel", nearly all of those events fall in Palestine, and by the tenth
// rule alone an event inside Israel would be moved across the line.
const votes = new Map();
for (const e of events.values()) {
  if (EXCLUDED_STATUS.has(e.status) || !(e.precision >= 1 && e.precision <= 3) || !Number.isFinite(e.lat) || !Number.isFinite(e.lng)) continue;
  const at = regionNear(e.lng, e.lat);
  if (at < 0) continue;
  if (!votes.has(e.country)) votes.set(e.country, new Map());
  const m = votes.get(e.country);
  m.set(regions[at].country, (m.get(regions[at].country) || 0) + 1);
}
const foldName = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s*\(.*?\)\s*/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const codeByName = new Map(countries.map(c => [foldName(c.name), c.code]));
const homeOf = new Map();
for (const [name, m] of votes) {
  const total = [...m.values()].reduce((a, b) => a + b, 0);
  const home = new Set([...m].filter(([, n]) => n >= total * 0.1).map(([code]) => code));
  const own = codeByName.get(foldName(name));
  if (own) home.add(own);
  homeOf.set(name, home);
}
// Natural Earth's border can run a kilometre or two off the true line, which drops a border
// town's events into the neighbour. An event that lands outside the country UCDP files it under
// moves to a region of that country if one lies within about 13 km.
// UCDP files Israel and the Palestinian territories under the one name "Israel", and says which
// in its first-level field. That field decides the side, so an event in East Jerusalem that the
// dataset places in the West Bank is counted there, although the map's line runs east of it.
const PALESTINE = /west bank|gaza/i;
const homeFor = e => (e.country === 'Israel' && e.adm1 ? new Set([PALESTINE.test(e.adm1) ? 'PSX' : 'ISR']) : homeOf.get(e.country));
function placeByCountry(e) {
  const index = regionNear(e.lng, e.lat);
  const home = homeFor(e);
  if (index < 0 || !home || home.has(regions[index].country)) return index;
  const better = regionNearWhere(e.lng, e.lat, i => home.has(regions[i].country));
  if (better < 0) return index;
  tally.movedAcrossBorder++; tally.movedDeaths += e.deaths;
  return better;
}
// The same holds inside a country. The dataset names the first-level unit an event belongs to,
// and Natural Earth draws some of those units elsewhere than the state does: its "West Darfur"
// takes in the north-west of North Darfur. Where the dataset's name is one region of the
// country on this map, and that region lies close to the point, the event is counted there.
const UNIT_WORDS = /\b(state|province|provincia|governorate|region|oblast|district|department|departamento|county|prefecture|municipality|city|wilaya|wilayah|autonomous|republic|territory|division|area|zone|of|the|al|el)\b/g;
const foldUnit = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(UNIT_WORDS, ' ').replace(/\s+/g, ' ').trim();
const regionByName = new Map(); // country code -> Map(folded name -> row, or -1 when two regions share the name)
regions.forEach((r, i) => {
  const key = foldUnit(r.name);
  if (!key) return;
  if (!regionByName.has(r.country)) regionByName.set(r.country, new Map());
  const names = regionByName.get(r.country);
  names.set(key, names.has(key) ? -1 : i);
});
function placeEvent(e) {
  const index = placeByCountry(e);
  if (index < 0) return index;
  const named = regionByName.get(regions[index].country)?.get(foldUnit(e.adm1));
  if (named == null || named < 0 || named === index) return index;
  // Within about two degrees: a slip in the dataset's own field must not carry an event across a country.
  if (regionNearWhere(e.lng, e.lat, i => i === named, [0.1, 0.25, 0.5, 1, 1.5, 2]) !== named) return index;
  tally.movedByName++; tally.movedByNameDeaths += e.deaths;
  return named;
}
const countryOnly = new Map(); // deaths UCDP could place in a country but not in a region
let firstDay = '9999', lastDay = '0000';
const perRegion = regions.map(() => ({ deaths: 0, events: 0, dyads: new Map() }));
const perCountry = new Map();
for (const e of events.values()) {
  if (EXCLUDED_STATUS.has(e.status)) { tally.excludedStatus++; tally.excludedDeaths += e.deaths; continue; }
  // The last day covered is the latest day an event began: a few loosely dated events have
  // ranges that run past the end of the last monthly release.
  if (e.start < firstDay) firstDay = e.start;
  if (e.start > lastDay) lastDay = e.start;
  if (!Number.isFinite(e.lat) || !Number.isFinite(e.lng)) { tally.noPlace++; tally.noPlaceDeaths += e.deaths; continue; }
  // Precision 6 means only the country is known: the point is a stand-in, used here only to
  // tell which country. Precision 7 is international waters or airspace.
  if (e.precision === 6) {
    const where = regionNear(e.lng, e.lat);
    if (where < 0) { tally.noPlace++; tally.noPlaceDeaths += e.deaths; continue; }
    const code = regions[where].country;
    countryOnly.set(code, (countryOnly.get(code) || 0) + e.deaths);
    tally.countryOnly++; tally.countryOnlyDeaths += e.deaths;
    continue;
  }
  if (!(e.precision >= 1 && e.precision <= 5)) { tally.noPlace++; tally.noPlaceDeaths += e.deaths; continue; }
  const index = placeEvent(e);
  if (index < 0) { tally.offMap++; tally.offMapDeaths += e.deaths; continue; }
  tally.placed++; tally.placedDeaths += e.deaths;
  const agg = perRegion[index];
  agg.deaths += e.deaths; agg.events++;
  agg.dyads.set(e.dyad, (agg.dyads.get(e.dyad) || 0) + e.deaths + 0.001);
  const code = regions[index].country;
  if (!perCountry.has(code)) perCountry.set(code, { deaths: 0, events: 0 });
  perCountry.get(code).deaths += e.deaths; perCountry.get(code).events++;
}

// --- scores --------------------------------------------------------------------------------------

// Two regions of one country can share a name (Minsk the city and Minsk the region): add the kind.
const nameCount = new Map();
for (const r of regions) nameCount.set(r.country + '|' + r.name, (nameCount.get(r.country + '|' + r.name) || 0) + 1);
const kindsOf = new Map();
for (const r of regions) { const k = r.country + '|' + r.name; if (!kindsOf.has(k)) kindsOf.set(k, new Set()); kindsOf.get(k).add(r.kind || ''); }
const displayName = r => {
  const k = r.country + '|' + r.name;
  const base = r.name || byCode.get(r.country)?.name || r.country;
  return nameCount.get(k) > 1 && kindsOf.get(k).size > 1 && r.kind ? base + ' (' + r.kind + ')' : base;
};

// Deaths known only at country level are shared among the country's regions in proportion to
// the deaths that could be located there; with none located, they are shared evenly.
const regionCount = new Map();
for (const r of regions) regionCount.set(r.country, (regionCount.get(r.country) || 0) + 1);
const regionsOut = regions.map((r, i) => {
  // A region the World Bank scores separately starts from its own score.
  const ownScore = regionScore.has(r.id);
  const base = ownScore ? regionScore.get(r.id) : byCode.get(r.country)?.score ?? null;
  const agg = perRegion[i];
  const extra = countryOnly.get(r.country) || 0;
  const located = perCountry.get(r.country)?.deaths || 0;
  const share = extra ? Math.round(located > 0 ? (extra * agg.deaths) / located : extra / regionCount.get(r.country)) : 0;
  const top = [...agg.dyads.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    id: r.id,
    name: displayName(r),
    country: r.country,
    kind: r.kind || null,
    score: scoreRegion(base, agg.deaths + share),
    deaths: agg.deaths,
    deathsShared: share,
    events: agg.events,
    conflict: agg.events ? tidyActors(top[0]) : null,
    ownScore: ownScore || undefined,
  };
});

for (const c of countries) {
  const mine = regionsOut.filter(r => r.country === c.code);
  const scored = mine.map(r => r.score).filter(s => s != null);
  c.regions = mine.length;
  c.regionLow = scored.length ? Math.min(...scored) : null;
  c.deaths = (perCountry.get(c.code)?.deaths || 0) + (countryOnly.get(c.code) || 0);
  c.deathsCountryOnly = countryOnly.get(c.code) || 0;
  c.events = perCountry.get(c.code)?.events || 0;
}

const line = arr => '[\n' + arr.map(x => JSON.stringify(x)).join(',\n') + '\n]\n';
fs.writeFileSync(dataDir + '/regions.json', line(regionsOut));
fs.writeFileSync(dataDir + '/countries.json', line(countries));
const meta = {
  worldBank: { indicator: 'GOV_WGI_PV.SC', dataYear: +latestYear, updated: wbUpdated, scored: countries.filter(c => c.scoreFrom === 'own').length },
  ucdp: { files, firstDay, lastDay, ...tally },
  penalty: PENALTY,
  regions: regionsOut.length,
  regionsWithDeaths: regionsOut.filter(r => r.deaths > 0).length,
};
fs.writeFileSync(workDir + '/stability.meta.json', JSON.stringify(meta, null, 2) + '\n');
console.log(JSON.stringify(meta));
