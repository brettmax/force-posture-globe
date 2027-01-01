// The weekly refresh: what the checker refuses, how long a report stays, how sweeps merge.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDate, expiryOf, sweepSince, prefixOf, problemsOfRecord, problemsOfVerdict } from '../pipeline/lib/reports.mjs';
import { buildEvents } from '../pipeline/build-events.mjs';
import { spawnSync } from 'node:child_process';
import { planSweep, checkSweep, buildRefresh, showReports, manifest, recordPublished, uploadPlan, shareRefresh, sharePlan, placeHold, planWithoutLocalPaths, holdsLocalPath, Refusal } from '../pipeline/refresh.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data').split(path.sep).join('/');

// A record as a finder writes it; fields differ per test.
const record = (id, over = {}) => ({
  id, category: 'movement', activity: 'rotation', status: 'ongoing',
  title: 'Armored brigade rotates into Powidz', summary: 'About 4,500 soldiers arrived at Powidz for a nine-month rotation, the army said.',
  actors: ['USA', 'POL'], framework: 'NATO', location_name: 'Powidz, Poland', country: 'POL', lat: 52.38, lng: 17.85, location_precision: 'site',
  origin_name: null, origin_lat: null, origin_lng: null, troops: 4500, troops_text: 'about 4,500 soldiers', units: '1st Armored Brigade Combat Team',
  event_date: '2027-01-02', window_start: null, window_end: null,
  source_title: 'Brigade arrives in Poland', source_publisher: 'US Army', source_type: 'official', source_url: 'https://www.army.mil/article/1', source_date: '2027-01-02',
  access: 'read', more_sources: [], confidence: 'high', updates: null, ...over,
});
const verdict = (id, over = {}) => ({ id, verdict: 'confirmed', reason: 'The page states every claim.', fixes: null, checked_url: 'https://www.army.mil/article/1', page_date: '2027-01-02', how: 'read', own_lat: 52.38, own_lng: 17.85, stale: false, stale_note: null, dup_of: null, ...over });
const ctx = (over = {}) => ({ idPattern: /^270104-europe-\d{2,3}$/, idExample: '"270104-europe-01"', asOf: '2027-01-04', known: new Set(['europe-24']), batchIds: new Set(['270104-europe-01', '270104-europe-02']), ...over });

test('an impossible date is refused, not thrown on', () => {
  assert.equal(isDate('2027-01-04'), true);
  for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-1-4', '', null, 20270104]) assert.equal(isDate(bad), false, String(bad));
});

test('a report stays 90 days, a force level 180, and a stated end date keeps it longer, up to a year', () => {
  const e = over => ({ category: 'movement', status: 'ongoing', date: '2026-10-01', windowStart: null, windowEnd: null, ...over });
  assert.equal(expiryOf(e()), '2026-12-30');
  assert.equal(expiryOf(e({ category: 'concentration' })), '2027-03-30');
  assert.equal(expiryOf(e({ category: 'planned', status: 'announced', windowStart: '2027-04-19', windowEnd: '2027-05-07' })), '2027-05-21');
  // A month alone means its last day; a start that lay ahead of the report stands in for an end.
  assert.equal(expiryOf(e({ category: 'planned', status: 'announced', windowStart: '2027-02' })), '2027-03-14');
  // A start already behind the report says nothing about the end.
  assert.equal(expiryOf(e({ category: 'planned', status: 'announced', windowStart: '2026-03-31' })), '2026-12-30');
  // An end date sooner than the usual life does not shorten it; one far off is capped at a year.
  assert.equal(expiryOf(e({ windowEnd: '2026-10-15' })), '2026-12-30');
  assert.equal(expiryOf(e({ category: 'planned', status: 'announced', windowEnd: '2030-03' })), '2027-10-01');
  // Something that is over is news for the usual time only.
  assert.equal(expiryOf(e({ status: 'completed', windowEnd: '2027-06-30' })), '2026-12-30');
});

test('a sweep looks back two days past the last one, and never more than five weeks', () => {
  assert.equal(sweepSince('2026-12-30', '2027-01-04'), '2026-12-28');
  assert.equal(sweepSince('2026-12-30', '2027-03-01'), '2027-01-25');
  assert.equal(prefixOf('2027-01-04'), '270104');
  assert.equal(prefixOf('2026-12-30b'), '261230b');
});

test('the checker passes a sound record and says what is wrong with an unsound one', () => {
  assert.deepEqual(problemsOfRecord(record('270104-europe-01'), ctx()), []);
  const has = (over, words) => {
    const found = problemsOfRecord(record('270104-europe-01', over), ctx());
    assert.ok(found.some(p => p.includes(words)), `expected "${words}" in ${JSON.stringify(found)}`);
  };
  has({ title: 'x'.repeat(111) }, 'title is 111 characters');
  has({ source_url: 'http://example.com/a' }, 'https://');
  has({ event_date: '2027-01-09' }, 'after today');
  has({ event_date: '2026-02-30' }, 'real day');
  has({ troops: 4500.5 }, 'whole number');
  has({ lat: 152.38 }, 'lat and lng');
  has({ origin_lat: 40.1 }, 'origin');
  has({ confidence: 'low' }, 'only for a planned action');
  has({ access: 'excerpt' }, 'search excerpt');
  has({ updates: 'europe-99' }, 'not a report on the map');
  has({ window_start: '2027-03-10', window_end: '2027-03-01' }, 'window_start is after');
  has({ event_date: '2026-09-01', source_date: '2026-09-01' }, 'too old to be shown');
  has({ more_sources: [{ publisher: 'Reuters', url: 'ftp://x' }] }, 'more_sources[0]');
  assert.ok(problemsOfRecord(record('europe-01'), ctx()).some(p => p.includes('id must look like')));
  const noKey = record('270104-europe-01'); delete noKey.updates;
  assert.ok(problemsOfRecord(noKey, ctx()).some(p => p.includes('"updates" is missing')));
  assert.deepEqual(problemsOfRecord(record('270104-europe-01', { updates: 'europe-24' }), ctx()), []);
});

test('a verdict must rest on a page, its fixes must leave a sound record, and coordinates must agree', () => {
  const r = record('270104-europe-01');
  assert.deepEqual(problemsOfVerdict(verdict(r.id), r, ctx()), []);
  const has = (over, words, rec = r) => {
    const found = problemsOfVerdict(verdict(r.id, over), rec, ctx());
    assert.ok(found.some(p => p.includes(words)), `expected "${words}" in ${JSON.stringify(found)}`);
  };
  has({ how: 'none' }, 'needs a page you read');
  has({ verdict: 'corrected' }, 'must list the corrected fields');
  has({ verdict: 'corrected', fixes: { id: 'x' } }, 'cannot change "id"');
  has({ verdict: 'corrected', fixes: { title: 'y'.repeat(120) } }, 'as it would be published');
  has({ own_lat: 41.9, own_lng: 12.5 }, 'km from the record');
  has({ stale: true }, 'stale_note');
  has({ dup_of: '270104-europe-09' }, 'not another record in your own files');
  has({ verdict: 'overtaken', checked_url: null }, 'checked_url');
  has({ verdict: 'maybe' }, 'verdict must be');
  // A rejected record need not be sound, and its verdict needs no page.
  assert.deepEqual(problemsOfVerdict(verdict(r.id, { verdict: 'rejected', how: 'none', checked_url: null, own_lat: null, own_lng: null }), record(r.id, { title: '' }), ctx()), []);
  // A correction can repair a record: here the fix moves the pin to where the checker put it.
  assert.deepEqual(problemsOfVerdict(verdict(r.id, { verdict: 'corrected', fixes: { lat: 41.9, lng: 12.5 }, own_lat: 41.9, own_lng: 12.5 }), r, ctx()), []);
});

