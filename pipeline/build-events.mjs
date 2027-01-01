// The news layer: merges every sweep of collected reports with its fact-check verdicts.
//
// Each report was written by a research agent from a public source, then checked by a second
// agent that tried to refute it against that source. Only reports the check confirmed, or
// corrected, are published. Duplicates of one development are folded into the best-sourced one,
// a newer report replaces the one it updates, and a report drops off when it is too old to be
// news (the rule is expiryOf in lib/reports.mjs).
//
// This file is a library. Run it through refresh.mjs:
//   node pipeline/refresh.mjs build --sealed-only
//
// A sweep is a folder research/<date>/ holding sweep/<beat>.json (the reports) and
// verified/<beat>.json (one verdict per report). Sweeps are read oldest first.

import fs from 'node:fs';
import { makeLocator } from './lib/locate.mjs';
import { angleBetween } from '../src/geo/math.js';
import { validate, withFixes, readRows, isDate, isLooseDate, isHttps, hasMarkup, clean, dayOf, addDays, expiryOf, dateOfBatch, kmBetween, actorCodesOf, Refusal, LIMIT_KM, LIFE, DAYS_AHEAD, UPDATE_SLACK_DAYS } from './lib/reports.mjs';

const readJSON = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const KM = 6371;

// --- judgements made by hand on the first sweep (2026-12-30), each after reading the record ---------
// Later sweeps carry the same judgements in their own files: an "overtaken" verdict, a null
// troops field, an "updates" id. Nothing below needs editing for a weekly refresh.

// Reports the checkers flagged as overtaken by later events, and which a read of the checker's
// note showed should not be published at all.
const OVERTAKEN = new Set([
  'europe-03', 'outlook-02', // a draft order tied to a government shutdown that was averted on 11 December
]);
// Left out for other reasons, each read one by one.
const LEFT_OUT = new Map([
  ['europe-23', 'a list of exercises across four regions with no single place to pin'],
  ['gapfill-15', 'a worldwide total of UK personnel with no single place to pin'],
]);
// A personnel figure that is a legal ceiling, not troops in place, must not size a pin.
const NOT_A_HEADCOUNT = new Set([
  'gapfill-19', // authority to call up as many as 152,000 Israeli reservists
  'gapfill-04', // up to 10,000 Polish soldiers may take part
  'gapfill-31', // authorised ceiling of 11,826 for the African Union mission in Somalia
  'gapfill-34', // up to 500 Italian troops as a yearly average
  'africa-17',  // mandate ceiling of 50 German soldiers
]);
// Pairs the automatic matching misses: [kept, folded].
const SAME_DEVELOPMENT = [
  ['europe-11', 'outlook-05'],     // Germany's brigade in Lithuania, staffing and 2027 target
  ['europe-06', 'outlook-07'],     // exercise KOALICJA 26.2
  ['outlook-01', 'europe-01'],     // total US troops in Europe, two counts a month apart
  ['outlook-17', 'indopacific-13'], // US troops in South Korea; the kept summary carries both figures
  ['mideast-02', 'outlook-20'],    // Theodore Roosevelt strike group in the Arabian Sea
  ['outlook-22', 'mideast-11'],    // Boxer amphibious group's Thailand port visit
];
// Corrected records whose checker's note is a caveat a reader still needs.
const KEEP_NOTE = new Set(['europe-08']);

// --- read one sweep --------------------------------------------------------------------------------

// collected = confirmed + corrected + rejected + unverified + stale + setAside + unchecked;
// published = confirmed + corrected - unusable - duplicates - postDated - superseded - aged
//             (+ unchecked, when allowed).
const emptyTally = () => ({ collected: 0, confirmed: 0, corrected: 0, rejected: 0, unverified: 0, unchecked: 0, stale: 0, setAside: 0, unusable: 0, duplicates: 0, postDated: 0, superseded: 0, aged: 0 });

