// Region boundaries for the globe.
//
// Reads Natural Earth admin-1 (states and provinces) and admin-0 (countries) GeoJSON and writes
//   <dataDir>/world.json            TopoJSON with one geometry per region
//   <workDir>/regions.base.json     region attributes, in the same order as the geometries
//   <workDir>/countries.base.json   country attributes
//
// Usage: node pipeline/build-geo.mjs <admin1.geojson> <admin0.geojson> <dataDir> <workDir> [simplifyKm2] [--places=<places.geojson>]

import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { topology } = require('topojson-server');
const { presimplify, simplify, filter: pruneTopology } = require('topojson-simplify');
const { feature, mergeArcs, quantize, neighbors } = require('topojson-client');

const flags = process.argv.slice(2).filter(a => a.startsWith('--'));
const [admin1Path, admin0Path, dataDir, workDir, simplifyArg] = process.argv.slice(2).filter(a => !a.startsWith('--'));
// Optional: --places=<populated places GeoJSON>. An island that holds a national capital is
// kept however small it is.
const placesPath = (flags.find(f => f.startsWith('--places=')) || '').slice('--places='.length);
if (!admin1Path || !admin0Path || !dataDir || !workDir) {
  console.error('usage: node build-geo.mjs <admin1.geojson> <admin0.geojson> <dataDir> <workDir> [simplifyKm2]');
  process.exit(1);
}

// A point is dropped when the triangle it forms with its neighbours is smaller than this.
const SIMPLIFY_KM2 = simplifyArg ? Number(simplifyArg) : 6;
// Islands and lakes smaller than this are dropped, unless the island is all a unit has.
const MIN_RING_KM2 = 45;
// Output grid: 250,000 steps across 360 degrees is about 160 m at the equator.
const OUTPUT_QUANTIZATION = 2.5e5;

const KM2_PER_DEG2 = 111.195 ** 2;
const RAD = Math.PI / 180;

// --- which country a unit belongs to ------------------------------------------------------

// Tiny special units Natural Earth keeps apart, folded into the state that holds or hosts them.
const FOLD_INTO = { KAB: 'KAZ', USG: 'CUB', ESB: 'GBR', WSB: 'GBR', GIB: 'GBR', UMI: 'USA', CSI: 'AUS', CLP: 'FRA' };
// Disputed reefs with no agreed sovereign and no visible area at globe scale.
const DROPPED = new Set(['PGA']);
// Natural Earth draws Crimea and Sevastopol under Russia (de facto control). Their ISO 3166-2
// codes are Ukrainian and UN General Assembly resolution 68/262 affirms them as part of Ukraine.
const UKRAINE_ISO_3166_2 = new Set(['UA-43', 'UA-40']);

function countryOf(p) {
  if (UKRAINE_ISO_3166_2.has(p.iso_3166_2)) return 'UKR';
  return FOLD_INTO[p.adm0_a3] || p.adm0_a3;
}

const UNIT_NAME_NOTE = {
  USG: 'Guantanamo Bay Naval Base (US-leased)',
  ESB: 'Dhekelia (UK base area)',
  WSB: 'Akrotiri (UK base area)',
  KAB: 'Baikonur (Russian-leased)',
};

// Countries where Natural Earth's units are districts or municipalities and its "region" field
// names the larger division people know. Those are merged into that division.
const MERGE_BY_REGION = new Set(['GBR', 'SVN', 'LVA', 'PHL', 'UGA', 'ITA', 'FRA', 'ESP', 'AZE', 'MLT', 'HUN', 'IRL', 'GIN', 'BFA', 'MKD']);

