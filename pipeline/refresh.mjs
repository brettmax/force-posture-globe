#!/usr/bin/env node
// The scheduled refresh of the reports layer, in three steps that a scheduled run follows in order.
//
//   node pipeline/refresh.mjs plan
//       Starts a sweep: makes research/<today>/ and writes one assignment file per research
//       agent. Prints one line of JSON, which is the input of pipeline/refresh-workflow.js.
//   (the agents then do the research; each runs "check" on the file it wrote)
//   node pipeline/refresh.mjs build
//       Checks every file again, rebuilds data/events.json and data/meta.json from all sweeps,
//       runs the tests, and only then seals the sweep and replaces the data.
//
// Also:
//   node pipeline/refresh.mjs check <sweep> [sweep|verdicts <beat>]   what the agents run
//   node pipeline/refresh.mjs show <id> ...                           a report now on the globe
//   node pipeline/refresh.mjs build --sealed-only                     rebuild without new research
//   node pipeline/refresh.mjs manifest                                size and fingerprint of every
//                                                                     file the page is made of
//   node pipeline/refresh.mjs upload <artifact version>               which files a scheduled run sends,
//                                                                     after checking nothing else changed
//   node pipeline/refresh.mjs published <artifact version>            records what the page now holds
//   node pipeline/refresh.mjs share --list                            the changed data files, to be read
//   node pipeline/refresh.mjs share [--no-push]                       commits the report data and the
//                                                                     sealed research to git and pushes
//   node pipeline/refresh.mjs hold <reason>                           stops all sending until the user
//                                                                     deletes research/HOLD.txt
//
// The page is published as an artifact. This project keeps a note of what the artifact holds
// (research/published.json): its version, and the fingerprint of every page file at that
// version. Whoever updates the artifact from this folder runs "published" afterwards. "upload"
// refuses when the artifact's version is not the one noted, or when a page file other than
// the new data changed here since: either way the page and the project are out of step,
// and sending only the new data would put new data under a page that does not fit it.
//   flags: --as-of=YYYY-MM-DD, --again (a second sweep on one day), --restart (plan over a
//          sweep that is still marked as running), --dry-run, --no-tests
//
// Only "share" reaches the network, through git push. The research agents do the rest; this script decides what
// they are asked, and whether what they wrote is fit to publish.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { buildEvents, eventsText, metaText, titleOverlap } from './build-events.mjs';
import { makeLocator } from './lib/locate.mjs';
import { BATCH_NAME, prefixOf, dateOfBatch, sweepSince, addDays, isDate, isHttps, hasMarkup, readRows, kmBetween, Refusal, LIFE, LIMITS, LIMIT_KM, DAYS_AHEAD, CATEGORY, STATUS, problemsOfRecord, problemsOfVerdict, actorCodesOf } from './lib/reports.mjs';

export { Refusal };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
const PROMPTS = path.join(HERE, 'prompts');
const THEATERS = new Set(['eucom', 'centcom', 'indopacom', 'americas', 'africom']);