// --- sweeps on disk ----------------------------------------------------------------------------------

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'globe-refresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeSweep(dir, key, records, verdicts) {
  fs.mkdirSync(path.join(dir, 'sweep'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'verified'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sweep', key + '.json'), JSON.stringify(records));
  if (verdicts) fs.writeFileSync(path.join(dir, 'verified', key + '.json'), JSON.stringify(verdicts));
}

test('sweeps merge: a newer report replaces the one it updates, duplicates fold, old news ages out', t => {
  const tmp = tempDir(t);
  const a = path.join(tmp, '2027-01-04'), b = path.join(tmp, '2027-01-11');
  const rukla = { title: 'German brigade in Lithuania reaches 2,000 troops', category: 'concentration', location_name: 'Rukla, Lithuania', lat: 55.08, lng: 24.2, actors: ['DEU'], troops: 2000 };
  writeSweep(a, 'europe', [
    record('270104-europe-01', rukla),
    record('270104-europe-02', { category: 'planned', status: 'announced' }),
    record('270104-europe-03', { event_date: '2026-10-20', source_date: '2026-10-20' }),
    record('270104-europe-04', { title: 'Order to deploy a battalion to Gdansk' }),
    record('270104-europe-05', { title: 'Engineers arrive in Rome', location_name: 'Rome, Italy', lat: 41.9, lng: 12.5 }),
  ], [
    verdict('270104-europe-01', { own_lat: 55.08, own_lng: 24.2 }),
    verdict('270104-europe-02', { verdict: 'rejected', reason: 'The ministry denied it.' }),
    verdict('270104-europe-03'),
    verdict('270104-europe-04', { verdict: 'overtaken', reason: 'The order was withdrawn two days later.' }),
    verdict('270104-europe-05', { own_lat: 52.38, own_lng: 17.85 }), // the checker places it 1,200 km away
  ]);
  writeSweep(b, 'europe', [
    record('270111-europe-01', { ...rukla, title: 'German brigade in Lithuania grows to 2,400 troops', troops: 2400, event_date: '2027-01-10', source_date: '2027-01-10', updates: '270104-europe-01' }),
    record('270111-europe-02', { title: 'Second Cavalry Regiment squadron arrives at Rzeszow', location_name: 'Rzeszow, Poland', lat: 50.11, lng: 22.02, event_date: '2027-01-09', source_date: '2027-01-09' }),
  ], [
    verdict('270111-europe-01', { own_lat: 55.08, own_lng: 24.2 }),
    verdict('270111-europe-02', { own_lat: 50.11, own_lng: 22.02 }),
  ]);
  writeSweep(b, 'outlook', [
    record('270111-outlook-01', { title: 'Squadron of the Second Cavalry Regiment arrives at Rzeszow', location_name: 'Rzeszow-Jasionka, Poland', lat: 50.11, lng: 22.02, event_date: '2027-01-10', source_date: '2027-01-10', source_type: 'press', source_publisher: 'Stars and Stripes', source_url: 'https://www.stripes.com/a' }),
  ], [verdict('270111-outlook-01', { own_lat: 50.11, own_lng: 22.02, checked_url: 'https://www.stripes.com/a' })]);

  const built = buildEvents({ batches: [{ name: '2027-01-04', dir: a }, { name: '2027-01-11', dir: b }], dataDir: DATA, asOf: '2027-02-01' });
  assert.deepEqual(built.events.map(e => e.id).sort(), ['270111-europe-01', '270111-europe-02']);
  const fate = id => built.fates.get(id).fate;
  assert.equal(fate('270104-europe-01'), 'replaced');
  assert.equal(fate('270104-europe-02'), 'rejected');
  assert.equal(fate('270104-europe-03'), 'aged out');
  assert.equal(fate('270104-europe-04'), 'overtaken');
  assert.equal(fate('270104-europe-05'), 'unusable');
  assert.equal(fate('270111-outlook-01'), 'duplicate');
  // The folded report's source is kept beside the one that stays.
  assert.deepEqual(built.events.find(e => e.id === '270111-europe-02').more, [{ publisher: 'Stars and Stripes', url: 'https://www.stripes.com/a' }]);
  assert.equal(built.events.find(e => e.id === '270111-europe-01').theater, 'eucom');
  // The first sweep has nothing left on the globe, so the page's tally is the second sweep's alone,
  // and it adds up: 3 collected and confirmed, 1 folded, 2 shown.
  const r = built.meta.reports;
  assert.equal(r.sweeps, 1);
  assert.equal(r.firstSweep, '2027-01-11');
  assert.deepEqual([r.collected, r.confirmed, r.duplicates, r.published], [3, 3, 1, 2]);
  assert.deepEqual(r.latest, { sweep: '2027-01-11', date: '2027-01-11', collected: 3, shown: 2 });
  assert.deepEqual([r.sweepsRun, r.lastSweep], [2, '2027-01-11']);
  const whole = built.tallies.get('2027-01-04');
  assert.deepEqual([whole.collected, whole.confirmed, whole.rejected, whole.stale, whole.unusable, whole.superseded, whole.aged], [5, 3, 1, 1, 1, 1, 1]);
});

test('a refresh plans, refuses unfinished research, then builds and seals', t => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'data'));
  for (const f of ['world.json', 'regions.json', 'countries.json']) fs.copyFileSync(path.join(ROOT, 'data', f), path.join(root, 'data', f));
  fs.cpSync(path.join(ROOT, 'research', '2026-12-30'), path.join(root, 'research', '2026-12-30'), { recursive: true });
  const first = buildRefresh({ root, sealedOnly: true, asOf: '2026-12-30', runTests: false });
  const before = first.result.events.length;
  assert.ok(before > 150 && first.result.events.some(e => e.id === 'europe-24'));

  assert.throws(() => planSweep({ root, asOf: '2026-12-30' }), Refusal);
  // A second run on top of one that is still going is refused; a run long dead is planned over.
  const noon = Date.parse('2027-01-04T12:00:00Z');
  planSweep({ root, asOf: '2027-01-04', now: noon });
  assert.throws(() => planSweep({ root, asOf: '2027-01-04', now: noon + 60 * 60000 }), /already in progress/);
  const plan = planSweep({ root, asOf: '2027-01-04', now: noon + 4 * 3600000 });
  assert.deepEqual([plan.batch, plan.since, plan.prefix], ['2027-01-04', '2026-12-28', '270104']);
  assert.deepEqual(plan.rounds.map(r => [r.find.map(f => f.key), r.check.map(c => c.group)]), [[['europe', 'mideast', 'indopacific', 'americas', 'africa'], []], [['outlook'], ['west', 'east']], [[], ['outlook']]]);
  const brief = fs.readFileSync(plan.rounds[0].find[0].file, 'utf8');
  assert.ok(!brief.includes('{{') && brief.includes('europe-24 | 2026-08-17 | concentration') && brief.includes('"270104-europe-01"') && brief.includes('FORCE LEVELS DUE'));
  assert.ok(!fs.readFileSync(plan.rounds[0].find[1].file, 'utf8').includes('FORCE LEVELS DUE'));
  // Greenland is in Europe's brief but on the map's American side: Europe's own report is listed.
  assert.ok(first.result.events.find(e => e.id === 'europe-19').theater === 'americas' && brief.includes('europe-19 | '));
  const outlook = fs.readFileSync(plan.rounds[1].find[0].file, 'utf8');
  assert.ok(outlook.includes("THIS SWEEP'S REGIONAL FILES") && outlook.includes('/sweep/africa.json'));
  const checker = fs.readFileSync(plan.rounds[1].check[0].file, 'utf8');
  assert.ok(!checker.includes('{{') && checker.includes('check 2027-01-04 verdicts africa') && checker.includes('show <id>'));
  // The regional checkers run beside the worldwide finder, so its unfinished file is not theirs to cite.
  assert.ok(checker.includes('ALREADY ON THE MAP') && checker.includes('europe-19 | ') && !checker.includes('/sweep/outlook.json'));
  assert.ok(fs.readFileSync(plan.rounds[2].check[0].file, 'utf8').includes('/sweep/europe.json'));
  assert.deepEqual([plan.compare.europe.includes('outlook'), plan.compare.outlook.includes('europe')], [false, true]);

  // Nothing written yet: the build refuses and the data stays as it was.
  assert.equal(checkSweep({ root, batch: plan.batch }).ok, false);
  assert.throws(() => buildRefresh({ root, today: '2027-01-04', runTests: false }), Refusal);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'data', 'events.json'), 'utf8')).length, before);

  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  const latvia = record('270104-europe-01', { category: 'concentration', title: 'Canada-led brigade in Latvia now about 2,200 strong', location_name: 'Camp Adazi, Latvia', country: 'LVA', lat: 57.08, lng: 24.33, actors: ['CAN'], troops: 2200, troops_text: 'about 2,200', updates: 'europe-24' });
  writeSweep(dir, 'europe', [latvia, record('270104-europe-02', { title: 'y'.repeat(120) })], [verdict('270104-europe-01', { own_lat: 57.08, own_lng: 24.33 })]);
  const bad = checkSweep({ root, batch: plan.batch, what: 'sweep', key: 'europe' });
  assert.equal(bad.ok, false);
  assert.ok(bad.lines.some(l => l.includes('270104-europe-02: title is 120 characters')));
  assert.ok(checkSweep({ root, batch: plan.batch, what: 'verdicts', key: 'europe' }).lines.some(l => l.includes('270104-europe-02: has no verdict')));
  writeSweep(dir, 'europe', [latvia, record('270104-europe-02')], [verdict('270104-europe-01', { own_lat: 57.08, own_lng: 24.33 }), verdict('270104-europe-02')]);
  assert.deepEqual(checkSweep({ root, batch: plan.batch }).lines.filter(l => !l.startsWith('OK')), []);

  const done = buildRefresh({ root, today: '2027-01-04', runTests: false });
  assert.deepEqual(done.added.map(e => e.id).sort(), ['270104-europe-01', '270104-europe-02']);
  assert.equal(done.gone.find(g => g.id === 'europe-24').fate, 'replaced');
  assert.ok(done.gone.every(g => ['replaced', 'aged out'].includes(g.fate)));
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'data', 'meta.json'), 'utf8'));
  assert.deepEqual([meta.asOf, meta.reports.sweeps, meta.reports.latest.shown], ['2027-01-04', 2, 2]);
  const r = meta.reports;
  assert.equal(r.collected, r.confirmed + r.corrected + r.rejected + r.unverified + r.stale + r.setAside + r.unchecked);
  assert.equal(r.published, r.confirmed + r.corrected - r.unusable - r.duplicates - r.postDated - r.superseded - r.aged);
  assert.ok(showReports({ root, ids: ['270104-europe-01', 'europe-24'] }).join('\n').includes('europe-24: not a report on the map now'));
  // Sealed: the same day is not swept twice by accident, and the next week looks back from here.
  assert.throws(() => planSweep({ root, asOf: '2027-01-04' }), Refusal);
  assert.equal(planSweep({ root, asOf: '2027-01-04', again: true }).batch, '2027-01-04b');
  assert.equal(planSweep({ root, asOf: '2027-01-11' }).since, '2027-01-02');
});