function readSweep(batch, order, tally, log, fates, allowUnchecked) {
  const sweepDir = batch.dir + '/sweep', verdictDir = batch.dir + '/verified';
  // A sweep that was planned names its beats, and only those files are read: a backup, or a
  // sync program's conflict copy, left in the folder is not research. The first sweep has no plan.
  const files = (batch.keys ? batch.keys.map(k => k + '.json') : fs.readdirSync(sweepDir).filter(f => f.endsWith('.json'))).sort();
  const read = (file, what) => { const r = readRows(file); if (r.problem) throw new Refusal(`${what} ${file} cannot be used: ${r.problem}.`); return r.rows; };
  const records = [];
  const out = (id, fate, why) => { fates.set(id, { fate, why }); log.push(`${why}: ${id}`); };
  for (const file of files) {
    const rows = read(sweepDir + '/' + file, 'The reports file');
    const verdictPath = verdictDir + '/' + file;
    const verdicts = fs.existsSync(verdictPath) ? new Map(read(verdictPath, 'The verdict file').filter(v => v && typeof v.id === 'string').map(v => [v.id, v])) : null;
    for (const row of rows) {
      tally.collected++;
      if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) { tally.setAside++; log.push(`a row of ${file} is not a record with an id, left out`); continue; }
      const tag = { _batch: batch.name, _order: order, _key: file.replace(/\.json$/, ''), _file: file };
      // The earlier reports this record has news about. A fold can add to the list.
      const updatesOf = r => (typeof r.updates === 'string' && r.updates ? [r.updates] : []);
      const v = verdicts ? verdicts.get(row.id) : null;
      if (!v) {
        tally.unchecked++;
        if (!allowUnchecked) { out(row.id, 'unchecked', 'unchecked, left out'); continue; }
        records.push({ ...row, ...tag, _verdict: 'unchecked', _updates: updatesOf(row) });
        continue;
      }
      if (LEFT_OUT.has(row.id)) { tally.setAside++; out(row.id, 'set aside', `left out (${LEFT_OUT.get(row.id)})`); continue; }
      if (v.verdict === 'rejected' || v.verdict === 'unverified') { tally[v.verdict]++; out(row.id, v.verdict, `${v.verdict} (${v.reason || 'no reason given'})`); continue; }
      // Accurate when published, since reversed or cancelled: showing it would mislead.
      if (v.verdict === 'overtaken') { tally.stale++; out(row.id, 'overtaken', `overtaken by events, left out (${v.reason || 'no reason given'})`); continue; }
      if (v.verdict !== 'confirmed' && v.verdict !== 'corrected') { tally.setAside++; out(row.id, 'set aside', `unknown verdict "${v.verdict}", left out`); continue; }
      const fixed = withFixes(row, v);
      // A checker's correction brings a record up to date. A report flagged as overtaken by events
      // and not corrected is left out when it is listed above (read one by one), and otherwise
      // keeps the checker's note beside it.
      if (v.stale && OVERTAKEN.has(row.id)) { tally.stale++; out(row.id, 'overtaken', `overtaken by events, left out (${v.stale_note || ''})`); continue; }
      if (!fixed.source_date && isDate(v.page_date)) fixed.source_date = v.page_date;
      // An http link is replaced by the https page the checker actually read.
      if (/^http:\/\//.test(fixed.source_url || '') && /^https:\/\//.test(v.checked_url || '') && v.how === 'read') fixed.source_url = v.checked_url;
      tally[v.verdict]++;
      // The checker's note on what has changed since is shown beside the report. In the first
      // sweep a correction was read as having brought the record up to date, so only confirmed
      // records (and the one listed above) kept theirs.
      const keepsNote = v.stale && !hasMarkup(v.stale_note) && (!batch.legacy || v.verdict === 'confirmed' || KEEP_NOTE.has(row.id));
      records.push({ ...fixed, ...tag, _verdict: v.verdict, _dupOf: v.dup_of || null, _check: v, _note: keepsNote ? v.stale_note || null : null, _updates: updatesOf(fixed) });
    }
  }
  return records;
}

// How far the record's coordinates are from the ones the checker worked out alone, when that is
// further than the place's precision allows; otherwise null.
function coordinateGap(r) {
  const c = r._check;
  if (!c || typeof c.own_lat !== 'number' || typeof c.own_lng !== 'number') return null;
  const apart = kmBetween(r.lng, r.lat, c.own_lng, c.own_lat);
  return apart > (LIMIT_KM[r.location_precision] || 400) ? apart : null;
}

// --- fold duplicates -----------------------------------------------------------------------------

