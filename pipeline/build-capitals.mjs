// Capital cities for the globe's labels.
//
// Source: Natural Earth populated places. Natural Earth's capital flags are a few years old and
// mix seats of government with former and ceremonial capitals, so the corrections below are
// applied on top. Each one is a fact a reader can check.
//
// Usage: node pipeline/build-capitals.mjs <places.geojson> <workDir> <dataDir>
// Reads  <workDir>/countries.base.json
// Writes <dataDir>/capitals.json

import fs from 'node:fs';

const [placesPath, workDir, dataDir] = process.argv.slice(2);
if (!placesPath || !workDir || !dataDir) {
  console.error('usage: node build-capitals.mjs <places.geojson> <workDir> <dataDir>');
  process.exit(1);
}

const places = JSON.parse(fs.readFileSync(placesPath, 'utf8')).features.map(f => f.properties);
const countries = new Set(JSON.parse(fs.readFileSync(workDir + '/countries.base.json', 'utf8')).map(c => c.code));

// Natural Earth place codes that differ from its own country codes.
const COUNTRY_CODE = { SSD: 'SDS' };

// Renamed capitals, and names Natural Earth gives in the local language or after the district.
const RENAME = { 'Nur-Sultan': 'Astana', 'Washington,  D.C.': 'Washington, D.C.', 'Agana': 'Hagåtña', 'Hargeysa': 'Hargeisa', 'København': 'Copenhagen', 'Andorra': 'Andorra la Vella', 'Melekeok': 'Ngerulmud' };

// Flagged as capitals by Natural Earth but not capitals today.
const NOT_A_CAPITAL = new Set(['Baguio', 'Kyoto', 'Lagos', 'Yangon', 'Tel Aviv', 'Johannesburg']);

// name -> role. "main" marks the city labelled first for its country.
const ROLE = {
  'Amsterdam': { main: true, role: 'Capital' },
  'The Hague': { role: 'Seat of government' },
  'Sucre': { main: true, role: 'Constitutional capital' },
  'La Paz': { role: 'Seat of government' },
  'Pretoria': { main: true, role: 'Executive capital' },
  'Cape Town': { role: 'Legislative capital' },
  'Bloemfontein': { role: 'Judicial capital' },
  'Dodoma': { main: true, role: 'Capital' },
  'Dar es Salaam': { role: 'Former capital, largest city' },
  'Porto-Novo': { main: true, role: 'Capital' },
  'Cotonou': { role: 'Seat of government' },
  'Sri Jayawardenepura Kotte': { main: true, role: 'Legislative capital' },
  'Colombo': { role: 'Executive and judicial capital' },
  'Kuala Lumpur': { main: true, role: 'Capital' },
  'Putrajaya': { role: 'Administrative centre' },
  'Santiago': { main: true, role: 'Capital' },
  'Valparaíso': { role: 'Legislative capital' },
  'Yamoussoukro': { main: true, role: 'Capital' },
  'Abidjan': { role: 'Administrative centre' },
  'Mbabane': { main: true, role: 'Administrative capital' },
  'Lobamba': { role: 'Royal and legislative capital' },
  'Bujumbura': { role: 'Economic capital' },
  'Jerusalem': { main: true, role: 'Declared capital; status disputed' },
  'Ramallah': { main: true, role: 'Administrative centre' },
  'Hargeisa': { main: true, role: 'De facto capital of Somaliland' },
  'Malabo': { role: 'Former capital, largest city' },
  'Bir Lehlou': { role: 'Former temporary capital declared by the Sahrawi Republic' },
};

// Laayoune is listed under Morocco; it is the claimed capital of Western Sahara.
const MOVE_TO = { 'Laayoune': { country: 'SAH', role: 'Claimed capital; territory disputed', main: true } };

// Territories whose seat Natural Earth lists as a "region capital".
const TERRITORY_SEATS = new Set(['Mariehamn', 'Ramallah', 'George Town', 'Grand Turk', 'Douglas', 'Willemstad', 'Oranjestad', 'Nouméa', 'Agana', 'Macau', 'Pago Pago', 'Papeete', 'Nuuk', 'Stanley', 'Hamilton', 'Hong Kong']);

// Capitals Natural Earth does not flag at all.
const ADDED = [
  // Burundi moved its political capital from Bujumbura to Gitega in 2019.
  { name: 'Gitega', country: 'BDI', lat: -3.4264, lng: 29.9306, role: 'Political capital', main: true, rank: 4, population: 135000 },
  // Nauru has no official capital; government offices are in Yaren district.
  { name: 'Yaren', country: 'NRU', lat: -0.5477, lng: 166.9209, role: 'De facto capital', main: true, rank: 6, population: 1000 },
  // Equatorial Guinea moved its capital from Malabo, on Bioko island, to Ciudad de la Paz on the
  // mainland by decree in January 2026.
  { name: 'Ciudad de la Paz', country: 'GNQ', lat: 1.589, lng: 10.823, role: 'Capital', main: true, rank: 4, population: null },
];

const out = [];
for (const p of places) {
  const isCapital = p.featurecla === 'Admin-0 capital' || p.featurecla === 'Admin-0 capital alt';
  const isSeat = p.featurecla === 'Admin-0 region capital' && TERRITORY_SEATS.has(p.name);
  if (!isCapital && !isSeat) continue;
  if (NOT_A_CAPITAL.has(p.name)) continue;
  const name = RENAME[p.name] || p.name;
  let country = COUNTRY_CODE[p.adm0_a3] || p.adm0_a3;
  let role = ROLE[name]?.role || (isSeat ? 'Territorial capital' : 'Capital');
  let main = ROLE[name] ? !!ROLE[name].main : p.featurecla !== 'Admin-0 capital alt';
  if (MOVE_TO[p.name]) ({ country, role, main } = MOVE_TO[p.name]);
  if (!countries.has(country)) { console.log('  skipped, country not on the map:', name, country); continue; }
  out.push({ name, country, lat: +p.latitude.toFixed(4), lng: +p.longitude.toFixed(4), role, main, rank: p.scalerank, population: p.pop_max || null });
}
for (const a of ADDED) if (countries.has(a.country)) out.push(a);

// A country keeps exactly one main capital.
const mains = new Map();
for (const c of out) if (c.main) mains.set(c.country, (mains.get(c.country) || 0) + 1);
for (const [code, n] of mains) if (n > 1) console.log('  more than one main capital:', code, out.filter(c => c.country === code && c.main).map(c => c.name).join(', '));
const withCapital = new Set(out.map(c => c.country));
console.log('countries on the map without a capital point:', [...countries].filter(c => !withCapital.has(c)).sort().join(' '));

out.sort((a, b) => a.country.localeCompare(b.country) || Number(b.main) - Number(a.main) || a.name.localeCompare(b.name));
fs.writeFileSync(dataDir + '/capitals.json', '[\n' + out.map(c => JSON.stringify(c)).join(',\n') + '\n]\n');
console.log('capitals written:', out.length, '(main:', out.filter(c => c.main).length + ')');
