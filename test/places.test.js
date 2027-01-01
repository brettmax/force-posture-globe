// The search box and the country filter: what a typed name is taken to mean.
//
// The rules are tested on a small made-up set of places, so that a new capital in the data
// cannot change what a rule is asked. Two tests at the end run over the real data.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makePlaceIndex } from '../src/model/places.js';
import { foldText } from '../src/ui/format.js';

// The lookup the page builds: territories share their sovereign's code, and the state wins.
function isoIndex(countries) {
  const byIso = new Map();
  for (const c of countries) if (c.iso3 && (!byIso.has(c.iso3) || c.status === 'state')) byIso.set(c.iso3, c);
  return byIso;
}

const country = (code, name, iso3 = code, status = 'state') => ({ code, name, iso3, status });
const COUNTRIES = [
  country('ATC', 'Ashmore and Cartier Islands', 'AUS', 'territory'), country('AUS', 'Australia'),
  country('DEU', 'Germany'), country('BIH', 'Bosnia and Herzegovina'), country('GBR', 'United Kingdom'), country('UKR', 'Ukraine'),
  country('USA', 'United States'), country('ASM', 'American Samoa'), country('MUS', 'Mauritius'), country('OMN', 'Oman'),
  country('PAN', 'Panama'), country('COD', 'Democratic Republic of the Congo'), country('COG', 'Republic of the Congo'),
  country('CIV', "Côte d'Ivoire"), country('TUR', 'Türkiye'), country('TCD', 'Chad'), country('LUX', 'Luxembourg'),
  country('NER', 'Niger'), country('NGA', 'Nigeria'), country('MMR', 'Myanmar'),
];
const capital = (name, code, lng = 0, lat = 0) => ({ name, country: code, lng, lat });
const CAPITALS = [
  capital('Canberra', 'AUS'), capital('Berlin', 'DEU', 13.4, 52.5), capital('Sarajevo', 'BIH'), capital('London', 'GBR'), capital('Kyiv', 'UKR'),
  capital('Washington, D.C.', 'USA'), capital('Port Louis', 'MUS'), capital('Muscat', 'OMN'), capital('Panama City', 'PAN'),
  capital('Kinshasa', 'COD'), capital('Brazzaville', 'COG'), capital('Yamoussoukro', 'CIV'), capital('Ankara', 'TUR'),
  capital("N'Djamena", 'TCD'), capital('Luxembourg', 'LUX'), capital('Niamey', 'NER'), capital('Abuja', 'NGA'), capital('Naypyidaw', 'MMR'),
];
const places = makePlaceIndex(COUNTRIES, CAPITALS, isoIndex(COUNTRIES));
const label = (text, guess) => places.find(text, guess).place?.label ?? null;

test('a whole name is found without Enter, however it is spelled out', () => {
  assert.equal(label('Germany'), 'Germany');
  assert.equal(label('  côte d’ivoire '), "Côte d'Ivoire");
  assert.equal(label('cote divoire'), "Côte d'Ivoire");
  assert.equal(label('ndjamena'), "N'Djamena, Chad");
  assert.equal(label('Turkey'), 'Türkiye');
  assert.equal(label('America'), 'United States');
  assert.equal(label('Kiev'), 'Kyiv, Ukraine');
  assert.equal(label('Sarajevo, Bosnia and Herzegovina'), 'Sarajevo, Bosnia and Herzegovina');
  // A country that shares its name with its capital is the country; the list label is the city.
  assert.equal(label('Luxembourg'), 'Luxembourg');
  assert.equal(label('Luxembourg, Luxembourg'), 'Luxembourg, Luxembourg');
  assert.equal(places.find('Berlin').place.lat, 52.5);
});

test('a code or a short name counts as whole only when typed in capitals', () => {
  assert.equal(label('MUS'), 'Mauritius');
  assert.equal(label('UK'), 'United Kingdom');
  assert.equal(label('U.S.'), 'United States');
  // A territory shares its sovereign's code: the code means the state.
  assert.equal(label('AUS'), 'Australia');
  // A phone keyboard capitalises the first letter: "Uk" on the way to Ukraine is still half-typed.
  for (const text of ['mus', 'Mus', 'uk', 'Uk', 'us', 'Us', 'usa', 'Usa', 'uae', 'drc', 'Aus', 'aus']) assert.equal(label(text, false), null, text);
  assert.equal(label('USA'), 'United States');
  assert.equal(label('usa', true), 'United States');
});

test('half-typed text is not acted on until Enter is pressed', () => {
  for (const text of ['Germ', 'Bosnia', 'Berl', 'Kyiv, Ukr', 'Kinsh', 'nige', '']) assert.equal(label(text, false), null, JSON.stringify(text));
});

