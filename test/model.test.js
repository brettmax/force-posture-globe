import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreRegion, conflictShare, PENALTY } from '../src/model/stability.js';
import { makeRamp, rgbToOklab, hexToRgb, rgbToHex, scoreToT } from '../src/model/color.js';
import { filterEvents, mergeSweeps, groupOf, pinRadius, clusterPins, daysBetween, PIN_MIN, PIN_MAX, PIN_SIZES } from '../src/model/events.js';
import { formatDate, formatWindow, formatCoord, formatScore, foldText } from '../src/ui/format.js';
import { HEAT_STOPS } from '../src/model/palette.js';

test('a region with no recorded deaths keeps its country score', () => {
  assert.equal(scoreRegion(72.4, 0), 72.4);
  assert.equal(scoreRegion(null, 500), null);
});

test('each tenfold rise in deaths removes about a quarter of the score, capped at 95 percent', () => {
  assert.ok(Math.abs(conflictShare(45) - PENALTY.sharePerTenfold) < 1e-12, '45 deaths is one tenfold step past onset');
  assert.ok(Math.abs(conflictShare(495) - 0.5) < 1e-12);
  assert.equal(conflictShare(1e9), PENALTY.maxShare);
  assert.equal(scoreRegion(60, 495), 30);
  assert.equal(scoreRegion(60, 1e9), 3);
  let last = 100;
  for (const d of [0, 1, 5, 50, 500, 5000, 50000, 500000]) { const s = scoreRegion(80, d); assert.ok(s <= last); last = s; }
});

test('the stability ramp runs one way in lightness in both themes', () => {
  for (const [theme, stops] of Object.entries(HEAT_STOPS)) {
    const ramp = makeRamp(stops);
    const L = Array.from({ length: 41 }, (_, i) => rgbToOklab(ramp(i / 40))[0]);
    const rising = L[40] > L[0];
    for (let i = 1; i < L.length; i++) assert.ok(rising ? L[i] >= L[i - 1] - 1e-6 : L[i] <= L[i - 1] + 1e-6, `${theme} ramp is monotone at step ${i}`);
    assert.ok(Math.abs(L[40] - L[0]) > 0.45, `${theme} ramp spans a wide lightness range`);
    assert.equal(rgbToHex(ramp(0)), stops[0].toLowerCase());
    assert.equal(rgbToHex(ramp(1)), stops[stops.length - 1].toLowerCase());
  }
  assert.equal(scoreToT(100), 0);
  assert.equal(scoreToT(0), 1);
  assert.deepEqual(hexToRgb('#fff'), [1, 1, 1]);
});

const sample = [
  { id: 'a', category: 'movement', actors: ['USA', 'POL'], theater: 'eucom', date: '2026-12-20', title: 'Brigade arrives', summary: '', place: 'Powidz, Poland', troops: null },
  { id: 'b', category: 'concentration', actors: ['FRA'], theater: 'africom', date: '2026-10-05', title: 'Garrison', summary: '', place: 'Djibouti', troops: 1500 },
  { id: 'c', category: 'planned', actors: ['JPN', 'USA'], theater: 'indopacom', date: '2026-11-25', title: 'Exercise set', summary: '', place: 'Okinawa', troops: 56000 },
];
const all = { categories: new Set(['concentration', 'movement', 'planned']), groups: new Set(['us', 'allied']), theater: 'all', period: 'all', text: '' };