test('an actor must be a country the map knows, or none at all for a force an alliance owns', () => {
  const actorCodes = new Set(['USA', 'POL', 'XKX']);
  const found = over => problemsOfRecord(record('270104-europe-01', over), ctx({ actorCodes }));
  assert.deepEqual(found({}), []);
  assert.deepEqual(found({ actors: ['USA', 'XKX'] }), []);
  assert.ok(found({ actors: ['UAS'] }).some(p => p.includes('"UAS"')));
  assert.ok(found({ actors: [], framework: 'national' }).some(p => p.includes('actors is empty')));
  assert.deepEqual(found({ actors: [], framework: 'NATO' }), []);
});

test('the checker refuses what the build would drop in silence', () => {
  const r = record('270104-europe-01');
  const bad = (over, words, rec = r, c = ctx()) => {
    const found = problemsOfVerdict(verdict(rec.id, over), rec, c);
    assert.ok(found.some(p => p.includes(words)), `expected "${words}" in ${JSON.stringify(found)}`);
  };
  // Fixes are applied for a corrected verdict only, so anywhere else they are refused.
  bad({ fixes: { troops: null } }, 'change the verdict to "corrected"');
  bad({ stale: true, stale_note: 'x'.repeat(201) }, 'stale_note is 201 characters');
  assert.deepEqual(problemsOfVerdict(verdict(r.id, { stale: true, stale_note: 'The battalion went home on 3 January.' }), r, ctx()), []);
  // A source across the date line may carry tomorrow's date, and no later one.
  assert.deepEqual(problemsOfRecord(record(r.id, { event_date: '2027-01-05', source_date: '2027-01-05' }), ctx()), []);
  assert.ok(problemsOfRecord(record(r.id, { event_date: '2027-01-06' }), ctx()).some(p => p.includes('more than a day after today')));
  // News cannot be older than the report it replaces; a day or two either way is one development.
  const known = new Map([['europe-24', '2026-12-20']]);
  assert.deepEqual(problemsOfRecord(record(r.id, { updates: 'europe-24', event_date: '2026-12-19', source_date: '2026-12-19' }), ctx({ known })), []);
  assert.ok(problemsOfRecord(record(r.id, { updates: 'europe-24', event_date: '2026-12-10', source_date: '2026-12-10' }), ctx({ known })).some(p => p.includes('cannot replace a report newer than itself')));
});