test('on Enter the start of a name is enough when it can only mean one place', () => {
  assert.equal(label('Germ', true), 'Germany');
  assert.equal(label('Bosnia', true), 'Bosnia and Herzegovina');
  assert.equal(label('herzegovina', true), 'Bosnia and Herzegovina');
  assert.equal(label('Berl', true), 'Berlin, Germany');
  assert.equal(label('Kyiv, Ukr', true), 'Kyiv, Ukraine');
  // The letters of a country code do not outrank a name that starts with them...
  assert.equal(label('mus', true), 'Muscat, Oman');
  // ...and a code in small letters is the last thing tried.
  assert.equal(label('deu', true), 'Germany');
  // A short name sent with Enter is taken as that name, although Ukraine begins the same way.
  assert.equal(label('uk', true), 'United Kingdom');
  assert.equal(label('u.s.', true), 'United States');
  // Another name for a country is searched too.
  assert.equal(label('ivory', true), "Côte d'Ivoire");
});

test('a country and its own capital are one place, unless only another name for the country matched', () => {
  // "Pana" starts Panama and Panama City: the country.
  assert.equal(label('Pana', true), 'Panama');
  // "Kinsh" starts Kinshasa, and the country only through its other name "Congo Kinshasa": the city.
  assert.equal(label('Kinsh', true), 'Kinshasa, Democratic Republic of the Congo');
  assert.equal(label('Brazza', true), 'Brazzaville, Republic of the Congo');
});

test('text that could mean several places, or none, says how many', () => {
  assert.deepEqual(places.find('nige', true), { count: 2 });
  assert.equal(places.find('congo', true).count, 2);
  assert.deepEqual(places.find('zzzz', true), { count: 0 });
  assert.deepEqual(places.find('   ', true), { count: 0 });
});

test('the country filter answers to other names and to a code, from the start of a word', () => {
  const shown = text => COUNTRIES.filter(c => places.matchesCountry(c, foldText(text))).map(c => c.name);
  assert.deepEqual(shown('turkey'), ['Türkiye']);
  assert.deepEqual(shown('ivory'), ["Côte d'Ivoire"]);
  assert.deepEqual(shown('cote'), ["Côte d'Ivoire"]);
  assert.deepEqual(shown('uk'), ['United Kingdom', 'Ukraine']);
  assert.deepEqual(shown('deu'), ['Germany']);
  // Inside the country's own name any part matches; another name only from the start of a word.
  assert.deepEqual(shown('erman'), ['Germany']);
  assert.deepEqual(shown('bur'), ['Myanmar']);
  assert.deepEqual(shown('urm'), []);
  assert.equal(shown('').length, COUNTRIES.length);
});

test('the list offers every country and every capital once, in order', () => {
  assert.equal(places.labels.length, COUNTRIES.length + CAPITALS.length);
  assert.deepEqual(places.labels, [...places.labels].sort((a, b) => a.localeCompare(b)));
  assert.ok(places.labels.includes('Germany') && places.labels.includes('Berlin, Germany') && places.labels.includes('Luxembourg, Luxembourg'));
});

// --- the real data -----------------------------------------------------------------------------------

const read = name => JSON.parse(fs.readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));
const countries = read('countries'), capitals = read('capitals');
const real = makePlaceIndex(countries, capitals, isoIndex(countries));

test('in the real data, every name the list offers leads to its own place', () => {
  for (const c of countries) assert.equal(real.find(c.name).place?.country, c.code, c.name);
  for (const text of real.labels) assert.equal(real.find(text).place?.label, text, text);
});

test('in the real data, a country can be reached before its name is typed out, unless another place shares all of it', () => {
  // The fault this guards against: every country sharing the start of its name with its own
  // capital's list label, so that no unfinished country name ever resolved.
  const others = [...countries.map(c => c.name), ...capitals.map(k => k.name)];
  let reached = 0;
  for (const c of countries) {
    const name = foldText(c.name);
    if (name.length <= 3) continue;
    let ok = false;
    for (let n = 3; n < name.length && !ok; n++) ok = real.find(name.slice(0, n), true).place?.country === c.code;
    if (ok) { reached++; continue; }
    // What is left must be a name that another place's name shares up to its last letter
    // (Niger in Nigeria, Spain in Port of Spain): there the whole name has to be typed.
    const start = name.slice(0, -1);
    const sharer = others.find(other => other !== c.name && (foldText(other).startsWith(start) || foldText(other).includes(' ' + start)));
    assert.ok(sharer, `${c.name} cannot be reached from an unfinished name, and no other place explains it`);
  }
  // Most countries are reached; were the fault back, hardly any would be.
  assert.ok(reached > countries.length * 0.8, `only ${reached} of ${countries.length} countries can be reached from an unfinished name`);
});