const readJSON = p => JSON.parse(fs.readFileSync(p, 'utf8'));
// Paths are printed with forward slashes: they then read the same in Bash and PowerShell.
const slash = p => p.split(path.sep).join('/');
const pad = n => String(n).padStart(2, '0');
export function localToday(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// Moves a finished file into place. A folder that a sync program watches (OneDrive, Dropbox) can
// hold a file for some seconds, so a refused move is tried again for a while before giving up.
function moveIntoPlace(from, to, patience = 12000) {
  const started = Date.now();
  for (;;) {
    try { fs.renameSync(from, to); return; }
    catch (e) {
      if (Date.now() - started > patience || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }
}

// --- sweeps on disk ---------------------------------------------------------------------------------

export function listSweeps(root = ROOT) {
  const research = path.join(root, 'research');
  if (!fs.existsSync(research)) return [];
  return fs.readdirSync(research).filter(n => BATCH_NAME.test(n) && fs.statSync(path.join(research, n)).isDirectory()).sort().map(name => {
    const dir = path.join(research, name);
    const sealPath = path.join(dir, 'batch.json'), planPath = path.join(dir, 'plan.json');
    // A file cut short by a crash is named, not left to surface as a bare syntax error.
    const read = file => { try { return readJSON(file); } catch (e) { throw new Refusal(`${slash(path.relative(root, file))} cannot be read (${e.message}). It has to be mended or removed by hand.`); } };
    const seal = fs.existsSync(sealPath) ? read(sealPath) : null;
    return { name, dir, seal, sealed: !!(seal && seal.sealed), legacy: !!(seal && seal.legacy), plan: fs.existsSync(planPath) ? read(planPath) : null };
  });
}
// What the build needs to know of a sweep. A planned sweep names the files that are its research.
const forBuild = b => ({ name: b.name, dir: slash(b.dir), legacy: b.legacy, keys: b.plan ? b.plan.keys : null });

// --- plan -------------------------------------------------------------------------------------------

function fill(template, values) {
  const text = template.replace(/\{\{([A-Z_]+)\}\}/g, (whole, name) => {
    if (!(name in values)) throw new Error(`The assignment template uses {{${name}}}, which the plan does not fill.`);
    return values[name];
  });
  return text.replace(/\n{3,}/g, '\n\n');
}

// One line of the "already on the map" list. The text comes from earlier research, so it is
// flattened: no line breaks, and no bar that could be read as a column.
const flat = (s, max) => String(s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, max);
const knownLine = e => `${e.id} | ${e.date} | ${e.category} | ${flat(e.place, 60)} | ${flat(e.title, 110)}`;
const newestFirst = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id.localeCompare(b.id));
// The beat that wrote a report, read from its id: 'europe-19' and '270104-europe-03' are both europe's.
export const beatOf = id => String(id).replace(/^\d{6}[a-z]?-/, '').replace(/-\d+$/, '');

// The reports a beat must know of. A beat is drawn by subject and the map files a report by
// where its point falls, and the two do not always agree: Greenland is in Europe's brief and in
// the Americas on the map. So a beat is given the reports in its theaters and every report it
// wrote itself, wherever that was filed.
export function knownFor(beat, events) {
  const inScope = beat.worldwide
    ? e => e.category === 'planned' || (e.category === 'concentration' && (e.activity === 'naval' || e.activity === 'air'))
    : e => beat.theaters.includes(e.theater);
  return events.filter(e => inScope(e) || beatOf(e.id) === beat.key).sort(newestFirst);
}

// A sweep that was planned less than this long ago, and is not sealed, is taken to be running.
const RUN_HOURS = 3;

// A build seals the sweep before it replaces the data files, so a run that dies in between leaves
// data that is one sweep behind. The sealed sweeps are the record: the data is rebuilt from them.
// Returns a line saying so, or null when the data was already in step.
export function repairData(root = ROOT) {
  const sealed = listSweeps(root).filter(b => b.sealed);
  if (!sealed.length) return null;
  const last = sealed[sealed.length - 1];
  const sealDay = last.seal.asOf || dateOfBatch(last.name);
  const dataDir = path.join(root, 'data');
  let meta = null;
  try { meta = readJSON(path.join(dataDir, 'meta.json')); } catch { meta = null; }
  const built = meta?.reports?.latest?.sweep || null;
  // Data ahead of the research is the opposite case, and rebuilding would quietly take a whole
  // sweep's reports off the globe: a research folder that was copied without its newest sweep.
  if (built && !sealed.some(b => b.name === built) && BATCH_NAME.test(built) && built > last.name) {
    throw new Refusal(`data/meta.json was built with the sweep research/${built}, but the newest sealed sweep in the research folder is research/${last.name}. The research folder is incomplete (was the project copied in full?). Nothing was changed.`);
  }
  let inStep = !!meta && built === last.name && isDate(meta.asOf) && meta.asOf >= sealDay;
  if (inStep) {
    try {
      inStep = Array.isArray(readJSON(path.join(dataDir, 'events.json'))) && Array.isArray(meta.reports.files) && meta.reports.files.every(f => Array.isArray(readJSON(path.join(root, f.file))));
    } catch { inStep = false; }
  }
  if (inStep) return null;
  // Never back in time: the later of the day the data claims and the day of the newest seal.
  const asOf = meta && isDate(meta.asOf) && meta.asOf > sealDay ? meta.asOf : sealDay;
  buildRefresh({ root, sealedOnly: true, asOf, runTests: false, repair: true });
  return `The data files were not in step with the newest sealed sweep (research/${last.name}) and were rebuilt from the sealed sweeps, as of ${asOf}.`;
}

export function planSweep({ root = ROOT, asOf = localToday(), again = false, restart = false, now = Date.now() } = {}) {
  if (!isDate(asOf)) throw new Refusal(`The day must be written YYYY-MM-DD, not "${asOf}".`);
  const all = listSweeps(root);
  const sealed = all.filter(b => b.sealed);
  if (!sealed.length) throw new Refusal('There is no sealed sweep in research/. The first sweep must be there for a refresh to build on.');
  const last = sealed[sealed.length - 1];
  const lastDate = dateOfBatch(last.name);
  if (asOf < lastDate) throw new Refusal(`The newest sweep on file is dated ${lastDate}, which is after ${asOf}. Check the computer's date.`);
  // First of all the data files are brought in step with the sealed sweeps, so that a run
  // repeated on the day of a failed write mends it, whatever this plan then answers.
  const repaired = repairData(root);
  let name = asOf;
  if (sealed.some(b => dateOfBatch(b.name) === asOf)) {
    if (!again) throw new Refusal(`Already swept on ${asOf}: research/${last.name} is sealed, and the data files hold it${repaired ? ' (they were rebuilt just now)' : ''}. No research is needed today. (By hand, a second sweep on the same day is "plan --again".)`);
    const taken = new Set(sealed.map(b => b.name));
    name = [...'bcdefghijklmnopqrstuvwxyz'].map(c => asOf + c).find(n => !taken.has(n));
    if (!name) throw new Refusal(`No name left for another sweep on ${asOf}.`);
  }
  // A sweep of the same name that was never sealed is either still running, and then a second
  // run must not pull its files out from under it, or a run that failed half way. In that case
  // its files are leftovers: a finder that fails again must not be covered for by last time's file.
  const dir = path.join(root, 'research', name);
  const running = all.find(b => b.name === name && !b.sealed && b.plan);
  const startedAt = running ? Date.parse(running.plan.startedAt || '') : NaN;
  if (!restart && Number.isFinite(startedAt) && now - startedAt < RUN_HOURS * 3600000 && now >= startedAt) {
    throw new Refusal(`A sweep is already in progress: research/${name} was planned at ${running.plan.startedAt}. If that run has died, a plan made ${RUN_HOURS} hours after that time starts it afresh. (By hand: "plan --restart".)`);
  }
  // The map files must fit each other before an hour of research is spent on a build that
  // would then be refused.
  try { makeLocator(slash(path.join(root, 'data', 'world.json'))).mustMatch(readJSON(path.join(root, 'data', 'regions.json')), 'regions.json'); }
  catch (e) { throw e instanceof Refusal ? e : new Refusal(e.message); }
  const eventsPath = path.join(root, 'data', 'events.json');
  if (!fs.existsSync(eventsPath)) throw new Refusal('data/events.json is missing, so there is nothing to refresh.');
  const events = readJSON(eventsPath);
  const { beats, checks } = readJSON(path.join(PROMPTS, 'beats.json'));
  for (const b of beats) if (!b.worldwide && !(Array.isArray(b.theaters) && b.theaters.every(t => THEATERS.has(t)))) throw new Error(`Beat "${b.key}" in beats.json names an unknown theater.`);
  const keys = beats.map(b => b.key);
  for (const c of checks) for (const k of c.keys) if (!keys.includes(k)) throw new Error(`Check group "${c.group}" in beats.json names an unknown beat "${k}".`);
  const unchecked = keys.filter(k => !checks.some(c => c.keys.includes(k)));
  if (unchecked.length) throw new Error(`beats.json gives no fact-checker to: ${unchecked.join(', ')}.`);

  for (const sub of ['sweep', 'verified', 'prompts']) fs.rmSync(path.join(dir, sub), { recursive: true, force: true });
  fs.rmSync(path.join(dir, 'plan.json'), { force: true });
  for (const sub of ['sweep', 'verified', 'prompts']) fs.mkdirSync(path.join(dir, sub), { recursive: true });

  const since = sweepSince(lastDate, asOf);
  const prefix = prefixOf(name);
  const script = slash(path.join(root, 'pipeline', 'refresh.mjs'));
  const check = (what, key) => `node "${script}" check ${name} ${what} ${key}`;
  const sweepFile = key => slash(path.join(dir, 'sweep', key + '.json'));
  const verdictFile = key => slash(path.join(dir, 'verified', key + '.json'));
  const findTemplate = fs.readFileSync(path.join(PROMPTS, 'find.md'), 'utf8');
  const verifyTemplate = fs.readFileSync(path.join(PROMPTS, 'verify.md'), 'utf8');
  const promptFile = stem => slash(path.join(dir, 'prompts', stem + '.md'));
  const regional = beats.filter(b => !b.worldwide);
  const late = new Set(beats.filter(b => b.worldwide).map(b => b.key));
  const listOf = known => (known.length ? known.map(knownLine).join('\n') : '(none)');
  // The limits the assignments state are the checker's own, so the two cannot drift apart.
  const limits = { MAX_TITLE: String(LIMITS.title), MAX_SUMMARY: String(LIMITS.summary), MAX_PLACE: String(LIMITS.place), MAX_TROOPS_TEXT: String(LIMITS.troopsText), MAX_UNITS: String(LIMITS.units), MAX_REASON: String(LIMITS.reason), MAX_NOTE: String(LIMITS.note) };

  for (const beat of beats) {
    const known = knownFor(beat, events);
    const due = known.filter(e => e.category === 'concentration' && e.date < addDays(asOf, -LIFE.refreshAfterDays));
    const text = fill(findTemplate, {
      AS_OF: asOf, LABEL: beat.label, BRIEF: beat.brief, KEY: beat.key, PREFIX: prefix,
      LAST_SWEEP: lastDate, SINCE: since, OLDEST_OK: addDays(asOf, -LIFE.reportDays),
      KNOWN_COUNT: String(known.length),
      KNOWN: listOf(known),
      REFRESH_BLOCK: due.length ? [
        'FORCE LEVELS DUE FOR A FRESH SOURCE',
        `The ${due.length === 1 ? 'force level' : due.length + ' force levels'} below ${due.length === 1 ? 'rests on a report' : 'rest on reports'} more than ${LIFE.refreshAfterDays} days old and will drop off the map soon. Look for a current reputable source that restates or changes the figure. If you find one, write a record with "updates" set to the id shown. If you find none, write nothing for it.`,
        ...due.map(e => `${e.id} | ${e.date} | ${flat(e.title, 110)}`),
      ].join('\n') : '',
      THIS_WEEK_BLOCK: beat.worldwide ? [
        "THIS SWEEP'S REGIONAL FILES",
        'Other analysts have just swept the regions. Read their files before you search, and write nothing they already cover (the same force or plan, in the same place, in the same days). A file that is missing or holds an empty array means that analyst found nothing.',
        ...regional.map(b => sweepFile(b.key)),
      ].join('\n') : '',
      OUT_FILE: sweepFile(beat.key),
      CHECK_COMMAND: check('sweep', beat.key),
      ...limits,
    });
    fs.writeFileSync(promptFile('find-' + beat.key), text);
  }
  // A fact-checker compares its records with the other files of the week, but only with files
  // that are finished when it runs: the worldwide finder is still writing while the regional
  // files are checked, and a flag that names a record it later drops or renumbers would be wrong.
  const compare = {};
  for (const group of checks) {
    const final = group.keys.some(k => late.has(k)) ? keys : keys.filter(k => !late.has(k));
    for (const k of group.keys) compare[k] = final;
    const known = new Map();
    for (const k of group.keys) for (const e of knownFor(beats.find(b => b.key === k), events)) known.set(e.id, e);
    const list = [...known.values()].sort(newestFirst);
    const text = fill(verifyTemplate, {
      AS_OF: asOf, PREFIX: prefix, FIRST_KEY: group.keys[0],
      FILES: group.keys.map(k => `${sweepFile(k)}   ->   ${verdictFile(k)}`).join('\n'),
      SHOW_COMMAND: `node "${script}" show <id>`,
      CHECK_COMMANDS: group.keys.map(k => check('verdicts', k)).join('\n'),
      COMPARE_FILES: final.filter(k => !group.keys.includes(k)).map(sweepFile).join('\n') || '(none)',
      KNOWN_COUNT: String(list.length),
      KNOWN: listOf(list),
      ...limits,
    });
    fs.writeFileSync(promptFile('verify-' + group.group), text);
  }

  // Regional finders first; the worldwide finder reads their files, so it runs second, beside
  // the fact-checkers of the regional files; its own fact-checker runs last.
  const find = b => ({ key: b.key, file: promptFile('find-' + b.key) });
  const verify = c => ({ group: c.group, keys: c.keys, file: promptFile('verify-' + c.group) });
  const rounds = [
    { find: beats.filter(b => !late.has(b.key)).map(find), check: [] },
    { find: beats.filter(b => late.has(b.key)).map(find), check: checks.filter(c => !c.keys.some(k => late.has(k))).map(verify) },
    { find: [], check: checks.filter(c => c.keys.some(k => late.has(k))).map(verify) },
  ].filter(r => r.find.length || r.check.length);
  const plan = { batch: name, asOf, startedAt: new Date(now).toISOString(), since, lastSweep: lastDate, prefix, keys, compare, root: slash(root), script: slash(path.join(root, 'pipeline', 'refresh-workflow.js')), rounds };
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
  return { ...plan, repaired };
}

// --- check ------------------------------------------------------------------------------------------

// Reports on the map that a record with no "updates" may be a repeat of: close in place and
// in days, with much the same title. A hint for the agent, never a refusal.
export function possibleRepeats(record, events) {
  if (!record || record.updates || typeof record.lat !== 'number' || typeof record.lng !== 'number' || typeof record.title !== 'string') return [];
  const day = isDate(record.event_date) ? record.event_date : isDate(record.source_date) ? record.source_date : null;
  if (!day) return [];
  const hits = [];
  for (const e of events) {
    const apart = Math.abs(Date.parse(day) - Date.parse(e.date)) / 86400000;
    if (!(apart <= 14)) continue;
    const reach = Math.max(LIMIT_KM[record.location_precision] || 400, LIMIT_KM[e.precision] || 400);
    if (kmBetween(record.lng, record.lat, e.lng, e.lat) > reach) continue;
    const words = titleOverlap(record.title, e.title);
    if (words >= 0.5) hits.push({ e, words });
  }
  return hits.sort((a, b) => b.words - a.words).slice(0, 2).map(h => h.e);
}

// what: 'all' | 'sweep' | 'verdicts'; key: one beat, or null for every beat of the sweep.
// gate: the build's own last look. It judges each record together with its verdict: a record
//       its finder left unsound is no reason to refuse the week once a fact-checker has
//       rejected or corrected it, which is what the fact-checker is told to do.
// Returns { ok, lines }. Every problem is one line that names the record and says what to change.
export function checkSweep({ root = ROOT, batch, what = 'all', key = null, gate = false }) {
  const dir = path.join(root, 'research', String(batch));
  const planPath = path.join(dir, 'plan.json');
  if (!BATCH_NAME.test(String(batch)) || !fs.existsSync(planPath)) return { ok: false, lines: [`PROBLEM: research/${batch} is not a sweep in progress (it has no plan.json).`] };
  const plan = readJSON(planPath);
  if (key != null && !plan.keys.includes(key)) return { ok: false, lines: [`PROBLEM: "${key}" is not a beat of this sweep. The beats are: ${plan.keys.join(', ')}.`] };
  const events = readJSON(path.join(root, 'data', 'events.json'));
  const known = new Map(events.map(e => [e.id, e.date]));
  const countryList = readJSON(path.join(root, 'data', 'countries.json'));
  const actorCodes = actorCodesOf(countryList);
  // Where the map itself puts a record's point, for a record that states its country.
  let locator = null, mapRegions = null;
  const nameOfCode = new Map(countryList.map(c => [c.code, c]));
  const mapCountry = r => {
    if (!r || typeof r.country !== 'string' || typeof r.lat !== 'number' || typeof r.lng !== 'number' || r.location_precision === 'sea') return null;
    try {
      locator = locator || makeLocator(slash(path.join(root, 'data', 'world.json')));
      mapRegions = mapRegions || readJSON(path.join(root, 'data', 'regions.json'));
    } catch { return null; }
    const at = locator.regionAt(r.lng, r.lat);
    const c = at >= 0 ? nameOfCode.get(mapRegions[at].country) : null;
    return c ? { iso: c.iso3 || c.code, name: c.name } : null;
  };
  const keys = key ? [key] : plan.keys;
  const lines = [];
  let ok = true;
  const rel = file => slash(path.relative(root, file));
  const report = (file, count, noun, problems, notes = []) => {
    if (notes.length) lines.push(`NOTES on ${rel(file)}. These are not problems, but look at each one:`, ...notes.map(n => '- ' + n));
    if (problems.length) { ok = false; lines.push(`PROBLEMS in ${rel(file)} (${problems.length}).${gate ? '' : ' Fix each one in the file, then run this check again:'}`, ...problems.map(p => '- ' + p)); }
    else lines.push(`OK: ${count} ${noun}${count === 1 ? '' : 's'} in ${rel(file)}`);
  };
  const sweeps = new Map(plan.keys.map(k => [k, readRows(path.join(dir, 'sweep', k + '.json'))]));
  const idsOf = ks => { const ids = new Set(); for (const k of ks) for (const r of sweeps.get(k)?.rows || []) if (r && typeof r.id === 'string') ids.add(r.id); return ids; };
  // A file in the folder that is no beat's file is not read by the build; say so.
  const strays = sub => (fs.existsSync(path.join(dir, sub)) ? fs.readdirSync(path.join(dir, sub)).filter(f => f.endsWith('.json') && !plan.keys.includes(f.replace(/\.json$/, ''))) : []);

  for (const k of keys) {
    const sweepPath = path.join(dir, 'sweep', k + '.json');
    const read = sweeps.get(k);
    // dup_of may name a record of this sweep from a file that was finished when this beat was checked.
    const ctx = { idPattern: new RegExp(`^${plan.prefix}-${k}-\\d{2,3}$`), idExample: `"${plan.prefix}-${k}-01"`, asOf: plan.asOf, known, batchIds: idsOf(plan.compare?.[k] || plan.keys), actorCodes };
    if (what !== 'verdicts') {
      const problems = [], notes = [];
      if (read.problem) problems.push(read.problem);
      else {
        const ids = new Set();
        read.rows.forEach((r, i) => {
          const name = r && typeof r.id === 'string' ? r.id : `record ${i + 1}`;
          if (gate) {
            if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.id !== 'string' || !ctx.idPattern.test(r.id)) problems.push(`${name}: is not a record with an id like ${ctx.idExample}`);
          } else {
            for (const p of problemsOfRecord(r, ctx)) problems.push(`${name}: ${p}`);
            const onMap = mapCountry(r);
            if (onMap && onMap.iso !== r.country) notes.push(`${name} gives country ${r.country}, but its point (${r.lat}, ${r.lng}) falls in ${onMap.name} on the map. Check the coordinates and the country. If both are right, leave them: a border town can fall on the wrong side of the map's simplified line.`);
            for (const e of possibleRepeats(r, events)) notes.push(`${name} may repeat ${e.id} (${e.date}, ${e.category}, ${flat(e.place, 50)}: ${flat(e.title, 90)}). If it is the same development, leave your record out; if yours has news about it, set "updates" to "${e.id}".`);
          }
          if (r && typeof r.id === 'string') { if (ids.has(r.id)) problems.push(`${name}: this id is used twice`); ids.add(r.id); }
        });
      }
      if (!gate) for (const f of strays('sweep')) notes.push(`${f} is not a beat's file. It is ignored; only ${k}.json counts.`);
      report(sweepPath, read.rows ? read.rows.length : 0, 'record', problems, notes);
    }
    if (what !== 'sweep') {
      const verdictPath = path.join(dir, 'verified', k + '.json');
      const problems = [], notes = [];
      const verdicts = readRows(verdictPath);
      if (read.problem) problems.push(`the reports file ${rel(sweepPath)} cannot be read (${read.problem}), so there is nothing to judge`);
      else if (verdicts.problem) problems.push(verdicts.problem);
      else {
        const records = new Map(read.rows.filter(r => r && typeof r.id === 'string').map(r => [r.id, r]));
        const judged = new Set();
        verdicts.rows.forEach((v, i) => {
          const name = v && typeof v.id === 'string' ? v.id : `verdict ${i + 1}`;
          const record = v && records.get(v.id);
          if (!record) { problems.push(`${name}: there is no record with this id in the reports file`); return; }
          if (judged.has(v.id)) { problems.push(`${name}: judged twice`); return; }
          judged.add(v.id);
          for (const p of problemsOfVerdict(v, record, ctx)) problems.push(`${name}: ${p}`);
        });
        for (const id of records.keys()) if (!judged.has(id)) problems.push(`${id}: has no verdict`);
      }
      if (!gate) for (const f of strays('verified')) notes.push(`${f} is not a beat's file. It is ignored; only ${k}.json counts.`);
      report(verdictPath, verdicts.rows ? verdicts.rows.length : 0, 'verdict', problems, notes);
    }
  }
  return { ok, lines };
}

// --- show -------------------------------------------------------------------------------------------

export function showReports({ root = ROOT, ids }) {
  const events = new Map(readJSON(path.join(root, 'data', 'events.json')).map(e => [e.id, e]));
  return ids.map(id => {
    const e = events.get(id);
    if (!e) return `${id}: not a report on the map now.`;
    const when = [e.windowStart && 'from ' + e.windowStart, e.windowEnd && 'until ' + e.windowEnd].filter(Boolean).join(' ');
    return [
      `${e.id}  (${e.category}, ${e.status}, dated ${e.date})`,
      `  title:   ${e.title}`,
      `  summary: ${e.summary}`,
      `  place:   ${e.place} (${e.lat}, ${e.lng})`,
      `  forces:  ${e.actors.join(', ') || '-'}${e.units ? '; ' + e.units : ''}${e.troopsText ? '; ' + e.troopsText : ''}`,
      when ? `  when:    ${when}` : null,
      `  source:  ${e.source.publisher}, ${e.source.date || 'undated'}, ${e.source.url}`,
    ].filter(Boolean).join('\n');
  });
}

// --- manifest ---------------------------------------------------------------------------------------

// Every file the page is made of, with its size and fingerprint, to compare with what the
// published page holds. The scheduled run sends one or two data files and nothing else; that is only
// right while every other file of the page is the same on both sides.
export function manifest(root = ROOT) {
  const files = ['index.html'];
  const walk = dir => { for (const f of fs.readdirSync(path.join(root, dir)).sort()) { const rel = dir + '/' + f; if (fs.statSync(path.join(root, rel)).isDirectory()) walk(rel); else files.push(rel); } };
  walk('src');
  // events.json is this script's own copy of the reports; the page reads the sweep files.
  for (const f of fs.readdirSync(path.join(root, 'data')).sort()) if (f.endsWith('.json') && f !== 'events.json') files.push('data/' + f);
  const sweepsDir = path.join(root, 'data', 'sweeps');
  if (fs.existsSync(sweepsDir)) for (const f of fs.readdirSync(sweepsDir).sort()) if (f.endsWith('.json')) files.push('data/sweeps/' + f);
  return files.sort().map(file => {
    const bytes = fs.readFileSync(path.join(root, file));
    return { path: file, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
}

const publishedPath = root => path.join(root, 'research', 'published.json');

// Notes what the artifact holds now: its version, and every page file as it is in this folder.
export function recordPublished({ root = ROOT, version }) {
  if (typeof version !== 'string' || !/^[\w.-]{6,80}$/.test(version)) throw new Refusal(`"${version}" does not look like an artifact version id.`);
  const files = Object.fromEntries(manifest(root).map(f => [f.path, f.sha256]));
  fs.writeFileSync(publishedPath(root), JSON.stringify({ version, files }, null, 2) + '\n');
  return `Noted: the artifact at version ${version} holds these ${Object.keys(files).length} files.`;
}

// What a scheduled run may send. version: the artifact's version as get_artifact gives it now.
// Returns { upToDate, send: [{ as, path }] }, or throws a Refusal when the page and this
// project are out of step in any way a data update would not mend.
export function uploadPlan({ root = ROOT, version }) {
  refuseIfHeld(root);
  if (!fs.existsSync(publishedPath(root))) throw new Refusal('research/published.json is missing, so it is not known what the artifact holds. Someone has to update the whole page from this folder and then run "published <version>".');
  let note;
  try { note = readJSON(publishedPath(root)); } catch (e) { throw new Refusal(`research/published.json cannot be read (${e.message}).`); }
  if (version !== note.version) throw new Refusal(`The artifact is at version ${version}, but this project last sent version ${note.version}. The page was changed from somewhere else, so it is not known that the page and this folder fit. Someone has to update the whole page from this folder and then run "published <version>".`);
  const now = manifest(root);
  const here = new Map(now.map(f => [f.path, f.sha256]));
  const gone = Object.keys(note.files).filter(p => !here.has(p));
  // A build changes meta.json and adds the new sweep's file. Anything else is drift.
  const changed = now.filter(f => note.files[f.path] !== f.sha256);
  const drift = changed.filter(f => f.path !== 'data/meta.json' && !(f.path.startsWith('data/sweeps/') && !(f.path in note.files)));
  if (gone.length || drift.length) throw new Refusal(`Page files in this folder differ from what the artifact holds: ${[...gone.map(p => p + ' (missing here)'), ...drift.map(f => f.path)].join(', ')}. A data update sends only the new data, so the page would not fit it. Someone has to update the whole page from this folder and then run "published <version>".`);
  return { upToDate: !changed.length, send: changed.map(f => ({ as: f.path, path: path.join(root, ...f.path.split('/')) })) };
}

// --- build ------------------------------------------------------------------------------------------

// Last look at what would be published, whatever produced it.
export function auditEvents(events, asOf) {
  const problems = [];
  const ids = new Set();
  const latest = addDays(asOf, DAYS_AHEAD);
  for (const e of events) {
    const bad = why => problems.push(`${e.id}: ${why}`);
    if (typeof e.id !== 'string' || !/^[a-z0-9-]+$/.test(e.id)) bad('id has characters the page does not expect');
    if (ids.has(e.id)) bad('id appears twice');
    ids.add(e.id);
    if (!CATEGORY.has(e.category) || !STATUS.has(e.status) || !THEATERS.has(e.theater)) bad('category, status or theater is not one the page knows');
    if (!isDate(e.date) || e.date > latest) bad(`date ${e.date} is not a day up to ${latest}`);
    if (!e.title || !e.summary || !e.place) bad('title, summary or place is empty');
    if ([e.title, e.summary, e.place, e.units, e.troopsText, e.originName, e.note].some(hasMarkup)) bad('a text shown on the page holds markup or a web address');
    if (typeof e.lat !== 'number' || typeof e.lng !== 'number' || Math.abs(e.lat) > 90 || Math.abs(e.lng) > 180) bad('coordinates out of range');
    if (!Array.isArray(e.actors)) bad('actors is not a list');
    if (!e.source || !isHttps(e.source.url) || !e.source.publisher) bad('source link or publisher is missing');
    if (!Array.isArray(e.more) || e.more.some(m => !isHttps(m.url))) bad('a further source is not an https link');
  }
  return problems;
}

// repair: the data files are being brought back in step with the sealed sweeps, which are the
// record. The guards that compare the result with the data files are then beside the point.
export function buildRefresh({ root = ROOT, asOf = null, sealedOnly = false, dryRun = false, runTests = true, today = localToday(), repair = false } = {}) {
  const dataDir = path.join(root, 'data');
  const all = listSweeps(root);
  const sealed = all.filter(b => b.sealed);
  let candidate = null;
  if (sealedOnly) {
    // The day of the rebuild: the one asked for, else the later of the day the data files claim
    // and the day of the newest seal. A meta.json left behind by a failed write is a week old.
    if (!asOf) {
      let claimed = null;
      try { claimed = readJSON(path.join(dataDir, 'meta.json')).asOf; } catch { claimed = null; }
      const lastSeal = sealed.length ? sealed[sealed.length - 1].seal.asOf || dateOfBatch(sealed[sealed.length - 1].name) : null;
      asOf = [claimed, lastSeal].filter(isDate).sort().pop() || null;
    }
  } else {
    candidate = all.filter(b => !b.sealed && b.plan).pop() || null;
    if (!candidate) throw new Refusal('There is no sweep in progress. Run "plan" first, then the research, then "build".');
    const day = candidate.plan.asOf;
    if (asOf ? day !== asOf : day < addDays(today, -1) || day > today) throw new Refusal(`The sweep in progress, research/${candidate.name}, was planned for ${day}. Today is ${today}. Run "plan" again for a fresh sweep.`);
    const check = checkSweep({ root, batch: candidate.name, gate: true });
    if (!check.ok) throw new Refusal(['The research files are not complete or not valid, so nothing was built:', ...check.lines.filter(l => !l.startsWith('OK'))].join('\n'));
    asOf = day;
  }
  if (!isDate(asOf)) throw new Refusal(`The day must be written YYYY-MM-DD, not "${asOf}".`);
  const result = buildEvents({ batches: [...sealed, ...(candidate ? [candidate] : [])].map(forBuild), dataDir: slash(dataDir), asOf });

  const audit = auditEvents(result.events, asOf);
  if (audit.length) throw new Refusal(['The rebuilt reports failed the last check, so nothing was written:', ...audit.map(p => '- ' + p)].join('\n'));
  if (!result.events.length) throw new Refusal('The rebuild would leave no reports at all, so nothing was written.');

  const eventsPath = path.join(dataDir, 'events.json'), metaPath = path.join(dataDir, 'meta.json');
  let before = [];
  try {
    before = fs.existsSync(eventsPath) ? readJSON(eventsPath) : [];
    if (!Array.isArray(before)) throw new Error('it does not hold an array');
  } catch (e) {
    if (!repair) throw new Refusal(`data/events.json cannot be read (${e.message}). The next "plan" rebuilds it from the sealed sweeps.`);
    before = [];
  }
  const was = new Map(before.map(e => [e.id, e])), now = new Map(result.events.map(e => [e.id, e]));
  const added = result.events.filter(e => !was.has(e.id));
  const gone = before.filter(e => !now.has(e.id)).map(e => ({ id: e.id, title: e.title, ...(result.fates.get(e.id) || { fate: 'unexplained', why: 'no reason recorded' }) }));
  const changed = result.events.filter(e => was.has(e.id) && JSON.stringify(was.get(e.id)) !== JSON.stringify(e));
  // A report that was on the globe and belongs to no sweep in the research folder means the
  // research is incomplete; that is never mended by dropping the report.
  const unexplained = gone.filter(g => g.fate === 'unexplained');
  if (unexplained.length) throw new Refusal(['Reports would vanish from the globe with no reason recorded, so nothing was written:', ...unexplained.map(g => `- ${g.id}  ${g.title}`)].join('\n'));
  if (!repair) {
    // Ageing may thin the globe a great deal after a long gap, and that is right. Losing half
    // of it to replacement and folding in one week is not something to do unattended.
    const lost = gone.filter(g => g.fate !== 'aged out');
    if (before.length && lost.length > before.length / 2) throw new Refusal(`The rebuild would replace or fold ${lost.length} of the ${before.length} reports on the globe in one go. That is too large a change to make unattended, so nothing was written.`);
  }

  if (runTests) {
    const run = spawnSync(process.execPath, ['--test', 'test/'], { cwd: root, encoding: 'utf8' });
    if (run.status !== 0) throw new Refusal(['The project tests failed, so nothing was written:', String(run.stdout || '').split('\n').slice(-30).join('\n'), String(run.stderr || '').slice(-2000)].join('\n'));
  }

  const lines = [`Reports as of ${asOf}: ${result.events.length} shown` + (before.length ? ` (${before.length} before).` : '.')];
  const leftOut = [];
  if (candidate) {
    const t = result.tallies.get(candidate.name);
    const mine = new RegExp(`^${prefixOf(candidate.name)}-`);
    lines.push(`This sweep, research/${candidate.name}: ${t.collected} collected; ${t.confirmed} confirmed, ${t.corrected} corrected, ${t.rejected} rejected, ${t.unverified} unverified, ${t.stale} overtaken by events.`);
    for (const [id, f] of result.fates) if (mine.test(id)) leftOut.push(`  ${id}  ${f.why}`);
  }
  const list = (title, rows) => { if (rows.length) lines.push(`${title} (${rows.length}):`, ...rows); };
  list('New on the globe', added.map(e => `  ${e.id}  ${e.date}  ${e.title}`));
  list('No longer shown', gone.map(g => `  ${g.id}  ${g.why}  |  ${g.title}`));
  list('Collected this sweep and not shown', leftOut);
  if (changed.length) lines.push(`Reports already shown that gained a source or changed: ${changed.length}.`);
  // Only lines about this sweep's own records: an old line would otherwise come back every week.
  const newest = candidate ? new RegExp(`^${prefixOf(candidate.name)}-`) : null;
  list('Worth a look', result.log.filter(l => /says it updates|which it says it updates|COORDINATES DISAGREE/.test(l) && (!newest || newest.test(l))).map(l => '  ' + l));

  // What the page reads: one file per sweep and meta.json. events.json is the same reports in
  // one file, kept for this script's own use (the lists in the assignments, "show", the checks).
  const sweepsDir = path.join(dataDir, 'sweeps');
  const writes = result.files.map(f => ({ file: path.join(sweepsDir, f.sweep + '.json'), text: eventsText(f.events) })).filter(w => !fs.existsSync(w.file) || fs.readFileSync(w.file, 'utf8') !== w.text);
  const rewritten = writes.filter(w => fs.existsSync(w.file) && !(candidate && w.file.endsWith(path.sep + candidate.name + '.json')));
  if (rewritten.length) lines.push(`Note: the data file of an earlier sweep changed (${rewritten.map(w => slash(path.relative(root, w.file))).join(', ')}). That happens only when the code or the map changed; the page then needs a full update, not a data update.`);
  lines.push(`The page data: ${result.files.length} sweep file${result.files.length === 1 ? '' : 's'}, ${result.meta.reports.hidden.length} reports listed as no longer shown.`);

  if (dryRun) { lines.push('Dry run: nothing was written.'); return { ok: true, lines, result, added, gone, changed }; }
  fs.mkdirSync(sweepsDir, { recursive: true });
  for (const w of writes) fs.writeFileSync(w.file + '.next', w.text);
  fs.writeFileSync(eventsPath + '.next', eventsText(result.events));
  fs.writeFileSync(metaPath + '.next', metaText(result.meta));
  // The seal goes down before the data is replaced. If the run stops between the two, the data
  // is one sweep behind and the next plan rebuilds it from the sealed sweeps. The other order
  // would leave data naming reports of a sweep that is not sealed, which nothing could mend.
  if (candidate) {
    const t = result.tallies.get(candidate.name);
    const sealPath = path.join(candidate.dir, 'batch.json');
    fs.writeFileSync(sealPath + '.next', JSON.stringify({ name: candidate.name, asOf, since: candidate.plan.since, sealed: true, collected: t.collected, shown: result.meta.reports.latest.shown }, null, 2) + '\n');
    fs.renameSync(sealPath + '.next', sealPath);
  }
  try {
    for (const w of writes) moveIntoPlace(w.file + '.next', w.file);
    moveIntoPlace(eventsPath + '.next', eventsPath);
    moveIntoPlace(metaPath + '.next', metaPath); // last: it is the file that names the others
  } catch (e) {
    throw new Refusal(`A data file could not be replaced (${e.code || e.message}); another program may be holding it. ${candidate ? `The sweep research/${candidate.name} is sealed, so nothing is lost. ` : ''}The next "plan" rebuilds the data files from the sealed sweeps before it does anything else, today included.`);
  }
  lines.push(candidate ? `Sealed research/${candidate.name} and wrote the data files.` : 'Wrote the data files.');
  return { ok: true, lines, result, added, gone, changed };
}

// --- share ------------------------------------------------------------------------------------------

// The project is also a git repository, and its remote is public and serves the page to other
// people. "share" commits what a refresh changed and pushes it: the page's report data and the
// files of the sealed sweeps that the build read, by name. Nothing else is staged: not code, not
// a sweep in progress, not a stray file in a sweep folder, not a changed map file.

const git = (root, args, { timeout } = {}) => {
  const run = spawnSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }, timeout });
  if (run.error) return { ok: false, out: '', err: run.error.code === 'ETIMEDOUT' ? 'it did not finish in time' : run.error.message, timedOut: run.error.code === 'ETIMEDOUT' };
  // Only the end is trimmed: the first column of a status line is a space that means something.
  return { ok: run.status === 0, out: (run.stdout || '').replace(/\s+$/, ''), err: (run.stderr || '').trim() };
};
const gitLines = r => (r.out ? r.out.split('\n') : []);

// A plan names its assignment files by full path, which the agents need while the sweep runs and
// nobody needs afterwards. Once the sweep is sealed the paths are made relative to the project,
// so that the folder's place on this computer (and the user name in it) is not published.
export function planWithoutLocalPaths(text) {
  let plan;
  try { plan = JSON.parse(text); } catch { return text; }
  const root = typeof plan.root === 'string' ? plan.root.replace(/[\\/]+$/, '') : '';
  if (!root || root === '.') return text;
  const forms = [...new Set([root, root.split('/').join('\\'), root.split('\\').join('/')])];
  const fix = v => {
    if (typeof v === 'string') {
      for (const f of forms) {
        if (v === f) return '.';
        if (v.startsWith(f + '/') || v.startsWith(f + '\\')) return v.slice(f.length + 1).split('\\').join('/');
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
    return v;
  };
  return JSON.stringify(fix(plan), null, 2) + '\n';
}

// Does this text hold a path of this computer? The text is first brought to one spelling: lower
// case, and every run of slashes and backslashes (doubled inside JSON, single outside) as one
// slash. Then: a Windows home folder in its drive, Git Bash or WSL spelling, this user's home,
// or the project folder. Deliberately no wider: example.com/home/news is a source, not a path.
const plain = s => String(s).toLowerCase().replace(/[\\/]+/g, '/');
export function holdsLocalPath(text, root = ROOT, home = os.homedir()) {
  const t = plain(text);
  if (/(^|[^a-z])[a-z]:\/users\//.test(t) || /(^|[^a-z0-9.])(\/mnt)?\/[a-z]\/users\//.test(t) || /c%3a/.test(t)) return true;
  const own = [home, path.resolve(root)].filter(Boolean).map(p => plain(p).replace(/\/$/, '')).filter(p => p.split('/').filter(Boolean).length >= 2);
  // The same folders as Git Bash spells them: c:/x becomes /c/x.
  const all = own.flatMap(p => (/^[a-z]:\//.test(p) ? [p, '/' + p[0] + p.slice(2)] : [p]));
  return all.some(p => t.includes(p));
}

// A note that stops all sending, to the artifact and to the repository, until the user removes it.
// The unattended run writes it when it reads something in the data that should not be shown.
const holdPath = root => path.join(root, 'research', 'HOLD.txt');
export function holdReason(root = ROOT) {
  return fs.existsSync(holdPath(root)) ? fs.readFileSync(holdPath(root), 'utf8').trim().slice(0, 300) || 'no reason given' : null;
}
function refuseIfHeld(root) {
  const why = holdReason(root);
  if (why) throw new Refusal(`Sending is on hold: ${why} The user lifts the hold by deleting research/HOLD.txt. Nothing was sent. This needs the user.`);
}
export function placeHold({ root = ROOT, reason, today = localToday() }) {
  const text = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!text) throw new Refusal('A hold needs its reason: node pipeline/refresh.mjs hold "<report id and what was seen>"');
  fs.appendFileSync(holdPath(root), `${today}: ${text}\n`);
  return 'ON HOLD: nothing is sent to the artifact or to the repository until the user deletes research/HOLD.txt.';
}

// The files a refresh may publish, by name: nothing is taken because it happens to lie in a folder.
function shareable(root, sweeps) {
  const want = ['data/meta.json', 'data/events.json', 'research/published.json'];
  for (const b of sweeps.filter(s => s.sealed)) {
    const base = `research/${b.name}`;
    want.push(`data/sweeps/${b.name}.json`, `${base}/batch.json`);
    if (b.plan) {
      want.push(`${base}/plan.json`);
      for (const key of b.plan.keys ?? []) want.push(`${base}/sweep/${key}.json`, `${base}/verified/${key}.json`);
    } else {
      // The first sweep was made by hand and has no plan: its files are the ones already tracked.
      want.push(...gitLines(git(root, ['ls-files', '--', base])));
    }
  }
  return [...new Set(want)].filter(f => fs.existsSync(path.join(root, f)));
}

// What "share" would commit now, without touching anything: the changed or new files among those
// a refresh may publish. "page" marks the ones whose text is shown on the page.
export function sharePlan({ root = ROOT } = {}) {
  const sweeps = listSweeps(root);
  const want = shareable(root, sweeps);
  const status = git(root, ['status', '--porcelain', '--untracked-files=all', '--', ...want]);
  if (!status.ok) throw new Refusal(`git status failed: ${status.err.split('\n')[0]}`);
  const changed = gitLines(status).map(l => l.slice(3).replace(/^"|"$/g, '')).filter(f => want.includes(f));
  return { sweeps, want, changed, page: changed.filter(f => f === 'data/meta.json' || f.startsWith('data/sweeps/')) };
}

export function shareRefresh({ root = ROOT, push = true, today = localToday() } = {}) {
  const lines = [];
  refuseIfHeld(root);
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok || real(top.out) !== real(root)) throw new Refusal('This folder is not the top of a git repository, so there is nothing to commit to.');
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
  if (branch !== 'main') throw new Refusal(`The repository is on "${branch}", not on the branch "main". Nothing was committed. This needs the user.`);
  const already = gitLines(git(root, ['diff', '--cached', '--name-only']));
  if (already.length) throw new Refusal(`Files are already staged for a commit that this run did not prepare (${already.slice(0, 4).join(', ')}). Nothing was committed. This needs the user.`);

  // Where the remote stands. Without a remote, or offline, the commit is still made here.
  const hasRemote = push && git(root, ['remote', 'get-url', 'origin']).ok;
  const fetched = hasRemote && git(root, ['fetch', '-q', 'origin', 'main'], { timeout: 120000 }).ok;
  const known = hasRemote && git(root, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main']).ok;
  if (known && Number(git(root, ['rev-list', '--count', 'HEAD..origin/main']).out) > 0) throw new Refusal('The repository on GitHub has commits that this folder lacks (an edit made on the site, or a push from another computer). Nothing was committed or pushed. This needs the user: the two have to be brought together by hand.');
  // Commits made here and never sent. This step sends data, and does not decide for the user
  // that a change to the code is ready to be public.
  const unsentCode = known ? gitLines(git(root, ['diff', '--name-only', 'origin/main', 'HEAD'])).filter(f => !f.startsWith('data/') && !f.startsWith('research/')) : [];

  const { sweeps, want } = sharePlan({ root });
  for (const b of sweeps.filter(s => s.sealed && s.plan)) {
    const planPath = path.join(b.dir, 'plan.json');
    const before = fs.readFileSync(planPath, 'utf8'), after = planWithoutLocalPaths(before);
    if (after === before) continue;
    try { fs.writeFileSync(planPath + '.next', after); moveIntoPlace(planPath + '.next', planPath); }
    catch (e) { throw new Refusal(`research/${b.name}/plan.json could not be rewritten (${e.code || e.message}); another program may be holding it. Nothing was committed. The next run tries again.`); }
    lines.push(`Made the paths in research/${b.name}/plan.json relative.`);
  }
  const changed = sharePlan({ root }).changed;

  // Every file is read before it is staged: it must be plain text, and hold no path of this computer.
  for (const f of changed) {
    const bytes = fs.readFileSync(path.join(root, f));
    const text = bytes.toString('utf8');
    if (bytes.includes(0) || !Buffer.from(text, 'utf8').equals(bytes)) throw new Refusal(`${f} is not plain UTF-8 text, so it cannot be checked. Nothing was committed. This needs the user.`);
    if (holdsLocalPath(text, root)) throw new Refusal(`${f} holds a path of this computer. Nothing was committed. This needs the user.`);
  }

  let committed = false;
  if (changed.length) {
    let meta = {};
    try { meta = readJSON(path.join(root, 'data', 'meta.json')); } catch { /* the message does without it */ }
    const message = `Data: reports as of ${meta.asOf ?? today}${meta.reports?.published != null ? ` (${meta.reports.published} shown)` : ''}\n\nCommitted by "refresh.mjs share" after a refresh.`;
    try {
      const add = git(root, ['add', '--', ...changed]);
      if (!add.ok) throw new Refusal(`git add failed: ${add.err.split('\n')[0]}. Nothing was committed.`);
      const staged = gitLines(git(root, ['diff', '--cached', '--name-only']));
      const stray = staged.filter(f => !changed.includes(f));
      if (stray.length) throw new Refusal(`git staged a file this step did not name (${stray[0]}). Nothing was committed. This needs the user.`);
      if (staged.length) {
        const commit = git(root, ['commit', '-q', '-m', message]);
        if (!commit.ok) throw new Refusal(`git commit failed: ${(commit.err || commit.out).split('\n')[0]}. Nothing was committed.`);
        committed = true;
        lines.push(`COMMITTED ${git(root, ['rev-parse', '--short', 'HEAD']).out}: ${staged.length} file${staged.length === 1 ? '' : 's'} (${staged.slice(0, 6).join(', ')}${staged.length > 6 ? ', ...' : ''}).`);
      }
    } finally {
      // Whatever went wrong, nothing is left staged: a later run would otherwise refuse for good.
      if (!committed) git(root, ['reset', '-q']);
    }
  }

  // Heads-up lines. Only a sweep of today or yesterday is named: an old failed one is not news.
  const open = sweeps.filter(b => !b.sealed && dateOfBatch(b.name) >= addDays(today, -1)).map(b => `research/${b.name}`);
  if (open.length) lines.push(`Left alone: ${open.join(', ')} (not sealed).`);
  const unsealed = sweeps.filter(b => !b.sealed).map(b => `research/${b.name}/`);
  const other = gitLines(git(root, ['status', '--porcelain', '--untracked-files=all'])).map(l => l.slice(3).replace(/^"|"$/g, '')).filter(f => !unsealed.some(u => f.startsWith(u)));
  if (other.length) lines.push(`Left alone: ${other.length} other changed or new file${other.length === 1 ? '' : 's'} (${other.slice(0, 4).join(', ')}${other.length > 4 ? ', ...' : ''}). This step commits only report data and the files of sealed sweeps.`);

  const did = committed ? 'Committed here, but not pushed: ' : 'Not pushed: ';
  if (!push) { lines.push(committed ? 'Not pushed (push is off).' : 'NOTHING TO SHARE: the repository already holds this data.'); return { committed: committed ? changed : [], pushed: false, lines }; }
  if (!hasRemote) throw new Refusal(`${did}the repository has no remote named "origin". This needs the user.`);
  if (unsentCode.length) throw new Refusal(`${did}this folder has earlier commits that change files outside data/ and research/ (${unsentCode.slice(0, 3).join(', ')}${unsentCode.length > 3 ? ', ...' : ''}) and were never sent. This step sends data only. This needs the user: they push those when they are ready, and the data goes with them.`);
  const ahead = known ? Number(git(root, ['rev-list', '--count', 'origin/main..HEAD']).out) : NaN;
  if (!committed && ahead === 0) { lines.push('NOTHING TO SHARE: the repository and GitHub already hold this data.'); return { committed: [], pushed: false, lines }; }
  const sent = git(root, ['push', '-q', 'origin', 'main'], { timeout: 180000 });
  if (!sent.ok) {
    const all = (sent.err || sent.out).split('\n').map(l => l.trim()).filter(Boolean);
    const rejected = all.some(l => /\[rejected\]|non-fast-forward|fetch first/.test(l));
    const why = all.find(l => /^(!|error:|fatal:|remote: error)/.test(l)) ?? all[0] ?? 'no message';
    throw new Refusal(rejected
      ? `${did}GitHub has commits that this folder lacks. This needs the user: the two have to be brought together by hand.`
      : `${did}the push failed (${why}).${fetched ? '' : ' GitHub could not be reached.'} The commit stays in this folder, and the next run sends it if the cause has passed.`);
  }
  lines.push(`PUSHED to GitHub${committed && ahead > 1 || !committed ? ', with an earlier data commit that had not been sent' : ''}. The public page follows within a few minutes.`);
  return { committed: committed ? changed : [], pushed: true, lines };
}

// --- command line -----------------------------------------------------------------------------------

function main(argv) {
  const flag = name => argv.includes('--' + name);
  const value = name => { const hit = argv.find(a => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : null; };
  const [command, ...words] = argv.filter(a => !a.startsWith('--'));
  try {
    if (command === 'plan') {
      const { repaired, ...plan } = planSweep({ asOf: value('as-of') || localToday(), again: flag('again'), restart: flag('restart') });
      if (repaired) console.error(repaired);
      console.error(`Sweep ${plan.batch}: reports published since ${plan.since} (last sweep ${plan.lastSweep}). Assignments are in research/${plan.batch}/prompts.`);
      console.log(JSON.stringify(plan));
    } else if (command === 'check') {
      const [batch, what = 'all', key = null] = words;
      if (!batch || !['all', 'sweep', 'verdicts'].includes(what)) { console.error('usage: node pipeline/refresh.mjs check <sweep> [sweep|verdicts <beat>]'); process.exit(2); }
      const { ok, lines } = checkSweep({ batch, what, key });
      console.log(lines.join('\n'));
      process.exit(ok ? 0 : 1);
    } else if (command === 'show') {
      if (!words.length) { console.error('usage: node pipeline/refresh.mjs show <id> ...'); process.exit(2); }
      console.log(showReports({ ids: words }).join('\n\n'));
    } else if (command === 'manifest') {
      const files = manifest();
      for (const f of files) console.log(`${f.sha256}  ${String(f.bytes).padStart(8)}  ${f.path}`);
      console.log(`${files.length} files`);
    } else if (command === 'published') {
      console.log(recordPublished({ version: words[0] }));
      console.log('RESULT: ok');
    } else if (command === 'upload') {
      if (!words[0]) { console.error('usage: node pipeline/refresh.mjs upload <artifact version>'); process.exit(2); }
      const { upToDate, send } = uploadPlan({ version: words[0] });
      if (upToDate) console.log('UP TO DATE: the artifact already holds the data in this folder. Send nothing.');
      else {
        console.log(`SEND ${send.length} file${send.length === 1 ? '' : 's'}, and no other. Read each in full first:`);
        for (const f of send) console.log(`  as "${f.as}"  path "${f.path}"`);
      }
      console.log('RESULT: ok');
    } else if (command === 'share') {
      if (flag('list')) {
        const why = holdReason();
        if (why) throw new Refusal(`Sending is on hold: ${why} The user lifts the hold by deleting research/HOLD.txt. This needs the user.`);
        const { changed, page } = sharePlan();
        if (!changed.length) console.log('NOTHING NEW: no report data has changed since the last commit.');
        else {
          console.log(`TO SHARE ${changed.length} file${changed.length === 1 ? '' : 's'}. READ ${page.length} of them in full first, the ones shown on the page:`);
          for (const f of page) console.log(`  path "${slash(path.join(ROOT, f))}"`);
        }
      } else {
        const { lines } = shareRefresh({ push: !flag('no-push') });
        console.log(lines.join('\n'));
      }
      console.log('RESULT: ok');
    } else if (command === 'hold') {
      console.log(placeHold({ reason: words.join(' ') }));
      console.log('RESULT: ok');
    } else if (command === 'build') {
      const { lines } = buildRefresh({ asOf: value('as-of'), sealedOnly: flag('sealed-only'), dryRun: flag('dry-run'), runTests: !flag('no-tests') });
      console.log(lines.join('\n'));
      console.log('RESULT: ok');
    } else {
      console.error('usage: node pipeline/refresh.mjs plan | check <sweep> [sweep|verdicts <beat>] | show <id> ... | build [--sealed-only] [--dry-run] | manifest | upload <version> | published <version> | share [--list] [--no-push] | hold <reason>');
      process.exit(2);
    }
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    console.log('REFUSED: ' + e.message);
    console.log('RESULT: refused');
    process.exit(1);
  }
}

// Compared by real path: through a junction or a linked folder the path typed and the path
// this module was loaded from differ, and the script would do nothing and say nothing.
const real = p => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
