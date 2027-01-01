// What a collected report and a fact-check verdict must look like, and how long a report stays
// on the globe. One set of rules, used twice: by the checker that research agents run on their
// own files (refresh.mjs check) and by the build (build-events.mjs). A rule that lived in only
// one of the two would let a file pass the check and then be dropped, or cut, by the build.

import fs from 'node:fs';
import { angleBetween } from '../../src/geo/math.js';

// An expected "no": the page is left as it was and the reason is printed for whoever runs this.
export class Refusal extends Error {}

// One research file, read the same way by the checker and by the build: a byte-order mark is
// tolerated (Windows PowerShell writes one), and the file must hold one JSON array.
// Returns { rows } or { problem }.
export function readRows(file) {
  if (!fs.existsSync(file)) return { problem: 'the file does not exist' };
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { return { problem: `the file is not valid JSON: ${e.message}` }; }
  if (!Array.isArray(value)) return { problem: 'the file must hold one JSON array' };
  return { rows: value };
}

export const CATEGORY = new Set(['concentration', 'movement', 'planned']);
export const ACTIVITY = new Set(['deployment', 'rotation', 'exercise', 'naval', 'air', 'withdrawal', 'basing', 'operation', 'posture']);
export const STATUS = new Set(['ongoing', 'completed', 'announced']);
export const PRECISION = new Set(['site', 'city', 'region', 'country', 'sea']);
export const SOURCE_TYPE = new Set(['official', 'wire', 'press']);
export const ACCESS = new Set(['read', 'excerpt']);
export const CONFIDENCE = new Set(['high', 'medium', 'low']);
export const VERDICT = new Set(['confirmed', 'corrected', 'rejected', 'unverified', 'overtaken']);
// Frameworks whose own assets (NATO's AWACS, an EU mission) may be reported with no country.
export const ALLIANCES = new Set(['NATO', 'EU', 'UN']);
// Kosovo has no ISO code of its own; XKX is the one in common use.
export const actorCodesOf = countries => new Set([...countries.map(c => c.iso3).filter(Boolean), 'XKX']);
export const HOW = new Set(['read', 'excerpt', 'other-source', 'none']);
// Fields a fact-checker may correct.
export const FIXABLE = new Set(['category', 'activity', 'status', 'title', 'summary', 'actors', 'framework', 'location_name', 'country', 'lat', 'lng', 'location_precision', 'origin_name', 'origin_lat', 'origin_lng', 'troops', 'troops_text', 'units', 'event_date', 'window_start', 'window_end', 'source_title', 'source_publisher', 'source_type', 'source_url', 'source_date', 'access', 'more_sources', 'confidence', 'updates']);

// The longest text the build keeps. The checker refuses anything longer, so nothing is cut.
export const LIMITS = { title: 110, summary: 340, place: 120, troopsText: 70, units: 160, sourceTitle: 200, publisher: 80, framework: 20, originName: 80, reason: 400, note: 200 };

// A source on the far side of the date line can carry tomorrow's date: Tokyo is a day ahead of
// Arizona from the morning on. A record may be dated one day after the sweep's day, no more.
export const DAYS_AHEAD = 1;
// A record may replace a report dated up to this many days after it (two accounts of one
// development, a day or two apart), but not one that is plainly newer than itself.
export const UPDATE_SLACK_DAYS = 2;

// How far a record's coordinates may sit from the fact-checker's own, by how precise the place is.
export const LIMIT_KM = { site: 80, city: 80, region: 400, country: 900, sea: 900 };
const EARTH_KM = 6371;
export const kmBetween = (lngA, latA, lngB, latB) => angleBetween(lngA, latA, lngB, latB) * EARTH_KM;

// --- dates ------------------------------------------------------------------------------------------

