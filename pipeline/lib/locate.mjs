// "Which region is at this longitude and latitude?" for the pipeline scripts.
// Reads the same world.json the page draws, so a point lands in the region a reader sees it in.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pointInPolygon } from '../../src/geo/math.js';

import { Refusal } from './reports.mjs';

const require = createRequire(import.meta.url);
// Loaded when first needed, so that a project copied without pipeline/node_modules says what is
// missing instead of failing before any command can speak.
let feature = null;
function topoFeature() {
  if (!feature) {
    try { ({ feature } = require('topojson-client')); }
    catch { throw new Refusal('pipeline/node_modules is missing or incomplete (topojson-client could not be loaded). Run "npm install" in the pipeline folder.'); }
  }
  return feature;
}

const CELL = 2; // degrees

export function makeLocator(worldPath) {
  const world = JSON.parse(fs.readFileSync(worldPath, 'utf8'));
  const features = topoFeature()(world, world.objects.regions).features;
  const shapes = features.map(f => f.geometry.coordinates);
  // The id each shape carries, in order: it must be the id of the same row of the region list.
  const ids = features.map(f => f.id ?? null);
  const grid = new Map();
  shapes.forEach((polys, index) => {
    for (const poly of polys) {
      let x0 = 180, x1 = -180, y0 = 90, y1 = -90;
      for (const [x, y] of poly[0]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      for (let cx = Math.floor((x0 + 180) / CELL); cx <= Math.floor((x1 + 180) / CELL); cx++) {
        for (let cy = Math.floor((y0 + 90) / CELL); cy <= Math.floor((y1 + 90) / CELL); cy++) {
          const key = cx * 1000 + cy;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push({ index, poly });
        }
      }
    }
  });

  // Index of the region containing the point, or -1.
  function regionAt(lng, lat) {
    const list = grid.get(Math.floor((lng + 180) / CELL) * 1000 + Math.floor((lat + 90) / CELL));
    if (!list) return -1;
    for (const { index, poly } of list) if (pointInPolygon(lng, lat, poly)) return index;
    return -1;
  }

  // The same, but a point just off a simplified coast still finds its region.
  function regionNear(lng, lat, reach = [0.08, 0.16, 0.3]) {
    let hit = regionAt(lng, lat);
    for (const step of reach) {
      if (hit >= 0) break;
      for (let k = 0; k < 8 && hit < 0; k++) {
        const a = (k * Math.PI) / 4;
        hit = regionAt(lng + (step * Math.cos(a)) / Math.max(0.2, Math.cos((lat * Math.PI) / 180)), lat + step * Math.sin(a));
      }
    }
    return hit;
  }

  // The nearest region around a point that passes a test, looking outward in rings.
  function regionNearWhere(lng, lat, accept, reach = [0.04, 0.08, 0.12]) {
    for (const step of reach) {
      for (let k = 0; k < 12; k++) {
        const a = (k * Math.PI) / 6;
        const hit = regionAt(lng + (step * Math.cos(a)) / Math.max(0.2, Math.cos((lat * Math.PI) / 180)), lat + step * Math.sin(a));
        if (hit >= 0 && accept(hit)) return hit;
      }
    }
    return -1;
  }

  // Throws when the shapes and a region list are not the same regions in the same order.
  function mustMatch(regions, what) {
    const at = regions.length === ids.length ? regions.findIndex((r, i) => r.id !== ids[i]) : 0;
    if (at >= 0) throw new Error(`world.json and ${what} are out of step (at row ${at}: "${ids[at]}" against "${regions[at]?.id}"). Rebuild the map data together: data:geo, data:stability, data:capitals.`);
  }

  return { count: shapes.length, ids, mustMatch, regionAt, regionNear, regionNearWhere };
}