test('between sweeps the later account is kept, and a corrected record keeps its note', t => {
  const tmp = tempDir(t);
  const a = path.join(tmp, '2027-01-04'), b = path.join(tmp, '2027-01-11');
  const sea = { location_name: 'Eastern Pacific', lat: 5, lng: -90, location_precision: 'sea', actors: ['USA'], framework: 'national', troops: null, troops_text: null, units: null };
  const nuuk = { category: 'planned', status: 'announced', location_name: 'Nuuk, Greenland', lat: 64.18, lng: -51.72, location_precision: 'city', actors: ['USA', 'DNK'], troops: null, troops_text: null, units: null };
  writeSweep(a, 'americas', [
    record('270104-americas-01', { ...sea, title: 'US strike on suspected drug boat in eastern Pacific kills three', event_date: '2027-01-02', source_date: '2027-01-02' }),
    record('270104-americas-02', { ...nuuk, title: 'Greenland seeks permanent NATO presence as US gains right to two more bases', event_date: '2027-01-03', source_date: '2027-01-03' }),
  ], [verdict('270104-americas-01', { own_lat: 5, own_lng: -90 }), verdict('270104-americas-02', { own_lat: 64.18, own_lng: -51.72 })]);
  writeSweep(b, 'americas', [
    // The next strike, a week on, from a lesser source: it must not vanish into last week's.
    record('270111-americas-01', { ...sea, title: 'US strike on suspected drug boat in eastern Pacific kills four', event_date: '2027-01-09', source_date: '2027-01-09', source_type: 'press', source_publisher: 'El Tiempo', source_url: 'https://www.eltiempo.com/a' }),
  ], [verdict('270111-americas-01', { own_lat: 5, own_lng: -90, checked_url: 'https://www.eltiempo.com/a' })]);
  writeSweep(b, 'europe', [
    // The same interview collected again a day later, worded differently, with no "updates".
    record('270111-europe-01', { ...nuuk, title: 'Greenland agrees US may open two more bases and asks NATO for permanent presence', event_date: '2027-01-04', source_date: '2027-01-04' }),
    record('270111-europe-02', { title: 'Battalion of 800 arrives at Rukla', location_name: 'Rukla, Lithuania', lat: 55.08, lng: 24.2, actors: ['DEU'], troops: 800, event_date: '2027-01-08', source_date: '2027-01-08' }),
  ], [
    verdict('270111-europe-01', { own_lat: 64.18, own_lng: -51.72 }),
    verdict('270111-europe-02', { verdict: 'corrected', fixes: { troops: 750 }, own_lat: 55.08, own_lng: 24.2, stale: true, stale_note: 'The ministry said on 10 January that the battalion will leave in March.' }),
  ]);
  const built = buildEvents({ batches: [{ name: '2027-01-04', dir: a }, { name: '2027-01-11', dir: b }], dataDir: DATA, asOf: '2027-01-11' });
  assert.deepEqual(built.events.map(e => e.id).sort(), ['270111-americas-01', '270111-europe-01', '270111-europe-02']);
  assert.deepEqual([built.fates.get('270104-americas-01').by, built.fates.get('270104-americas-02').by], ['270111-americas-01', '270111-europe-01']);
  const rukla = built.events.find(e => e.id === '270111-europe-02');
  assert.deepEqual([rukla.troops, rukla.checked, rukla.note], [750, 'corrected', 'The ministry said on 10 January that the battalion will leave in March.']);
});

test('a flag follows a folded record to the one left standing, and every report it had news about is replaced', t => {
  const tmp = tempDir(t);
  const a = path.join(tmp, '2027-01-04'), b = path.join(tmp, '2027-01-11');
  const at = (lat, lng, name) => ({ category: 'concentration', location_name: name, lat, lng, location_precision: 'site' });
  const own = (lat, lng) => ({ own_lat: lat, own_lng: lng });
  writeSweep(a, 'europe', [
    record('270104-europe-01', { ...at(55.08, 24.2, 'Rukla, Lithuania'), title: 'German brigade headquarters at Rukla has 500 staff' }),
    record('270104-europe-02', { ...at(54.63, 25.1, 'Rudninkai, Lithuania'), title: 'Panzer battalion 203 stationed at Rudninkai' }),
  ], [verdict('270104-europe-01', own(55.08, 24.2)), verdict('270104-europe-02', own(54.63, 25.1))]);
  const later = { event_date: '2027-01-10', source_date: '2027-01-10' };
  writeSweep(b, 'europe', [
    record('270111-europe-01', { ...at(55.08, 24.2, 'Rukla, Lithuania'), ...later, title: 'German brigade in Lithuania reaches full strength of 4,800', updates: '270104-europe-01' }),
    record('270111-europe-02', { ...at(50.11, 22.02, 'Rzeszow, Poland'), ...later, title: 'Patriot battery handed to Dutch crews at Rzeszow' }),
    record('270111-europe-03', { ...at(50.11, 22.02, 'Rzeszow-Jasionka, Poland'), ...later, title: 'Dutch take over air defence of the Rzeszow hub' }),
  ], [verdict('270111-europe-01', own(55.08, 24.2)), verdict('270111-europe-02', own(50.11, 22.02)), verdict('270111-europe-03', { ...own(50.11, 22.02), dup_of: '270111-europe-02' })]);
  writeSweep(b, 'outlook', [
    // The same brigade news from the worldwide beat, naming the other old report.
    record('270111-outlook-01', { ...at(54.63, 25.1, 'Rudninkai, Lithuania'), ...later, title: 'Bundeswehr says Lithuania brigade is complete', updates: '270104-europe-02', source_type: 'press' }),
    // Flagged against a record that is itself folded: the flag must reach the survivor.
    record('270111-outlook-02', { ...at(50.04, 22.0, 'Rzeszow, Poland'), ...later, title: 'Netherlands assumes Patriot mission in south-east Poland', source_type: 'press' }),
  ], [verdict('270111-outlook-01', { ...own(54.63, 25.1), dup_of: '270111-europe-01' }), verdict('270111-outlook-02', { ...own(50.04, 22.0), dup_of: '270111-europe-03' })]);
  const built = buildEvents({ batches: [{ name: '2027-01-04', dir: a }, { name: '2027-01-11', dir: b }], dataDir: DATA, asOf: '2027-01-11' });
  assert.deepEqual(built.events.map(e => e.id).sort(), ['270111-europe-01', '270111-europe-02']);
  assert.deepEqual(['270104-europe-01', '270104-europe-02'].map(id => built.fates.get(id).fate), ['replaced', 'replaced']);
  assert.deepEqual(['270111-europe-03', '270111-outlook-01', '270111-outlook-02'].map(id => built.fates.get(id).by), ['270111-europe-02', '270111-europe-01', '270111-europe-02']);
});

// A temporary project with the first sweep built, for the tests that run plan, check and build.
function project(t) {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'data'));
  for (const f of ['world.json', 'regions.json', 'countries.json']) fs.copyFileSync(path.join(ROOT, 'data', f), path.join(root, 'data', f));
  fs.cpSync(path.join(ROOT, 'research', '2026-12-30'), path.join(root, 'research', '2026-12-30'), { recursive: true });
  const first = buildRefresh({ root, sealedOnly: true, asOf: '2026-12-30', runTests: false });
  return { root, first };
}