test('reports filter by type, forces, theater, period and text', () => {
  assert.equal(groupOf(sample[0]), 'us');
  assert.equal(groupOf(sample[1]), 'allied');
  assert.equal(filterEvents(sample, all, '2026-12-30').length, 3);
  assert.deepEqual(filterEvents(sample, { ...all, groups: new Set(['allied']) }, '2026-12-30').map(e => e.id), ['b']);
  assert.deepEqual(filterEvents(sample, { ...all, categories: new Set(['planned']) }, '2026-12-30').map(e => e.id), ['c']);
  assert.deepEqual(filterEvents(sample, { ...all, theater: 'eucom' }, '2026-12-30').map(e => e.id), ['a']);
  assert.deepEqual(filterEvents(sample, { ...all, period: '30' }, '2026-12-30').map(e => e.id), ['a']);
  assert.deepEqual(filterEvents(sample, { ...all, period: '60' }, '2026-12-30').map(e => e.id), ['a', 'c']);
  assert.deepEqual(filterEvents(sample, { ...all, text: 'okinawa' }, '2026-12-30').map(e => e.id), ['c']);
  assert.equal(daysBetween('2026-12-01', '2026-12-30'), 29);
});

test('a concentration takes one of the four legend sizes; everything else the smallest', () => {
  assert.equal(pinRadius(sample[0]), PIN_MIN);
  assert.equal(pinRadius(sample[2]), PIN_MIN, 'only concentrations are sized');
  assert.equal(pinRadius({ category: 'concentration', troops: null }), PIN_MIN, 'no figure reported');
  assert.equal(pinRadius({ category: 'concentration', troops: 999 }), 6.5);
  assert.equal(pinRadius({ category: 'concentration', troops: 1000 }), 9);
  assert.equal(pinRadius({ category: 'concentration', troops: 49999 }), 12.5);
  assert.equal(pinRadius({ category: 'concentration', troops: 50000 }), PIN_MAX);
  const radii = PIN_SIZES.map(s => s.r);
  assert.deepEqual([...radii].sort((a, b) => b - a), radii, 'sizes are listed largest first');
  assert.equal(new Set(radii).size, radii.length, 'no two classes share a size');
});

test('names fold for search: accents, case and punctuation do not matter', () => {
  assert.equal(foldText("Côte d'Ivoire"), 'cote d ivoire');
  assert.equal(foldText('  TÜRKIYE '), 'turkiye');
  assert.equal(foldText('Washington, D.C.'), 'washington d c');
  assert.equal(foldText('São Tomé'), 'sao tome');
  assert.equal(foldText(null), '');
});

test('overlapping pins merge into one cluster and distant ones stay apart', () => {
  const clusters = clusterPins([{ x: 100, y: 100, r: 7, index: 0 }, { x: 104, y: 101, r: 7, index: 1 }, { x: 300, y: 100, r: 7, index: 2 }]);
  assert.equal(clusters.length, 2);
  assert.deepEqual(clusters.find(c => c.members.length === 2).members.sort(), [0, 1]);
});

test('dates, windows, coordinates and scores read the way the page shows them', () => {
  assert.equal(formatDate('2026-12-08'), '8 Dec 2026');
  assert.equal(formatDate('2027-03'), 'Mar 2027');
  assert.equal(formatWindow('2027-03-01', '2027-05-25'), '1 Mar 2027 to 25 May 2027');
  assert.equal(formatWindow(null, '2027-11'), 'until Nov 2027');
  assert.equal(formatCoord(52.38, 17.85), '52°23′N 17°51′E');
  assert.equal(formatCoord(-33.9, -70.67), '33°54′S 70°40′W');
  assert.equal(formatCoord(9.9999, 0), '10°00′N 0°00′E');
  assert.equal(formatScore(null), 'No score');
  assert.equal(formatScore(3.84), '3.8');
  assert.equal(formatScore(59.8), '60');
});

test('the sweeps are put together newest first, without the reports no longer shown', () => {
  const e = (id, date) => ({ id, date });
  const lists = [[e('europe-02', '2026-12-01'), e('europe-01', '2026-12-20')], [e('270104-europe-01', '2027-01-03'), e('270104-africa-01', '2026-12-20')]];
  assert.deepEqual(mergeSweeps(lists, ['europe-02']).map(x => x.id), ['270104-europe-01', '270104-africa-01', 'europe-01']);
  assert.deepEqual(mergeSweeps([], []), []);
  assert.equal(mergeSweeps(lists).length, 4);
});