// Names Natural Earth still carries from before a rename, and ones that read ambiguously.
// Each one was checked against where the unit lies on the map.
const REGION_RENAME = {
  'PHL:Autonomous Region in Muslim Mindanao (ARMM)': 'Bangsamoro (BARMM)',
  'PHL:Dinagat Islands (Region XIII)': 'Caraga (Region XIII)',
  'SDN-5858': 'West Darfur',
  'MLI-2794': 'Sikasso',
  'RUS-2399': 'Altai Krai',
  'KAZ-4830': 'Astana',
  'AFG-1769': 'Panjshir',
  'AFG-1753': 'Daykundi',
  'YEM-3498': 'Sanaa City',
  // A city and the province around it that share one name.
  'ARG-5493': 'Buenos Aires City', 'ARG-1295': 'Buenos Aires Province',
  'BGR-2243': 'Sofia City', 'BGR-2244': 'Sofia Province',
  'MOZ-5854': 'Maputo City', 'MOZ-1927': 'Maputo Province',
  'UZB-4828': 'Tashkent City', 'UZB-372': 'Tashkent Region',
  'BMU-5134': 'City of Hamilton', 'BMU-5137': 'Hamilton Parish',
  'MUS-5190': 'Port Louis (city)', 'MUS-5189': 'Port Louis District',
  // Two units given one English name, told apart by Natural Earth's other name fields.
  'MWI-1194': 'Karonga',
  'SYC-5210': "Grand'Anse Mahé",
  'TTO-50': 'Eastern Tobago', 'TTO-5090': 'Western Tobago',
  // Two provinces of Ecuador carry each other's name: Ambato lies in the first, Tena in the second.
  'ECU-1289': 'Tungurahua', 'ECU-1290': 'Napo',
  // One of Moldova's two "Rezina" is the district across the river, around the town of Rîbnița.
  'MDA-1645': 'Rîbnița', 'MDA-1650': 'Tiraspol and Bender', 'MDA-1628': 'Dubăsari',
  // Wales' two divisions carry each other's name in Natural Earth's region field: Cardiff,
  // Newport and Wrexham lie in the first, Swansea, Carmarthen and Bangor in the second.
  'GBR:West Wales and the Valleys': 'East Wales', 'GBR:East Wales': 'West Wales and the Valleys',
  // Scotland's divisions read like England's without the country's name.
  'GBR:Eastern': 'Eastern Scotland', 'GBR:North Eastern': 'North Eastern Scotland', 'GBR:South Western': 'South Western Scotland',
  // Units shown under the name of a wider area, a neighbour or a fragment. Each was checked
  // against a town inside it and against Natural Earth's GeoNames field.
  'VNM-497': 'Đồng Nai', 'VNM-451': 'Bắc Kạn', 'VNM-461': 'Hưng Yên',
  'KOS-5902': 'Pristina', 'KOS-5908': 'Prizren', 'KOS-5907': 'Kamenica',
  'LBY-2986': 'Derna', 'LBY-2882': 'Nalut', 'LBY-2976': 'Jabal al Gharbi', 'LBY-2983': 'Al Wahat',
  'KHM-1787': 'Kampong Speu', 'PAN-1958': 'Bocas del Toro', 'SYR-5261': 'UNDOF zone', 'NPL-1134': 'Kosi',
  'BRA-599': 'Distrito Federal', 'DNK-3419': 'Capital Region', 'HKG-5155': 'Eastern',
};
// The kind shown beside a name, where Natural Earth's does not fit the unit.
const KIND_OF = { 'ARG-1295': 'Province', 'MUS-5189': 'District', 'VNM-497': 'Province', 'VNM-451': 'Province', 'VNM-461': 'Province', 'NPL-1134': 'Zone', 'MDA-1650': 'District' };
const KIND_IN = { MDG: 'Region' };

// Countries whose English names in Natural Earth are wrong for the shapes they sit on.
// Madagascar's 22 regions carry the names of the six old provinces in name_en, so four of them
// read "Antananarivo"; the local name field has the regions' own names. Guyana's ten names are
// shuffled in name and name_en; the GeoNames field matches where each shape lies (each was
// checked against the region's position). Eritrea is the same case: Asmara lies in the shape
// named Anseba, Keren in Northern Red Sea, Massawa in Debub and Mendefera in Maekel.
const NAME_FROM = {
  MDG: p => p.name || null,
  GUY: p => String(p.gn_name || '').replace(/ Region$/, '') || null,
  ERI: p => String(p.gn_name || '').replace(/ Region$/, '') || null,
};

// Natural Earth sometimes lists alternates for a unit's type ("Voivodeship|Province") or
// misspells one. The first alternate is shown.
const KIND_FIX = { 'Captial District': 'Capital District', 'Governarate': 'Governorate' };
function cleanKind(type) {
  if (!type) return null;
  const first = type.split('|')[0].trim();
  return KIND_FIX[first] || first || null;
}