const STOP = new Set('a an and are as at by for from in into is its of on or the to with after about over near us u.s. new'.split(' '));
const tokens = s => new Set(s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(w => w.length > 2 && !STOP.has(w)));
const overlap = (a, b) => { let n = 0; for (const w of a) if (b.has(w)) n++; return n / Math.max(1, Math.min(a.size, b.size)); };
// How much two titles say the same thing, from 0 to 1. The checker uses it to hint at repeats.
export const titleOverlap = (a, b) => overlap(tokens(String(a)), tokens(String(b)));
const km = (a, b) => angleBetween(a.lng, a.lat, b.lng, b.lat) * KM;
const daysApart = (a, b) => Math.abs(Date.parse(dayOf(a)) - Date.parse(dayOf(b))) / 86400000;
// Higher is the better record to keep. A beat sweep outranks the worldwide ones on a tie.
const quality = r => (r._verdict === 'confirmed' ? 4 : r._verdict === 'corrected' ? 3 : 0) + (r.source_type === 'official' ? 2 : r.source_type === 'wire' ? 1 : 0) + (r.access === 'read' ? 1 : 0) + (r.troops != null ? 0.5 : 0) + (r._key === 'outlook' || r._key === 'gapfill' ? 0 : 0.25);

// Capitalised words and numbers in a title, minus the ones every military headline shares.
// "George H.W. Bush Carrier Strike Group" and "Theodore Roosevelt Carrier Strike Group" share
// most of their words and none of their names.
const GENERIC = new Set('us usa army navy air force forces marine marines corps national guard nato eu un carrier strike group amphibious ready task command exercise operation base camp sea gulf ocean north south east west new joint'.split(' '));
const names = title => new Set(title.split(/[^A-Za-z0-9.]+/).filter(w => /^[A-Z0-9]/.test(w)).map(w => w.toLowerCase().replace(/\./g, '')).filter(w => w.length > 1 && !GENERIC.has(w)));

function sameDevelopment(a, b) {
  const near = km(a, b);
  const apart = daysApart(a, b);
  const words = overlap(tokens(a.title), tokens(b.title));
  const na = names(a.title), nb = names(b.title);
  // Between sweeps the later record is kept and the earlier one goes, so a wrong match loses a
  // report that is still true. There the names in the two titles must agree as well: the
  // "Abraham Lincoln" strike group arriving is not the "Theodore Roosevelt" one already there.
  const cross = a._order !== b._order;
  const sameNames = !cross || !na.size || !nb.size || overlap(na, nb) >= 0.6;
  if (a.category === b.category && near < 400 && apart <= 10 && words >= 0.75 && sameNames) return true;
  // The same development collected again by a later sweep, a day or two apart: the place and
  // the day already agree, so the titles need to agree less.
  const reach = Math.max(LIMIT_KM[a.location_precision] || 400, LIMIT_KM[b.location_precision] || 400);
  if (cross && a.category === b.category && apart <= 2 && near < reach && words >= 0.6 && sameNames) return true;
  // Same place and days: the names must match closely, more so across categories, where a
  // force level and an exercise at one base are different developments.
  return near < 80 && apart <= 3 && Math.min(na.size, nb.size) >= 2 && overlap(na, nb) >= (a.category === b.category ? 0.6 : 0.8);
}

// --- place and theater ------------------------------------------------------------------------------

const NORTH_AMERICA = new Set(['USA', 'CAN', 'MEX', 'GRL', 'BHS', 'BMU', 'SPM']);
const CENTCOM_EXTRA = new Set(['EGY', 'IRN', 'AFG', 'PAK', 'KAZ', 'KGZ', 'TJK', 'TKM', 'UZB']);
const EUCOM_ASIA = new Set(['TUR', 'CYP', 'CYN', 'GEO', 'ARM', 'AZE']);

// States with territory far from home: a report there belongs to the command that covers the
// place (Hawaii to INDOPACOM, Martinique to SOUTHCOM, Reunion to AFRICOM), so it is read from
// the position, not from the state's own continent.
const FAR_FLUNG = new Set(['USA', 'FRA', 'NLD', 'GBR', 'DNK', 'NOR', 'ESP', 'PRT', 'AUS', 'NZL']);

function theaterOfCountry(code, countries) {
  const c = countries.get(code);
  if (!c || FAR_FLUNG.has(code)) return null;
  if (NORTH_AMERICA.has(code)) return 'americas';
  if (CENTCOM_EXTRA.has(code)) return 'centcom';
  if (EUCOM_ASIA.has(code)) return 'eucom';
  switch (c.continent) {
    case 'North America': case 'South America': return 'americas';
    case 'Europe': return 'eucom';
    case 'Africa': return 'africom';
    case 'Oceania': case 'Antarctica': return 'indopacom';
    case 'Asia': return c.subregion === 'Western Asia' ? 'centcom' : 'indopacom';
    default: return null;
  }
}