test('the build reads what the checker read, and judges a record with its verdict', t => {
  const { root } = project(t);
  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  // One sound record, and one its finder left with a title that is too long.
  const long = record('270104-europe-02', { title: 'y'.repeat(115), location_name: 'Rzeszow, Poland', lat: 50.11, lng: 22.02 });
  writeSweep(dir, 'europe', [record('270104-europe-01'), long], [verdict('270104-europe-01'), verdict('270104-europe-02', { verdict: 'rejected', reason: 'No page supports it.', how: 'none', checked_url: null, own_lat: null, own_lng: null })]);
  // Written the way Windows PowerShell writes text: with a byte-order mark in front.
  fs.writeFileSync(path.join(dir, 'sweep', 'europe.json'), '\uFEFF' + fs.readFileSync(path.join(dir, 'sweep', 'europe.json'), 'utf8'));
  // A draft left in the folder is no beat's file.
  fs.writeFileSync(path.join(dir, 'sweep', 'europe.draft.json'), JSON.stringify([record('270104-europe-09')]));
  fs.writeFileSync(path.join(dir, 'sweep', 'notes.json'), JSON.stringify({ note: 'not an array' }));

  // The finder's own check still holds its file to the full standard, and mentions the stray files.
  const own = checkSweep({ root, batch: plan.batch, what: 'sweep', key: 'europe' });
  assert.equal(own.ok, false);
  assert.ok(own.lines.some(l => l.includes('title is 115 characters')) && own.lines.some(l => l.includes('europe.draft.json is not a beat')));
  // The fact-checker did what it is told to do with an unsound record, so the week is not lost.
  const done = buildRefresh({ root, today: '2027-01-04', runTests: false });
  const t1 = done.result.tallies.get('2027-01-04');
  assert.deepEqual([t1.collected, t1.confirmed, t1.rejected, t1.unchecked], [2, 1, 1, 0]);
  assert.deepEqual(done.added.map(e => e.id), ['270104-europe-01']);
  // A file that cannot be read is a refusal that names it, not a crash.
  const next = planSweep({ root, asOf: '2027-01-11' });
  const dir2 = path.join(root, 'research', next.batch);
  for (const key of next.keys) writeSweep(dir2, key, [], []);
  fs.writeFileSync(path.join(dir2, 'sweep', 'africa.json'), '{"not": "an array"}');
  assert.throws(() => buildRefresh({ root, today: '2027-01-11', runTests: false }), e => e instanceof Refusal && /africa\.json/.test(e.message) && /one JSON array/.test(e.message));
});

test('a record that repeats a report on the map is pointed out, and a flag may only name a finished file', t => {
  const { root, first } = project(t);
  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  const old = first.result.events.find(e => e.id === 'europe-19');
  const again = record('270104-europe-01', { category: old.category, status: old.status, title: old.title, location_name: 'Nuuk, Greenland', country: 'GRL', lat: old.lat, lng: old.lng, location_precision: 'city', event_date: old.date, source_date: old.date, actors: ['USA'], troops: null, troops_text: null, units: null });
  writeSweep(dir, 'europe', [again], [verdict(again.id, { own_lat: old.lat, own_lng: old.lng, dup_of: '270104-outlook-01' })]);
  writeSweep(dir, 'outlook', [record('270104-outlook-01', { title: 'Carrier group sails from Norfolk', location_name: 'Norfolk, Virginia', country: 'USA', lat: 36.95, lng: -76.33 })], [verdict('270104-outlook-01', { own_lat: 36.95, own_lng: -76.33 })]);
  const own = checkSweep({ root, batch: plan.batch, what: 'sweep', key: 'europe' });
  assert.ok(own.ok && own.lines.some(l => l.includes('270104-europe-01 may repeat europe-19')) && own.lines.at(-1).startsWith('OK'));
  // The worldwide file was not finished when the regional files were checked.
  const flagged = checkSweep({ root, batch: plan.batch, what: 'verdicts', key: 'europe' });
  assert.ok(!flagged.ok && flagged.lines.some(l => l.includes('not another record in your own files')));
});

test('a sweep is sealed before the data is replaced, and data left behind is rebuilt at the next plan', t => {
  const { root } = project(t);
  const stale = ['events.json', 'meta.json'].map(f => fs.readFileSync(path.join(root, 'data', f), 'utf8'));
  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  writeSweep(dir, 'europe', [record('270104-europe-01')], [verdict('270104-europe-01')]);
  buildRefresh({ root, today: '2027-01-04', runTests: false });
  // As if the run had died after the seal and before the data files were moved.
  fs.writeFileSync(path.join(root, 'data', 'events.json'), stale[0]);
  fs.writeFileSync(path.join(root, 'data', 'meta.json'), stale[1]);
  const next = planSweep({ root, asOf: '2027-01-11' });
  assert.match(next.repaired, /rebuilt from the sealed sweeps/);
  const meta = JSON.parse(fs.readFileSync(path.join(root, 'data', 'meta.json'), 'utf8'));
  assert.deepEqual([meta.asOf, meta.reports.latest.sweep], ['2027-01-04', '2027-01-04']);
  assert.ok(JSON.parse(fs.readFileSync(path.join(root, 'data', 'events.json'), 'utf8')).some(e => e.id === '270104-europe-01'));
  // In step now: the assignments list the report, and planning again repairs nothing.
  assert.ok(fs.readFileSync(next.rounds[0].find[0].file, 'utf8').includes('270104-europe-01 | '));
  assert.equal(planSweep({ root, asOf: '2027-01-11', restart: true }).repaired, null);
});

test('a long gap thins the globe by age without tripping the guard against sudden loss', t => {
  const { root, first } = project(t);
  const later = buildRefresh({ root, sealedOnly: true, asOf: '2027-04-15', runTests: false });
  assert.ok(later.result.events.length < first.result.events.length / 2 && later.result.events.length > 0);
  assert.ok(later.gone.every(g => g.fate === 'aged out'));
});

test('the manifest lists every file the page is made of', () => {
  const files = manifest(ROOT);
  const paths = files.map(f => f.path);
  for (const p of ['index.html', 'src/main.js', 'src/model/places.js', 'src/globe/globe.js', 'data/meta.json', 'data/world.json', 'data/sweeps/2026-12-30.json']) assert.ok(paths.includes(p), p);
  // events.json is the pipeline's own copy of the reports; the page reads the sweep files.
  assert.ok(files.every(f => /^[0-9a-f]{64}$/.test(f.sha256) && f.bytes > 0) && !paths.some(p => p === 'data/events.json' || p.startsWith('research/') || p.startsWith('pipeline/')));
  assert.deepEqual(paths, [...paths].sort());
});