// --- geometry helpers ---------------------------------------------------------------------

function triangleKm2([a, b, c]) {
  const planar = Math.abs((a[0] - c[0]) * (b[1] - a[1]) - (a[0] - b[0]) * (c[1] - a[1])) / 2;
  return planar * Math.cos(((a[1] + b[1] + c[1]) / 3) * RAD) * KM2_PER_DEG2;
}

function ringKm2(ring) {
  let twice = 0;
  let latSum = 0;
  for (let i = 0, n = ring.length - 1; i < n; i++) {
    twice += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    latSum += ring[i][1];
  }
  const meanLat = latSum / Math.max(1, ring.length - 1);
  return (Math.abs(twice) / 2) * Math.cos(meanLat * RAD) * KM2_PER_DEG2;
}

const polygonsOf = g => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates);
const ringsOfArcs = g => (g.type === 'Polygon' ? g.arcs : g.arcs.flat());

// Simplification must never flatten a ring to a line: promote its heaviest points until at
// least four stay. Arc end points always stay, so a ring of n arcs keeps (kept - n) points.
function protectRings(pre, minWeight) {
  let promoted = 0;
  for (const geom of pre.objects.units.geometries) {
    if (!geom.arcs) continue;
    for (const ring of ringsOfArcs(geom)) {
      const arcs = ring.map(i => pre.arcs[i < 0 ? ~i : i]);
      let kept = -arcs.length;
      const spare = [];
      for (const arc of arcs) for (const pt of arc) (pt[2] >= minWeight ? kept++ : spare.push(pt));
      if (kept >= 4 || !spare.length) continue;
      spare.sort((a, b) => b[2] - a[2]);
      for (let i = 0; i < spare.length && kept < 4; i++, kept++, promoted++) spare[i][2] = Infinity;
    }
  }
  return promoted;
}

// --- load ---------------------------------------------------------------------------------

const admin1 = JSON.parse(fs.readFileSync(admin1Path, 'utf8'));
const admin0 = JSON.parse(fs.readFileSync(admin0Path, 'utf8'));

const units = [];
for (const f of admin1.features) {
  const p = f.properties;
  if (!f.geometry || DROPPED.has(p.adm0_a3)) continue;
  const country = countryOf(p);
  units.push({
    type: 'Feature',
    geometry: f.geometry,
    properties: {
      country,
      code: p.adm1_code,
      name: UNIT_NAME_NOTE[p.adm0_a3] || (country === 'MEX' && p.type_en === 'Federal District' ? 'Mexico City' : (NAME_FROM[p.adm0_a3] && NAME_FROM[p.adm0_a3](p)) || p.name_en || p.name || null),
      kind: cleanKind(p.type_en),
      merges: country === p.adm0_a3 && MERGE_BY_REGION.has(country),
      mergedName: country === p.adm0_a3 && MERGE_BY_REGION.has(country) && p.region ? p.region : null,
    },
  });
}
console.log('units read:', units.length);

// --- simplify with shared borders ------------------------------------------------------------

let topo = topology({ units: { type: 'FeatureCollection', features: units } }, 1e6);
const pointsBefore = topo.arcs.reduce((n, a) => n + a.length, 0);
const pre = presimplify(topo, triangleKm2);
const promoted = protectRings(pre, SIMPLIFY_KM2);
topo = simplify(pre, SIMPLIFY_KM2);
const pointsAfter = topo.arcs.reduce((n, a) => n + a.length, 0);
console.log(`simplify at ${SIMPLIFY_KM2} km2: ${pointsBefore} -> ${pointsAfter} points (${promoted} promoted to keep rings open)`);

// --- drop specks ----------------------------------------------------------------------------

const capitalPoints = placesPath
  ? JSON.parse(fs.readFileSync(placesPath, 'utf8')).features.filter(f => /^Admin-0 capital/.test(f.properties.featurecla)).map(f => [f.properties.longitude, f.properties.latitude])
  : [];
// Is a national capital on or beside this ring? Atolls are thin, so the test is the ring's
// bounding box with a quarter-degree margin.
function holdsCapital(ring) {
  let x0 = 180, x1 = -180, y0 = 90, y1 = -90;
  for (const [x, y] of ring) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return capitalPoints.some(([x, y]) => x >= x0 - 0.25 && x <= x1 + 0.25 && y >= y0 - 0.25 && y <= y1 + 0.25);
}
let keptForCapital = 0;