// For points at sea: the combatant command whose waters they are in, by broad boxes.
function theaterOfSea(lat, lng) {
  if (lat > 48 && (lng < -125 || lng > 170)) return 'americas';          // Bering Sea, Gulf of Alaska
  if (lng >= 32 && lng <= 68 && lat >= 5 && lat <= 32) return 'centcom';  // Red Sea, Gulf, Arabian Sea
  if (lng >= -30 && lng <= 45 && lat > 30) return 'eucom';                // Mediterranean, Baltic, North Atlantic east
  if (lng >= -30 && lng < 45 && lat <= 30) return 'africom';              // Gulf of Guinea, waters off Africa
  if (lng >= 45 && lng < 68 && lat < 5) return 'africom';                 // western Indian Ocean off East Africa
  if (lng < -30 && lng >= -130) return 'americas';                        // western Atlantic, Caribbean, eastern Pacific
  return 'indopacom';
}

// Shortens long text at a word boundary, with an ellipsis.
function cutAtWord(text, max) {
  if (!text || text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 30)).replace(/[\s,;(]+$/, '') + '\u2026';
}

// --- build ------------------------------------------------------------------------------------------

// batches: [{ name: '2026-12-30', dir, legacy }] oldest first. A legacy sweep predates the
// checker, so two of its rules stay as they were when its records were read by hand.
// Returns { events, meta, log, fates }; fates says what became of every report not shown.
export function buildEvents({ batches, dataDir, asOf, allowUnchecked = false }) {
  if (!batches.length) throw new Error('No sweeps to build from.');
  if (!isDate(asOf)) throw new Error(`asOf must be a day written YYYY-MM-DD, not "${asOf}".`);
  const log = [];
  const fates = new Map();
  const tallies = new Map(batches.map(b => [b.name, emptyTally()]));
  const tallyOf = r => tallies.get(r._batch);
  const seen = new Set();
  const initial = new Map(); // sweep name -> its records that stood when it was built
  let live = []; // reports still standing after the sweeps read so far
  const countryList = readJSON(dataDir + '/countries.json');
  const actorCodes = actorCodesOf(countryList);

  batches.forEach((batch, order) => {
    const tally = tallies.get(batch.name);
    const records = readSweep(batch, order, tally, log, fates, allowUnchecked).filter(r => {
      const problems = validate(r, actorCodes);
      if (seen.has(r.id)) problems.push('an id already used by another report');
      // From the second sweep on, a place the checker could not confirm is not pinned at all.
      const gap = batch.legacy || problems.includes('coordinates') ? null : coordinateGap(r);
      if (gap != null) problems.push(`coordinates ${Math.round(gap)} km from the checker's own`);
      if (problems.length) { tally.unusable++; fates.set(r.id, { fate: 'unusable', why: problems.join(', ') }); log.push(`invalid (${problems.join(', ')}), left out: ${r.id}`); return false; }
      seen.add(r.id);
      return true;
    });

    const pool = [...live, ...records];
    const byId = new Map(pool.map(r => [r.id, r]));
    const dropped = new Set();
    const foldedInto = new Map();
    const fold = (keep, lose, why) => {
      if (dropped.has(lose.id) || keep.id === lose.id) return;
      dropped.add(lose.id);
      foldedInto.set(lose.id, keep.id);
      tallyOf(lose).duplicates++;
      fates.set(lose.id, { fate: 'duplicate', why: `folded into ${keep.id} (${why})`, by: keep.id });
      log.push(`duplicate (${why}): kept ${keep.id}, folded ${lose.id}`);
      const extra = [{ publisher: lose.source_publisher, url: lose.source_url }, ...(lose.more_sources || [])];
      keep.more_sources = [...(keep.more_sources || []), ...extra];
      // The folded record's news about older reports passes to the one that is kept, when both
      // are of this sweep. An older record's targets were settled in its own week.
      if (keep._order === order && lose._order === order) for (const target of lose._updates) if (!keep._updates.includes(target)) keep._updates.push(target);
    };
    // A flag may point at a record that has itself been folded: follow it to the one left standing.
    const survivor = r => {
      while (r && dropped.has(r.id) && foldedInto.has(r.id)) r = byId.get(foldedInto.get(r.id));
      return r && !dropped.has(r.id) ? r : null;
    };
    // Between sweeps the later record is kept, as with "updates": it is the newer account, and
    // an old twin must never swallow this week's news. Inside one sweep the better-sourced wins.
    const better = (a, b) => (a._order !== b._order ? (a._order > b._order ? [a, b] : [b, a]) : quality(a) >= quality(b) ? [a, b] : [b, a]);

    for (const r of records) {
      const other = r._dupOf ? (batch.legacy ? byId.get(r._dupOf) : survivor(byId.get(r._dupOf))) : null;
      if (other && !dropped.has(other.id)) fold(other, r, 'flagged by the checker');
    }
    if (batch.legacy) for (const [keepId, loseId] of SAME_DEVELOPMENT) {
      const keep = byId.get(keepId), lose = byId.get(loseId);
      if (keep && lose) fold(keep, lose, 'read as the same development');
    }
    // Two reports in one sweep with news about the same older report are one development.
    const newsAbout = new Map();
    for (const r of records) {
      for (const target of [...r._updates]) {
        if (dropped.has(r.id)) break; // folded: its targets have passed to the record kept
        const first = newsAbout.get(target);
        if (!first || first === r || dropped.has(first.id)) { newsAbout.set(target, r); continue; }
        const [keep, lose] = better(first, r);
        fold(keep, lose, `both update ${target}`);
        newsAbout.set(target, keep);
      }
    }
    // A newer report replaces the older ones it updates. This runs before the automatic matching,
    // which would otherwise see such a pair as duplicates.
    const said = new Set();
    const once = line => { if (!said.has(line)) { said.add(line); log.push(line); } };
    const replace = () => {
      for (const r of records) {
        if (dropped.has(r.id)) continue;
        for (const target of r._updates) {
          const old = byId.get(target);
          if (!old || old._order >= order) { once(`${r.id} says it updates ${target}, which is not an earlier report still standing: shown as a report of its own`); continue; }
          if (dropped.has(old.id)) continue;
          // News about a report cannot be older than the report. The checker refuses this too,
          // by the same measure: the later of the record's two dates.
          const dated = [r.event_date, r.source_date].filter(isDate).sort().pop() || dayOf(r);
          if (dated < addDays(dayOf(old), -UPDATE_SLACK_DAYS)) { once(`${r.id} is dated ${dated}, before ${target} (${dayOf(old)}), which it says it updates: both are shown`); continue; }
          dropped.add(old.id);
          tallyOf(old).superseded++;
          fates.set(old.id, { fate: 'replaced', why: `replaced by the newer report ${r.id}`, by: r.id });
          log.push(`replaced by a newer report: ${old.id}, by ${r.id}`);
        }
      }
    };
    replace();
    const standing = () => pool.filter(r => !dropped.has(r.id));
    for (const a of standing()) for (const b of standing()) {
      if (a.id >= b.id || dropped.has(a.id) || dropped.has(b.id)) continue;
      if (a._order !== order && b._order !== order) continue; // both from earlier sweeps: settled then
      if (!sameDevelopment(a, b)) continue;
      const [keep, lose] = better(a, b);
      fold(keep, lose, 'same development');
    }
    replace(); // for news handed on by a fold
    live = standing();
    // What this sweep put on the globe, fixed from here on: later sweeps can only take a report
    // of it off again. This is what the sweep's own data file holds.
    initial.set(batch.name, live.filter(r => r._order === order));
  });

  const locator = makeLocator(dataDir + '/world.json');
  const regions = readJSON(dataDir + '/regions.json');
  try { locator.mustMatch(regions, 'regions.json'); } catch (e) { throw new Refusal(e.message); }
  const countries = new Map(countryList.map(c => [c.code, c]));
  // An ISO code as the research files write it -> the map's own country code.
  const codeOfIso = new Map();
  for (const c of countryList) if (c.iso3 && (!codeOfIso.has(c.iso3) || c.status === 'state')) codeOfIso.set(c.iso3, c.code);
  if (countries.has('KOS')) codeOfIso.set('XKX', 'KOS');

  // The country a report is filed under.
  const countryAt = r => {
    // From the second weekly sweep on the agents state it, which a simplified border or an
    // island the map does not draw cannot get wrong.
    if (typeof r.country === 'string' && codeOfIso.has(r.country)) return codeOfIso.get(r.country);
    const sea = r.location_precision === 'sea';
    const index = locator.regionNear(r.lng, r.lat, sea ? [] : [0.08, 0.16, 0.3]);
    if (index >= 0 || sea) return index >= 0 ? regions[index].country : null;
    // A land site with no shape near it is on an island too small for the map. It is filed
    // under a country of the reported forces when that country lies within about 170 km.
    const home = new Set((r.actors || []).map(a => codeOfIso.get(a)).filter(Boolean));
    const own = home.size ? locator.regionNearWhere(r.lng, r.lat, i => home.has(regions[i].country), [0.5, 0.75, 1, 1.25, 1.5]) : -1;
    return own >= 0 ? regions[own].country : null;
  };

  const toEvent = r => {
    const country = countryAt(r);
    const more = [];
    for (const m of r.more_sources || []) {
      if (m && isHttps(m.url) && clean(m.publisher, 80) && m.url !== r.source_url && !more.some(x => x.url === m.url)) more.push({ publisher: clean(m.publisher, 80), url: m.url });
    }
    const hasOrigin = typeof r.origin_lat === 'number' && typeof r.origin_lng === 'number' && Math.abs(r.origin_lat) <= 90 && Math.abs(r.origin_lng) <= 180;
    return {
      id: r.id,
      category: r.category,
      activity: r.activity,
      status: r.status,
      date: dayOf(r),
      title: clean(r.title, 110),
      summary: clean(r.summary, 340),
      actors: [...new Set(r.actors)],
      framework: clean(r.framework, 20),
      place: cutAtWord(clean(r.location_name, 400), 120) || 'Unspecified',
      lat: +r.lat.toFixed(3),
      lng: +r.lng.toFixed(3),
      precision: clean(r.location_precision, 12) || 'region',
      country,
      theater: (country && theaterOfCountry(country, countries)) || theaterOfSea(r.lat, r.lng),
      originName: hasOrigin ? clean(r.origin_name, 80) : null,
      originLat: hasOrigin ? +r.origin_lat.toFixed(3) : null,
      originLng: hasOrigin ? +r.origin_lng.toFixed(3) : null,
      troops: Number.isInteger(r.troops) && r.troops > 0 && !NOT_A_HEADCOUNT.has(r.id) ? r.troops : null,
      troopsText: clean(r.troops_text, 70),
      units: clean(r.units, 160),
      windowStart: isLooseDate(r.window_start) ? r.window_start : null,
      windowEnd: isLooseDate(r.window_end) ? r.window_end : null,
      source: { title: clean(r.source_title, 200), publisher: clean(r.source_publisher, 80), type: ['official', 'wire', 'press'].includes(r.source_type) ? r.source_type : 'press', url: r.source_url, date: isDate(r.source_date) ? r.source_date : null },
      more: more.slice(0, 3),
      confidence: ['high', 'medium', 'low'].includes(r.confidence) ? r.confidence : 'medium',
      checked: r._verdict,
      note: clean(r._note, 200),
    };
  };

  const shown = [];
  for (const r of live) {
    const e = toEvent(r);
    // One day ahead is a source across the date line, and is shown; more than that is a mistake.
    if (e.date > addDays(asOf, DAYS_AHEAD)) {
      tallyOf(r).postDated++;
      fates.set(e.id, { fate: 'dated ahead', why: `dated ${e.date}, more than a day after ${asOf}` });
      log.push(`dated more than a day after ${asOf}, left out: ${e.id} ${e.date}`);
      continue;
    }
    const last = expiryOf(e);
    if (asOf > last) {
      tallyOf(r).aged++;
      fates.set(e.id, { fate: 'aged out', why: `no longer news: its last day on the globe was ${last}` });
      log.push(`no longer shown, its last day was ${last}: ${e.id}`);
      continue;
    }
    shown.push({ r, e });
  }
  shown.sort((a, b) => (a.e.date < b.e.date ? 1 : a.e.date > b.e.date ? -1 : a.e.id.localeCompare(b.e.id)));
  const out = shown.map(s => s.e);

  // Geocoding cross-check for the first sweep, whose disagreements were read by hand: the checker
  // worked out coordinates independently, and a wide gap is worth a second look.
  for (const { r } of shown) {
    if (!batches[r._order].legacy) continue;
    const gap = coordinateGap(r);
    if (gap != null) log.push(`COORDINATES DISAGREE by ${gap.toFixed(0)} km: ${r.id} "${r.location_name}" record ${r.lat},${r.lng} vs checker ${r._check.own_lat},${r._check.own_lng}`);
  }

  // Every report must be accounted for, sweep by sweep, or the numbers on the page are wrong.
  const shownIn = name => shown.filter(s => s.r._batch === name).length;
  for (const [name, t] of tallies) {
    const judged = t.confirmed + t.corrected + t.rejected + t.unverified + t.stale + t.setAside + t.unchecked;
    const expected = t.confirmed + t.corrected + (allowUnchecked ? t.unchecked : 0) - t.unusable - t.duplicates - t.postDated - t.superseded - t.aged;
    if (judged !== t.collected || expected !== shownIn(name)) throw new Error(`The tally for sweep ${name} does not add up: ${JSON.stringify(t)}, shown ${shownIn(name)}.`);
  }

  // The page's tally covers the sweeps that still have a report on the globe. A sweep whose
  // reports have all aged out or been replaced can never show one again, so it leaves the count.
  const open = batches.filter(b => shownIn(b.name) > 0);

  // The page reads one file per sweep and leaves out the reports listed as hidden. A sweep's
  // file never changes after its week, so a weekly update is one new file and the short list.
  const byDate = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id.localeCompare(b.id));
  const eventOf = new Map(shown.map(s => [s.r.id, s.e]));
  const files = open.map(b => ({ sweep: b.name, events: initial.get(b.name).map(r => eventOf.get(r.id) || toEvent(r)).sort(byDate) }));
  const hidden = files.flatMap(f => f.events.filter(e => !eventOf.has(e.id)).map(e => e.id)).sort();
  const listed = files.flatMap(f => f.events.map(e => e.id)).filter(id => !hidden.includes(id)).sort();
  if (JSON.stringify(listed) !== JSON.stringify(out.map(e => e.id).sort())) throw new Error('The sweep files and the list of hidden reports do not add up to the reports shown.');
  const tally = emptyTally();
  for (const b of open) for (const key of Object.keys(tally)) tally[key] += tallies.get(b.name)[key];
  const newest = batches[batches.length - 1];
  const count = key => out.reduce((m, e) => ((m[e[key]] = (m[e[key]] || 0) + 1), m), {});
  // Written by build-stability.mjs, next to this script whatever the working directory is.
  const stabilityPath = new URL('./out/stability.meta.json', import.meta.url);
  if (!fs.existsSync(stabilityPath)) throw new Refusal('pipeline/out/stability.meta.json is missing. It is written by "npm run data:stability"; was the project copied in full?');
  const meta = {
    asOf,
    reports: {
      published: out.length,
      ...tally,
      checked: !allowUnchecked || tally.unchecked === 0,
      since: out.length ? out[out.length - 1].date : null,
      // sweeps: those that still have a report shown, from firstSweep to lastSweep.
      // sweepsRun: every sweep built, the ones with nothing left on the globe included.
      sweeps: open.length,
      sweepsRun: batches.length,
      firstSweep: open.length ? dateOfBatch(open[0].name) : null,
      lastSweep: open.length ? dateOfBatch(open[open.length - 1].name) : null,
      latest: { sweep: newest.name, date: dateOfBatch(newest.name), collected: tallies.get(newest.name).collected, shown: shownIn(newest.name) },
      // Where the reports are: one file per sweep, minus the ids under "hidden" (replaced, folded
      // or aged out since their week).
      files: files.map(f => ({ sweep: f.sweep, file: `data/sweeps/${f.sweep}.json`, reports: f.events.length })),
      hidden,
      life: { reportDays: LIFE.reportDays, forceLevelDays: LIFE.forceLevelDays, graceDays: LIFE.graceDays, maxDays: LIFE.maxDays },
      byCategory: count('category'),
      byTheater: count('theater'),
    },
    stability: readJSON(stabilityPath),
  };
  return { events: out, meta, log, fates, tallies, files };
}

// One report per line, so a week's change reads as a short diff.
export const eventsText = events => '[\n' + events.map(e => JSON.stringify(e)).join(',\n') + '\n]\n';
export const metaText = meta => JSON.stringify(meta, null, 2) + '\n';