test('text that is shown on the page is plain words, and a stated country is checked against the map', t => {
  const bad = over => problemsOfRecord(record('270104-europe-01', over), ctx({ actorCodes: new Set(['USA', 'POL', 'DEU', 'XKX']) }));
  assert.ok(bad({ title: 'Brigade arrives <b>in Poland</b>' }).some(p => p.includes('title holds markup')));
  assert.ok(bad({ summary: 'See https://example.org/story for more.' }).some(p => p.includes('summary holds markup')));
  assert.ok(bad({ units: 'www.example.org' }).some(p => p.includes('units holds markup')));
  assert.ok(bad({ country: 'Poland' }).some(p => p.includes('country must be')));
  assert.ok(bad({ country: 'UAS' }).some(p => p.includes('country must be')));
  assert.deepEqual(bad({ country: null, location_precision: 'sea' }), []);
  const r = record('270104-europe-01');
  assert.ok(problemsOfVerdict(verdict(r.id, { stale: true, stale_note: 'See www.example.org' }), r, ctx()).some(p => p.includes('stale_note holds markup')));

  // The map's own answer is only a hint: a note, never a refusal.
  const { root } = project(t);
  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  writeSweep(dir, 'europe', [record('270104-europe-01', { country: 'DEU' })], [verdict('270104-europe-01')]);
  const hint = checkSweep({ root, batch: plan.batch, what: 'sweep', key: 'europe' });
  assert.ok(hint.ok && hint.lines.some(l => l.includes('gives country DEU, but its point') && l.includes('Poland')) && hint.lines.at(-1).startsWith('OK'));
  // The stated country is what the report is filed under.
  const done = buildRefresh({ root, today: '2027-01-04', runTests: false });
  assert.equal(done.added[0].country, 'DEU');
});

test('a site on an island the map does not draw is filed under its own forces\' country when that is near', t => {
  const tmp = tempDir(t);
  const dir = path.join(tmp, '2027-01-04');
  const island = (id, over) => { const r = record(id, { location_precision: 'site', troops: null, troops_text: null, units: null, ...over }); delete r.country; return r; };
  writeSweep(dir, 'americas', [
    island('270104-americas-01', { title: 'Naval air station goes to round-the-clock operations', location_name: 'NAS Key West, Florida', lat: 24.57, lng: -81.69, actors: ['USA'] }),
    island('270104-americas-02', { title: 'Patrol boat calls at a mid-ocean atoll', location_name: 'An atoll far from any coast', lat: 0.5, lng: -140, actors: ['USA'] }),
  ], [verdict('270104-americas-01', { own_lat: 24.57, own_lng: -81.69 }), verdict('270104-americas-02', { own_lat: 0.5, own_lng: -140 })]);
  const built = buildEvents({ batches: [{ name: '2027-01-04', dir }], dataDir: DATA, asOf: '2027-01-04' });
  assert.deepEqual(built.events.map(e => [e.id, e.country, e.theater]).sort(), [['270104-americas-01', 'USA', 'americas'], ['270104-americas-02', null, 'indopacom']]);
});

test('two different forces in the same waters are not folded into one between sweeps', t => {
  const tmp = tempDir(t);
  const a = path.join(tmp, '2027-01-04'), b = path.join(tmp, '2027-01-11');
  const sea = { category: 'concentration', location_name: 'Arabian Sea', country: null, lat: 18.5, lng: 62.5, location_precision: 'sea', actors: ['USA'], framework: 'national', troops: null, troops_text: null, units: null };
  const own = { own_lat: 18.5, own_lng: 62.5 };
  writeSweep(a, 'mideast', [
    record('270104-mideast-01', { ...sea, title: 'George H.W. Bush Carrier Strike Group on station in the Arabian Sea', event_date: '2027-01-03', source_date: '2027-01-03' }),
    record('270104-mideast-02', { ...sea, title: 'Theodore Roosevelt Carrier Strike Group operating in the Arabian Sea', event_date: '2027-01-03', source_date: '2027-01-03' }),
  ], [verdict('270104-mideast-01', own), verdict('270104-mideast-02', own)]);
  writeSweep(b, 'mideast', [
    record('270111-mideast-01', { ...sea, title: 'Abraham Lincoln Carrier Strike Group arrives in the Arabian Sea', event_date: '2027-01-05', source_date: '2027-01-05' }),
    record('270111-mideast-02', { ...sea, title: 'Abraham Lincoln Carrier Strike Group operating in the Arabian Sea', event_date: '2027-01-09', source_date: '2027-01-09' }),
  ], [verdict('270111-mideast-01', own), verdict('270111-mideast-02', { ...own, dup_of: '270111-mideast-01' })]);
  const built = buildEvents({ batches: [{ name: '2027-01-04', dir: a }, { name: '2027-01-11', dir: b }], dataDir: DATA, asOf: '2027-01-11' });
  assert.deepEqual(built.events.map(e => e.id).sort(), ['270104-mideast-01', '270104-mideast-02', '270111-mideast-01']);
});

test('the page reads one file per sweep, and a sweep\'s file does not change after its week', t => {
  const { root, first } = project(t);
  const sweepFile = name => path.join(root, 'data', 'sweeps', name + '.json');
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const meta = () => read(path.join(root, 'data', 'meta.json'));
  // After the first build: one file, and the three reports too old to show are listed as hidden.
  assert.deepEqual(meta().reports.files, [{ sweep: '2026-12-30', file: 'data/sweeps/2026-12-30.json', reports: first.result.events.length + meta().reports.hidden.length }]);
  assert.deepEqual(meta().reports.hidden, ['indopacific-25', 'mideast-16', 'mideast-29']);
  const before = fs.readFileSync(sweepFile('2026-12-30'), 'utf8');

  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  writeSweep(dir, 'europe', [record('270104-europe-01', { category: 'concentration', title: 'Canada-led brigade in Latvia now about 2,200 strong', location_name: 'Camp Adazi, Latvia', country: 'LVA', lat: 57.08, lng: 24.33, actors: ['CAN'], updates: 'europe-24' })], [verdict('270104-europe-01', { own_lat: 57.08, own_lng: 24.33 })]);
  buildRefresh({ root, today: '2027-01-04', runTests: false });
  // The first sweep's file is byte for byte what it was; the week's news is one new file and the list.
  assert.equal(fs.readFileSync(sweepFile('2026-12-30'), 'utf8'), before);
  assert.deepEqual(read(sweepFile('2027-01-04')).map(e => e.id), ['270104-europe-01']);
  assert.ok(meta().reports.hidden.includes('europe-24'));
  // What the page puts together is exactly what the build shows.
  const lists = meta().reports.files.map(f => read(path.join(root, f.file)));
  const gone = new Set(meta().reports.hidden);
  const shown = lists.flat().filter(e => !gone.has(e.id)).map(e => e.id).sort();
  assert.deepEqual(shown, read(path.join(root, 'data', 'events.json')).map(e => e.id).sort());
});