const simplified = feature(topo, topo.objects.units).features;
let droppedRings = 0;
let emptyUnits = 0;
const kept = [];
for (const f of simplified) {
  if (!f.geometry) { emptyUnits++; continue; }
  const polys = polygonsOf(f.geometry)
    .map(rings => ({ rings, area: rings[0].length >= 4 ? ringKm2(rings[0]) : 0 }))
    .filter(p => p.area > 0);
  if (!polys.length) { emptyUnits++; continue; }
  const largest = Math.max(...polys.map(p => p.area));
  const out = [];
  for (const p of polys) {
    if (p.area < MIN_RING_KM2 && p.area < largest) {
      if (!holdsCapital(p.rings[0])) { droppedRings++; continue; }
      keptForCapital++;
    }
    const holes = p.rings.slice(1).filter(h => h.length >= 4 && ringKm2(h) >= MIN_RING_KM2);
    droppedRings += p.rings.length - 1 - holes.length;
    out.push([p.rings[0], ...holes]);
  }
  kept.push({ type: 'Feature', properties: f.properties, geometry: { type: 'MultiPolygon', coordinates: out } });
}
console.log(`specks dropped: ${droppedRings} rings (${keptForCapital} small islands kept because a capital is on them); units with no area left: ${emptyUnits}`);

// --- rebuild the topology and merge units into regions -------------------------------------------

topo = topology({ units: { type: 'FeatureCollection', features: kept } }, OUTPUT_QUANTIZATION);

// A unit of a merged country with no division named takes the division most of its neighbours have.
const unitGeoms = topo.objects.units.geometries;
const adjacency = neighbors(unitGeoms);
for (let pass = 0, changed = true; changed && pass < 6; pass++) {
  changed = false;
  unitGeoms.forEach((g, i) => {
    const p = g.properties;
    if (!p.merges || p.mergedName) return;
    const votes = new Map();
    for (const j of adjacency[i]) {
      const q = unitGeoms[j].properties;
      if (q.country === p.country && q.mergedName) votes.set(q.mergedName, (votes.get(q.mergedName) || 0) + 1);
    }
    const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best) { p.mergedName = best[0]; changed = true; }
  });
}

const byKey = new Map();
for (const g of unitGeoms) {
  if (!g.arcs || !g.arcs.length) continue;
  const k = g.properties.mergedName ? g.properties.country + ':' + g.properties.mergedName : g.properties.code;
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(g);
}

const regionGeometries = [];
const regions = [];
for (const [key, geoms] of byKey) {
  const first = geoms[0].properties;
  const merged = mergeArcs(topo, geoms);
  if (!merged.arcs.length) continue;
  // Each shape carries the id of its row in the region list. The two files are matched by
  // position, and this is how a reader of both can tell when they are out of step.
  regionGeometries.push({ type: 'MultiPolygon', id: key, arcs: merged.arcs });
  regions.push({
    id: key,
    name: REGION_RENAME[key] || first.mergedName || first.name || null,
    country: first.country,
    kind: KIND_OF[key] || (first.mergedName ? 'Region' : KIND_IN[first.country] || first.kind),
    units: geoms.length,
  });
}

// Order by country then name so the files read sensibly; geometry order follows.
const order = regions.map((r, i) => i).sort((a, b) =>
  regions[a].country.localeCompare(regions[b].country) || String(regions[a].name).localeCompare(String(regions[b].name)));
let world = {
  type: 'Topology',
  transform: topo.transform,
  objects: { regions: { type: 'GeometryCollection', geometries: order.map(i => regionGeometries[i]) } },
  arcs: topo.arcs,
};
world = pruneTopology(world);           // drops the arcs that merging made interior
if (!world.transform) world = quantize(world, OUTPUT_QUANTIZATION);
const regionsOut = order.map(i => regions[i]);
const finalPoints = world.arcs.reduce((n, a) => n + a.length, 0);
console.log(`regions: ${regionsOut.length}; arcs: ${world.arcs.length}; points: ${finalPoints}`);

// --- country attributes ------------------------------------------------------------------------