// A real calendar day, not just the right shape: 2026-02-30 and 2026-13-01 are refused.
export function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}
// A day or a month: '2027-03-11' or '2027-03'. Shape only; the build has always accepted this.
export const isLooseDate = s => typeof s === 'string' && /^\d{4}-\d{2}(-\d{2})?$/.test(s);
const monthOf = s => { const m = /^(\d{4})-(\d{2})$/.exec(typeof s === 'string' ? s : ''); return m && +m[2] >= 1 && +m[2] <= 12 ? [+m[1], +m[2]] : null; };
// First and last day a loose date can mean, or null when it is not a real date.
export function firstDayOf(loose) {
  if (isDate(loose)) return loose;
  const m = monthOf(loose);
  return m ? `${String(m[0]).padStart(4, '0')}-${String(m[1]).padStart(2, '0')}-01` : null;
}
export function lastDayOf(loose) {
  if (isDate(loose)) return loose;
  const m = monthOf(loose);
  return m ? new Date(Date.UTC(m[0], m[1], 0)).toISOString().slice(0, 10) : null; // day 0 of the next month
}
export const addDays = (iso, days) => new Date(Date.parse(iso + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);

export const isHttps = s => typeof s === 'string' && /^https:\/\/[^\s<>"']+$/.test(s);
// Text that is shown on the page is plain words: no markup and no web address. The page never
// treats it as markup, but a link or a tag in a title is a sign that something other than a
// report got into the file, and it is cheaper to refuse it here than to read every report again.
export const hasMarkup = s => typeof s === 'string' && /[<>]|https?:|www\./i.test(s);
const SHOWN_TEXT = ['title', 'summary', 'location_name', 'units', 'troops_text', 'origin_name'];
export const clean = (s, max) => (typeof s === 'string' && s.trim() ? s.trim().replace(/\s+/g, ' ').slice(0, max) : null);

// --- how long a report is shown -------------------------------------------------------------------

// A report is news, and news goes stale. A movement or an announcement is shown for 90 days after
// its date and a force level for 180. One that states an end date still ahead (a rotation "until
// July", an exercise "in March") stays until two weeks after that date, for a year at most.
// A newer report about the same force or plan replaces the older one sooner (see "updates").
export const LIFE = { reportDays: 90, forceLevelDays: 180, graceDays: 14, maxDays: 365, refreshAfterDays: 120 };

// The last day a report is shown. e: { category, status, date, windowStart, windowEnd }.
export function expiryOf(e) {
  const base = addDays(e.date, e.category === 'concentration' ? LIFE.forceLevelDays : LIFE.reportDays);
  if (e.status === 'completed') return base;
  // A start date counts only when it lay ahead of the report: "extended for a third time" on a
  // deployment that began in March says nothing about when it ends.
  const start = firstDayOf(e.windowStart);
  const end = lastDayOf(e.windowEnd) || (start && start > e.date ? lastDayOf(e.windowStart) : null);
  if (!end) return base;
  const until = addDays(end, LIFE.graceDays);
  const cap = addDays(e.date, LIFE.maxDays);
  const later = until > base ? until : base;
  return later < cap ? later : cap;
}

// The day a record is filed under: when it happened or was announced, else when it was published.
export const dayOf = r => (isDate(r.event_date) ? r.event_date : r.source_date);
// The fields expiryOf needs, read from a record as the research agents write it.
export const lifeFields = r => ({ category: r.category, status: r.status, date: dayOf(r), windowStart: isLooseDate(r.window_start) ? r.window_start : null, windowEnd: isLooseDate(r.window_end) ? r.window_end : null });

// --- the least a record needs to be published ---------------------------------------------------------

// actorCodes: the country codes the map knows (a Set), when the caller has them.
export function validate(r, actorCodes = null) {
  const problems = [];
  if (!CATEGORY.has(r.category)) problems.push('category');
  if (!ACTIVITY.has(r.activity)) problems.push('activity');
  if (!STATUS.has(r.status)) problems.push('status');
  if (!clean(r.title, 200) || !clean(r.summary, 600)) problems.push('text');
  if (!(typeof r.lat === 'number' && typeof r.lng === 'number' && Math.abs(r.lat) <= 90 && Math.abs(r.lng) <= 180)) problems.push('coordinates');
  if (!isHttps(r.source_url)) problems.push('source_url');
  if (!clean(r.source_publisher, 120)) problems.push('publisher');
  if (!isDate(r.event_date) && !isDate(r.source_date)) problems.push('date');
  if (SHOWN_TEXT.some(k => hasMarkup(r[k]))) problems.push('text holds markup or a web address');
  if (!Array.isArray(r.actors) || r.actors.some(a => !/^[A-Z]{3}$/.test(a))) problems.push('actors');
  else if (actorCodes) {
    // A code that is no country ("UAS" for "USA") would be drawn as a nameless ally, and a
    // report with no country at all is right only for a force an alliance owns.
    if (r.actors.some(a => !actorCodes.has(a))) problems.push('actors: unknown country code');
    else if (!r.actors.length && !ALLIANCES.has(r.framework)) problems.push('actors: none named');
  }
  return problems;
}

// A verdict's corrections laid over the record. Unknown fields are ignored.
export function withFixes(record, verdict) {
  const fixed = { ...record };
  if (verdict && verdict.verdict === 'corrected' && verdict.fixes && typeof verdict.fixes === 'object' && !Array.isArray(verdict.fixes)) {
    for (const [k, val] of Object.entries(verdict.fixes)) if (FIXABLE.has(k)) fixed[k] = val;
  }
  return fixed;
}

// --- the full check, for records written from the second sweep on -------------------------------------

export const RECORD_KEYS = ['id', 'category', 'activity', 'status', 'title', 'summary', 'actors', 'framework', 'location_name', 'country', 'lat', 'lng', 'location_precision', 'origin_name', 'origin_lat', 'origin_lng', 'troops', 'troops_text', 'units', 'event_date', 'window_start', 'window_end', 'source_title', 'source_publisher', 'source_type', 'source_url', 'source_date', 'access', 'more_sources', 'confidence', 'updates'];
export const VERDICT_KEYS = ['id', 'verdict', 'reason', 'fixes', 'checked_url', 'page_date', 'how', 'own_lat', 'own_lng', 'stale', 'stale_note', 'dup_of'];

const isObject = v => v != null && typeof v === 'object' && !Array.isArray(v);
const oneOf = set => [...set].join(' | ');
const isLat = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 90;
const isLng = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 180;

// Every problem with one record, in words the agent that wrote it can act on.
// ctx: { idPattern: RegExp, idExample: string, asOf: 'YYYY-MM-DD',
//        known: Map of the ids on the globe now -> each report's date (a Set of ids also works),
//        actorCodes: Set of country codes the map knows (optional) }
export function problemsOfRecord(r, ctx) {
  if (!isObject(r)) return ['is not an object'];
  const p = [];
  const need = (value, max, name) => {
    if (typeof value !== 'string' || !value.trim()) p.push(`${name} is empty`);
    else if (value.trim().length > max) p.push(`${name} is ${value.trim().length} characters; the limit is ${max}`);
  };
  const may = (value, max, name) => {
    if (value == null) return;
    if (typeof value !== 'string' || !value.trim()) p.push(`${name} must be text or null`);
    else if (value.trim().length > max) p.push(`${name} is ${value.trim().length} characters; the limit is ${max}`);
  };
  for (const k of RECORD_KEYS) if (!(k in r)) p.push(`"${k}" is missing (write null where unknown)`);
  if (typeof r.id !== 'string' || !ctx.idPattern.test(r.id)) p.push(`id must look like ${ctx.idExample}`);
  if (!CATEGORY.has(r.category)) p.push(`category must be ${oneOf(CATEGORY)}`);
  if (!ACTIVITY.has(r.activity)) p.push(`activity must be ${oneOf(ACTIVITY)}`);
  if (!STATUS.has(r.status)) p.push(`status must be ${oneOf(STATUS)}`);
  need(r.title, LIMITS.title, 'title');
  need(r.summary, LIMITS.summary, 'summary');
  if (!Array.isArray(r.actors) || r.actors.some(a => typeof a !== 'string' || !/^[A-Z]{3}$/.test(a))) p.push('actors must be an array of three-letter country codes in capitals');
  else if (!r.actors.length && !ALLIANCES.has(r.framework)) p.push('actors is empty; that is allowed only for a NATO, EU or UN force that belongs to no one country');
  else if (ctx.actorCodes) for (const a of r.actors) if (!ctx.actorCodes.has(a)) p.push(`actors has "${a}", which is not a country code the map knows (ISO 3166-1 alpha-3, or XKX for Kosovo)`);
  may(r.framework, LIMITS.framework, 'framework');
  need(r.location_name, LIMITS.place, 'location_name');
  for (const k of SHOWN_TEXT) if (hasMarkup(r[k])) p.push(`${k} holds markup or a web address; it is shown on the page as plain words, so write it without "<", ">", "http" or "www."`);
  // The country the place lies in. The map's own lookup is wrong at a simplified border and has
  // nothing for a small island, so the agents say it; null is right for a place at sea.
  if (r.country != null && (typeof r.country !== 'string' || !/^[A-Z]{3}$/.test(r.country) || (ctx.actorCodes && !ctx.actorCodes.has(r.country)))) p.push(`country must be the three-letter code of the country the place lies in (ISO 3166-1 alpha-3, or XKX for Kosovo), or null for a place at sea; "${r.country}" is not one the map knows`);
  if (!isLat(r.lat) || !isLng(r.lng)) p.push('lat and lng must be numbers, with lat between -90 and 90 and lng between -180 and 180');
  if (!PRECISION.has(r.location_precision)) p.push(`location_precision must be ${oneOf(PRECISION)}`);
  const origin = [r.origin_name, r.origin_lat, r.origin_lng];
  if (origin.some(v => v != null)) {
    if (!isLat(r.origin_lat) || !isLng(r.origin_lng)) p.push('origin_lat and origin_lng must both be numbers in range when an origin is given; otherwise all three origin fields are null');
    need(r.origin_name, LIMITS.originName, 'origin_name');
  }
  if (r.troops != null && !(Number.isInteger(r.troops) && r.troops > 0)) p.push('troops must be a whole number above zero, or null');
  may(r.troops_text, LIMITS.troopsText, 'troops_text');
  may(r.units, LIMITS.units, 'units');
  const latest = addDays(ctx.asOf, DAYS_AHEAD);
  if (!isDate(r.event_date)) p.push('event_date must be a real day written YYYY-MM-DD');
  else if (r.event_date > latest) p.push(`event_date ${r.event_date} is more than a day after today (${ctx.asOf}); it is the day the activity happened or was announced`);
  for (const k of ['window_start', 'window_end']) if (r[k] != null && !firstDayOf(r[k])) p.push(`${k} must be a real date written YYYY-MM-DD or YYYY-MM, or null`);
  if (firstDayOf(r.window_start) && lastDayOf(r.window_end) && firstDayOf(r.window_start) > lastDayOf(r.window_end)) p.push('window_start is after window_end');
  need(r.source_title, LIMITS.sourceTitle, 'source_title');
  need(r.source_publisher, LIMITS.publisher, 'source_publisher');
  if (!SOURCE_TYPE.has(r.source_type)) p.push(`source_type must be ${oneOf(SOURCE_TYPE)}`);
  if (!isHttps(r.source_url)) p.push('source_url must be an https:// address with no spaces or quotes');
  if (!isDate(r.source_date)) p.push('source_date must be a real day written YYYY-MM-DD');
  else if (r.source_date > latest) p.push(`source_date ${r.source_date} is more than a day after today (${ctx.asOf})`);
  if (!ACCESS.has(r.access)) p.push(`access must be ${oneOf(ACCESS)}`);
  if (!Array.isArray(r.more_sources)) p.push('more_sources must be an array (empty when there are none)');
  else {
    if (r.more_sources.length > 3) p.push('more_sources holds at most three entries');
    r.more_sources.forEach((m, i) => { if (!isObject(m) || typeof m.publisher !== 'string' || !m.publisher.trim() || !isHttps(m.url)) p.push(`more_sources[${i}] must be {"publisher": "...", "url": "https://..."}`); });
  }
  if (!CONFIDENCE.has(r.confidence)) p.push(`confidence must be ${oneOf(CONFIDENCE)}`);
  else {
    if (r.confidence === 'low' && r.category !== 'planned') p.push('confidence "low" is allowed only for a planned action');
    if (r.confidence === 'high' && r.access === 'excerpt') p.push('a record read only from a search excerpt cannot have confidence "high"');
  }
  if (r.updates != null) {
    if (typeof r.updates !== 'string' || !ctx.known.has(r.updates)) p.push(`updates names "${r.updates}", which is not a report on the map now; use an id from your list, or null`);
    else if (r.updates === r.id) p.push('updates cannot name the record itself');
    else {
      // News about a report cannot be older than the report.
      const theirs = typeof ctx.known.get === 'function' ? ctx.known.get(r.updates) : null;
      const mine = [r.event_date, r.source_date].filter(isDate).sort().pop();
      if (isDate(theirs) && mine && mine < addDays(theirs, -UPDATE_SLACK_DAYS)) p.push(`updates names "${r.updates}", dated ${theirs}, but this record is dated ${mine}: a record cannot replace a report newer than itself. Set updates to null, or leave the record out if that report already covers it`);
    }
  }
  if (!p.length) {
    const last = expiryOf(lifeFields(r));
    if (ctx.asOf > last) p.push(`is too old to be shown: by the map's rules its last day was ${last}. Leave it out`);
  }
  return p;
}

// Every problem with one verdict. record is the report it judges; ctx adds batchIds, the ids of
// every report collected in this sweep.
export function problemsOfVerdict(v, record, ctx) {
  if (!isObject(v)) return ['is not an object'];
  const p = [];
  for (const k of VERDICT_KEYS) if (!(k in v)) p.push(`"${k}" is missing (write null where it does not apply)`);
  if (!VERDICT.has(v.verdict)) { p.push(`verdict must be ${oneOf(VERDICT)}`); return p; }
  if (typeof v.reason !== 'string' || !v.reason.trim()) p.push('reason is empty');
  else if (v.reason.length > LIMITS.reason) p.push(`reason is ${v.reason.length} characters; the limit is ${LIMITS.reason}`);
  if (!HOW.has(v.how)) p.push(`how must be ${oneOf(HOW)}`);
  if (v.page_date != null && !isDate(v.page_date)) p.push('page_date must be a real day written YYYY-MM-DD, or null');
  if (typeof v.stale !== 'boolean') p.push('stale must be true or false');
  else if (v.stale && (typeof v.stale_note !== 'string' || !v.stale_note.trim())) p.push('stale is true, so stale_note must say what changed');
  else if (v.stale && v.stale_note.trim().length > LIMITS.note) p.push(`stale_note is ${v.stale_note.trim().length} characters; the limit is ${LIMITS.note}, because it is shown beside the report`);
  else if (v.stale && hasMarkup(v.stale_note)) p.push('stale_note holds markup or a web address; it is shown on the page as plain words');
  if (v.dup_of != null && (typeof v.dup_of !== 'string' || v.dup_of === v.id || !ctx.batchIds.has(v.dup_of))) p.push(`dup_of names "${v.dup_of}", which is not another record in your own files or in the finished files your assignment lists; use such an id, or null`);
  if (v.fixes != null && !isObject(v.fixes)) p.push('fixes must be an object of corrected fields, or null');
  const standing = v.verdict === 'confirmed' || v.verdict === 'corrected';
  if (standing || v.verdict === 'overtaken') {
    if (v.how === 'none') p.push(`a "${v.verdict}" verdict needs a page you read: how cannot be "none"`);
    if (!isHttps(v.checked_url)) p.push('checked_url must be the https:// address of the page you relied on');
  } else if (v.checked_url != null && !isHttps(v.checked_url)) p.push('checked_url must be an https:// address, or null');
  const fixKeys = isObject(v.fixes) ? Object.keys(v.fixes) : [];
  if (v.verdict === 'corrected') {
    if (!fixKeys.length) p.push('a "corrected" verdict must list the corrected fields in fixes');
    for (const k of fixKeys) if (!FIXABLE.has(k)) p.push(`fixes cannot change "${k}"`);
  } else if (fixKeys.length) {
    // Fixes are applied for a corrected verdict only; anywhere else they would be ignored in silence.
    p.push(`fixes are applied only when the verdict is "corrected": change the verdict to "corrected", or set fixes to null`);
  }
  if (standing) {
    const fixed = withFixes(record, v);
    for (const q of problemsOfRecord(fixed, ctx)) p.push(`the record as it would be published has a problem: ${q}. Correct it in fixes, or reject the record`);
    if (!isLat(v.own_lat) || !isLng(v.own_lng)) p.push('own_lat and own_lng must be your own coordinates for the place, as numbers');
    else if (isLat(fixed.lat) && isLng(fixed.lng)) {
      const apart = kmBetween(fixed.lng, fixed.lat, v.own_lng, v.own_lat);
      const limit = LIMIT_KM[fixed.location_precision] || 400;
      if (apart > limit) p.push(`your own coordinates (${v.own_lat}, ${v.own_lng}) are ${Math.round(apart)} km from the record's (${fixed.lat}, ${fixed.lng}); more than ${limit} km apart is not allowed for a "${fixed.location_precision}" place. Work out which is right, then correct lat and lng in fixes or correct your own`);
    }
  }
  return p;
}

// --- planning a sweep ---------------------------------------------------------------------------------

export const BATCH_NAME = /^\d{4}-\d{2}-\d{2}[a-z]?$/;
// '2027-01-04' -> '270104'; a second sweep on one day, '2027-01-04b' -> '270104b'.
export const prefixOf = batchName => batchName.slice(2, 4) + batchName.slice(5, 7) + batchName.slice(8);
export const dateOfBatch = batchName => batchName.slice(0, 10);

// The day a sweep starts looking from: two days before the last sweep, so nothing published in
// between slips through, and never more than five weeks back however long the schedule slept.
export function sweepSince(lastSweepDate, asOf) {
  const overlap = addDays(lastSweepDate, -2);
  const floor = addDays(asOf, -35);
  return overlap > floor ? overlap : floor;
}