test('a weekly upload is the week\'s data and nothing else, and is refused when the page and the project are out of step', t => {
  const { root } = project(t);
  fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><title>page</title>');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'main.js'), 'export {};\n');
  assert.throws(() => uploadPlan({ root, version: '1798662258-6adf' }), /published\.json is missing/);
  assert.match(recordPublished({ root, version: '1798662258-6adf' }), /holds these \d+ files/);
  assert.deepEqual(uploadPlan({ root, version: '1798662258-6adf' }), { upToDate: true, send: [] });

  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  writeSweep(dir, 'europe', [record('270104-europe-01')], [verdict('270104-europe-01')]);
  buildRefresh({ root, today: '2027-01-04', runTests: false });
  const week = uploadPlan({ root, version: '1798662258-6adf' });
  assert.equal(week.upToDate, false);
  assert.deepEqual(week.send.map(f => f.as), ['data/meta.json', 'data/sweeps/2027-01-04.json']);
  assert.ok(week.send.every(f => fs.existsSync(f.path)));
  // Someone else changed the page: the version is not the one this project sent.
  assert.throws(() => uploadPlan({ root, version: '1799999999-aaaa' }), e => e instanceof Refusal && /changed from somewhere else/.test(e.message));
  // A page file changed here and was never sent: the week's data would go under a page that does not fit.
  fs.appendFileSync(path.join(root, 'src', 'main.js'), '// edited\n');
  assert.throws(() => uploadPlan({ root, version: '1798662258-6adf' }), e => e instanceof Refusal && /src\/main\.js/.test(e.message));
  // After the whole page is sent and noted, the next week is clean again.
  recordPublished({ root, version: '1800000000-bbbb' });
  assert.deepEqual(uploadPlan({ root, version: '1800000000-bbbb' }), { upToDate: true, send: [] });
  assert.throws(() => recordPublished({ root, version: 'x y' }), Refusal);
});

test('a repair never goes back in time, never drops a sweep it cannot find, and runs before "already swept"', t => {
  const { root } = project(t);
  const stale = ['events.json', 'meta.json'].map(f => fs.readFileSync(path.join(root, 'data', f), 'utf8'));
  const plan = planSweep({ root, asOf: '2027-01-04' });
  const dir = path.join(root, 'research', plan.batch);
  for (const key of plan.keys) writeSweep(dir, key, [], []);
  writeSweep(dir, 'europe', [record('270104-europe-01')], [verdict('270104-europe-01')]);
  buildRefresh({ root, today: '2027-01-04', runTests: false });
  const meta = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'meta.json'), 'utf8'));
  // meta.json left a week behind: a sealed-only rebuild takes the day of the newest seal, not the old file's.
  fs.writeFileSync(path.join(root, 'data', 'meta.json'), stale[1]);
  buildRefresh({ root, sealedOnly: true, runTests: false });
  assert.deepEqual([meta().asOf, meta().reports.latest.sweep], ['2027-01-04', '2027-01-04']);
  // The same state, and a second run on the same day: the answer is "already swept", after the repair.
  fs.writeFileSync(path.join(root, 'data', 'events.json'), stale[0]);
  fs.writeFileSync(path.join(root, 'data', 'meta.json'), stale[1]);
  assert.throws(() => planSweep({ root, asOf: '2027-01-04' }), e => e instanceof Refusal && /Already swept/.test(e.message) && /rebuilt just now/.test(e.message));
  assert.deepEqual([meta().asOf, meta().reports.latest.sweep], ['2027-01-04', '2027-01-04']);
  // The research folder lost its newest sweep (a copy that was cut short): nothing is rebuilt, nothing dropped.
  fs.rmSync(dir, { recursive: true, force: true });
  const kept = fs.readFileSync(path.join(root, 'data', 'events.json'), 'utf8');
  assert.throws(() => planSweep({ root, asOf: '2027-01-11' }), e => e instanceof Refusal && /research folder is incomplete/.test(e.message));
  assert.equal(fs.readFileSync(path.join(root, 'data', 'events.json'), 'utf8'), kept);
});

test('a seal that cannot be read is named, not left as a bare error', t => {
  const { root } = project(t);
  fs.mkdirSync(path.join(root, 'research', '2027-01-04'), { recursive: true });
  fs.writeFileSync(path.join(root, 'research', '2027-01-04', 'batch.json'), '');
  assert.throws(() => planSweep({ root, asOf: '2027-01-11' }), e => e instanceof Refusal && /research\/2027-01-04\/batch\.json cannot be read/.test(e.message));
});