const SOVEREIGN_MAIN = { GB1: 'GBR', FR1: 'FRA', US1: 'USA', NZ1: 'NZL', AU1: 'AUS', FI1: 'FIN', DN1: 'DNK', NL1: 'NLD', CH1: 'CHN', IS1: 'ISR', KA1: 'KAZ', CU1: 'CUB' };
const NAME_FIX = { 'Turkey': 'Türkiye', 'Macao': 'Macau', 'Falkland Islands / Malvinas': 'Falkland Islands', 'Republic of Cabo Verde': 'Cabo Verde', 'Brunei Darussalam': 'Brunei', 'Russian Federation': 'Russia', 'Lao PDR': 'Laos', 'Dem. Rep. Korea': 'North Korea', 'Republic of Korea': 'South Korea', 'Kingdom of eSwatini': 'Eswatini', 'The Gambia': 'Gambia', 'Republic of the Congo': 'Republic of the Congo', 'Siachen Glacier': 'Siachen Glacier (disputed)' };
const a0 = new Map(admin0.features.map(f => [f.properties.ADM0_A3, f.properties]));
const used = new Set(regionsOut.map(r => r.country));
// How the country file describes an entry. Natural Earth's own TYPE field mixes several ideas
// (it calls Israel "Disputed" and Hong Kong a "Country"), so the status is worked out here.
const LIMITED_RECOGNITION = new Set(['CYN', 'SOL', 'TWN']); // self-governing; few or no states recognise them
const PARTIAL_RECOGNITION = new Set(['KOS', 'PSX']);        // recognised as states by many countries, not all
const UNDETERMINED = new Set(['SAH', 'KAS', 'ATA']);
const CONTESTED = new Set(['FLK', 'IOT']);                  // territories another state also claims
const NO_SOVEREIGN_SHOWN = new Set(['PSX']);
function statusOf(code, sovereign) {
  if (UNDETERMINED.has(code)) return 'undetermined';
  if (LIMITED_RECOGNITION.has(code)) return 'limited';
  if (PARTIAL_RECOGNITION.has(code)) return 'partial';
  return sovereign ? 'territory' : 'state';
}

const countries = [];
for (const code of [...used].sort()) {
  const p = a0.get(code);
  if (!p) { console.log('  no admin-0 record for', code); continue; }
  const sovereignCode = SOVEREIGN_MAIN[p.SOV_A3] || p.SOV_A3;
  const sovereign = sovereignCode !== code && a0.has(sovereignCode) && !NO_SOVEREIGN_SHOWN.has(code) ? sovereignCode : null;
  const iso3 = code === 'KOS' ? 'XKX' : (p.ISO_A3_EH && p.ISO_A3_EH !== '-99' ? p.ISO_A3_EH : null);
  countries.push({
    code,
    iso3,
    name: NAME_FIX[p.NAME_LONG] || p.NAME_LONG,
    status: statusOf(code, sovereign),
    contested: CONTESTED.has(code) || undefined,
    sovereign,
    continent: p.CONTINENT,
    subregion: p.SUBREGION,
    lat: +p.LABEL_Y.toFixed(3),
    lng: +p.LABEL_X.toFixed(3),
    population: p.POP_EST || null,
    labelRank: p.LABELRANK,
  });
}

// --- write ---------------------------------------------------------------------------------------

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
const lines = [];
lines.push('{"type":"Topology","transform":' + JSON.stringify(world.transform) + ',"objects":{"regions":{"type":"GeometryCollection","geometries":[');
lines.push(world.objects.regions.geometries.map(g => JSON.stringify({ type: g.type, id: g.id, arcs: g.arcs })).join(',\n'));
lines.push(']}},"arcs":[');
lines.push(world.arcs.map(a => JSON.stringify(a)).join(',\n'));
lines.push(']}');
fs.writeFileSync(dataDir + '/world.json', lines.join('\n') + '\n');
fs.writeFileSync(workDir + '/regions.base.json', '[\n' + regionsOut.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
fs.writeFileSync(workDir + '/countries.base.json', '[\n' + countries.map(c => JSON.stringify(c)).join(',\n') + '\n]\n');
console.log('world.json:', (fs.statSync(dataDir + '/world.json').size / 1024).toFixed(0), 'KB;', 'countries:', countries.length);