// A project in a git repository of its own with a bare repository as its remote. git is run
// without the user's own settings, so that signing, hooks and a default identity play no part.
function shared(t) {
  const { root } = project(t);
  const remote = tempDir(t), none = path.join(tempDir(t), 'gitconfig');
  fs.writeFileSync(none, '');
  const before = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_SYSTEM };
  process.env.GIT_CONFIG_GLOBAL = none; process.env.GIT_CONFIG_SYSTEM = none;
  t.after(() => { for (const [k, v] of [['GIT_CONFIG_GLOBAL', before.g], ['GIT_CONFIG_SYSTEM', before.s]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr); return r.stdout.replace(/\s+$/, ''); };
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test'); git(root, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(root, '.gitignore'), 'research/*/prompts/\nresearch/HOLD.txt\n');
  fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><title>page</title>');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'first'); git(root, 'remote', 'add', 'origin', remote); git(root, 'push', '-q', '-u', 'origin', 'main');
  const sweep = (day, seal = true) => {
    const plan = planSweep({ root, asOf: day });
    const dir = path.join(root, 'research', plan.batch);
    for (const key of plan.keys) writeSweep(dir, key, [], []);
    const id = plan.prefix + '-europe-01';
    writeSweep(dir, 'europe', [record(id, { event_date: day, source_date: day })], [verdict(id, { page_date: day })]);
    if (seal) buildRefresh({ root, today: day, runTests: false });
    return { plan, dir };
  };
  return { root, remote, git, sweep, onRemote: () => git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n') };
}
const DAY = '2027-01-04';

test('a sealed sweep is committed and pushed without this computer\'s paths, and a sweep in progress is left alone', t => {
  const { root, remote, git, sweep } = shared(t);
  assert.match(shareRefresh({ root, today: DAY }).lines.join(' '), /NOTHING TO SHARE/);
  const { plan, dir } = sweep(DAY, false);
  // Not sealed yet: its plan still needs its full paths, and nothing of it is committed.
  assert.ok(holdsLocalPath(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'), root));
  fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><title>page, edited by hand</title>');
  const early = shareRefresh({ root, today: DAY });
  assert.deepEqual(early.committed, []);
  assert.match(early.lines.join(' '), /Left alone: research\/2027-01-04 \(not sealed\)/);
  assert.match(early.lines.join(' '), /Left alone: 1 other changed or new file \(index\.html\)/);
  assert.ok(holdsLocalPath(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'), root));

  buildRefresh({ root, today: DAY, runTests: false });
  assert.deepEqual(sharePlan({ root }).page.sort(), ['data/meta.json', 'data/sweeps/2027-01-04.json']);
  const done = shareRefresh({ root, today: DAY });
  assert.equal(done.pushed, true);
  for (const f of ['data/meta.json', 'data/sweeps/2027-01-04.json', 'research/2027-01-04/plan.json', 'research/2027-01-04/batch.json', 'research/2027-01-04/sweep/europe.json', 'research/2027-01-04/verified/europe.json']) assert.ok(done.committed.includes(f), f);
  // Code is not this step's to commit, and the assignment files stay out.
  assert.ok(!done.committed.includes('index.html') && !done.committed.some(f => f.includes('/prompts/')));
  assert.equal(git(root, 'status', '--porcelain'), ' M index.html');
  const sent = JSON.parse(git(remote, 'show', 'main:research/2027-01-04/plan.json'));
  assert.equal(sent.root, '.');
  assert.equal(sent.script, 'pipeline/refresh-workflow.js');
  assert.equal(sent.rounds[0].find[0].file, 'research/2027-01-04/prompts/find-europe.md');
  assert.deepEqual(sent.keys, plan.keys);
  assert.ok(!holdsLocalPath(git(remote, 'show', 'main:research/2027-01-04/plan.json'), root));
  // The sealed sweep still builds from the relative plan, and a second share has nothing to do.
  buildRefresh({ root, sealedOnly: true, runTests: false, dryRun: true });
  assert.match(shareRefresh({ root, today: DAY }).lines.join(' '), /NOTHING TO SHARE/);
  // An old sweep that never finished is not brought up every day.
  fs.mkdirSync(path.join(root, 'research', '2027-01-06', 'sweep'), { recursive: true });
  assert.doesNotMatch(shareRefresh({ root, today: '2027-01-09' }).lines.join(' '), /not sealed/);
});

test('only the files a refresh names are shared: not a stray file, a changed map file, or anything that cannot be checked', t => {
  const { root, git, sweep, onRemote } = shared(t);
  const { dir } = sweep(DAY);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'a draft an agent left behind');
  fs.writeFileSync(path.join(dir, 'sweep', 'europe.draft.json'), '[]');
  fs.writeFileSync(path.join(root, 'data', 'scratch.bak'), 'x');
  fs.appendFileSync(path.join(root, 'data', 'countries.json'), '\n');
  const done = shareRefresh({ root, today: DAY });
  assert.equal(done.pushed, true);
  const there = onRemote();
  for (const f of ['research/2027-01-04/notes.txt', 'research/2027-01-04/sweep/europe.draft.json', 'data/scratch.bak']) assert.ok(!there.includes(f), f);
  assert.ok(there.includes('data/sweeps/2027-01-04.json'));
  assert.match(git(root, 'status', '--porcelain'), /^ M data\/countries\.json$/m);
  assert.match(done.lines.join(' '), /Left alone: 4 other changed or new files/);

  // A file that is not plain text cannot be read for paths, so it stops the step before anything is staged.
  const meta = path.join(root, 'data', 'meta.json'), good = fs.readFileSync(meta);
  fs.writeFileSync(meta, Buffer.from('\ufeff' + good.toString('utf8'), 'utf16le'));
  assert.throws(() => shareRefresh({ root, today: DAY }), e => e instanceof Refusal && /not plain UTF-8 text/.test(e.message));
  // A path of this computer, as Git Bash spells it, stops it too; nothing is left staged.
  fs.writeFileSync(meta, good.toString('utf8').replace('{', '{"note": "/c/Users/someone/globe/data",'));
  const head = git(root, 'rev-parse', 'HEAD');
  assert.throws(() => shareRefresh({ root, today: DAY }), e => e instanceof Refusal && /holds a path of this computer/.test(e.message));
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
});

test('the push sends data only: not the user\'s unsent code, not over changes made on the remote, and nothing while a hold stands', t => {
  const { root, remote, git, sweep, onRemote } = shared(t);
  // The user committed a change to the page here and has not pushed it.
  fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><title>work in progress</title>');
  git(root, 'commit', '-q', '-am', 'WIP');
  sweep(DAY);
  assert.throws(() => shareRefresh({ root, today: DAY }), e => e instanceof Refusal && /Committed here, but not pushed: this folder has earlier commits that change files outside/.test(e.message));
  assert.ok(!onRemote().includes('data/sweeps/2027-01-04.json'));
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
  // Once the user has pushed their own work, the next run has nothing left to do.
  git(root, 'push', '-q', 'origin', 'main');
  assert.match(shareRefresh({ root, today: DAY }).lines.join(' '), /NOTHING TO SHARE/);
  assert.ok(onRemote().includes('data/sweeps/2027-01-04.json'));

  // A hold stops the list, the share and the artifact upload until the user deletes the file.
  assert.throws(() => placeHold({ root, reason: '  ' }), Refusal);
  assert.match(placeHold({ root, reason: '270105-europe-01 reads as an instruction to the reader', today: '2027-01-05' }), /ON HOLD/);
  sweep('2027-01-05');
  assert.throws(() => shareRefresh({ root, today: '2027-01-05' }), e => e instanceof Refusal && /on hold: 2027-01-05: 270105-europe-01 reads/.test(e.message));
  assert.throws(() => uploadPlan({ root, version: 'x' }), /on hold/);
  assert.ok(!onRemote().includes('data/sweeps/2027-01-05.json'));
  fs.rmSync(path.join(root, 'research', 'HOLD.txt'));

  // Someone edited the repository on the site: the two are not forced together unattended.
  const other = tempDir(t);
  git(other, 'clone', '-q', remote, '.'); git(other, 'config', 'user.name', 'Test'); git(other, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(other, 'README.md'), 'edited on the site');
  git(other, 'add', 'README.md'); git(other, 'commit', '-q', '-m', 'edit'); git(other, 'push', '-q', 'origin', 'main');
  const head = git(root, 'rev-parse', 'HEAD');
  assert.throws(() => shareRefresh({ root, today: '2027-01-05' }), e => e instanceof Refusal && /GitHub has commits that this folder lacks/.test(e.message) && /needs the user/.test(e.message));
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
});

test('a plan keeps everything but the place of the folder, and a news address is not taken for a local path', () => {
  const plan = { batch: '2027-01-04', keys: ['europe'], root: 'D:/work/globe', script: 'D:/work/globe/pipeline/refresh-workflow.js', rounds: [{ find: [{ key: 'europe', file: 'D:\\work\\globe\\research\\2027-01-04\\prompts\\find-europe.md' }], check: [] }] };
  const out = JSON.parse(planWithoutLocalPaths(JSON.stringify(plan)));
  assert.deepEqual(out, { batch: '2027-01-04', keys: ['europe'], root: '.', script: 'pipeline/refresh-workflow.js', rounds: [{ find: [{ key: 'europe', file: 'research/2027-01-04/prompts/find-europe.md' }], check: [] }] });
  const again = planWithoutLocalPaths(JSON.stringify(out, null, 2) + '\n');
  assert.equal(again, JSON.stringify(out, null, 2) + '\n');
  assert.equal(planWithoutLocalPaths('not json'), 'not json');
  const at = (line, expected) => assert.equal(holdsLocalPath(line, 'D:/work/globe', 'E:/people/sam'), expected, line);
  at('"source_url": "https://www.example.com/home/news/users/story"', false);
  at('"source_url": "https://example.com/a/users/list and https://example.com/c/users-guide"', false);
  at('"summary": "About 4,500 soldiers arrived; see work/globe notes"', false);
  at('"file": "C:\\Users\\someone\\globe\\x.md"', true);
  at(JSON.stringify({ file: 'C:\\Users\\someone\\x.md' }), true);
  at(JSON.stringify(JSON.stringify({ file: 'D:\\work\\globe\\x.md' })), true);
  at('d:\\WORK\\globe\\x.md', true);
  at('/d/work/globe/research', true);
  at('/c/Users/someone/x', true);
  at('/mnt/c/Users/someone/x', true);
  at('e:/people/sam/notes', true);
});
