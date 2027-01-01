// Builds everything about the world that does not change while the page is open:
// the triangles that fill every region, the border lines, and a way to ask "which region is
// at this longitude and latitude?".

import { THREE, earcut, topojson } from '../vendor.js';
import { SphereMeshBuilder } from '../geo/tessellate.js';
import { lngLatToVec, segmentsOfPath, pointInPolygon, angleBetween, DEG, RAD } from '../geo/math.js';

// Longest straight piece allowed anywhere on the globe, as a distance on the unit sphere
// (about two degrees of arc). Shorter means rounder and heavier.
export const MAX_CHORD = 0.035;

const CELL = 2; // degrees; size of the lookup grid's squares

export function buildWorld(topology, regions) {
  const object = topology.objects.regions;
  const geoms = object.geometries;
  // The two files are matched row for row; each shape carries its row's id to prove it.
  if (geoms.length !== regions.length || geoms.some((g, i) => g.id !== regions[i].id)) {
    const mismatch = new Error('The boundary file and the region list do not match.');
    mismatch.name = 'MapMismatch'; // told apart from a missing library where it is caught
    throw mismatch;
  }
  const features = topojson.feature(topology, object).features;

  // --- fills ---
  const builder = new SphereMeshBuilder(earcut, MAX_CHORD);
  const vertexRange = new Array(regions.length);
  const shapes = new Array(regions.length);
  features.forEach((f, i) => {
    const polys = !f.geometry ? [] : f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    shapes[i] = polys;
    const start = builder.vertexCount;
    for (const poly of polys) builder.addPolygon(poly);
    vertexRange[i] = [start, builder.vertexCount];
  });
  const fill = new THREE.BufferGeometry();
  fill.setAttribute('position', new THREE.Float32BufferAttribute(builder.positions, 3));
  fill.setIndex(new THREE.Uint32BufferAttribute(builder.indices, 1));
  const colors = new Uint8Array(builder.vertexCount * 4);
  fill.setAttribute('aColor', new THREE.BufferAttribute(colors, 4, true));
  fill.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.3);

  // --- lines ---
  const countryOf = new Map(geoms.map((g, i) => [g, regions[i].country]));
  const toVectors = multiLine => {
    const flat = [];
    for (const line of multiLine.coordinates) segmentsOfPath(line, MAX_CHORD, flat);
    return segmentsToVectors(flat);
  };
  const lines = {
    coast: toVectors(topojson.mesh(topology, object, (a, b) => a === b)),
    borders: toVectors(topojson.mesh(topology, object, (a, b) => a !== b && countryOf.get(a) !== countryOf.get(b))),
    inner: toVectors(topojson.mesh(topology, object, (a, b) => a !== b && countryOf.get(a) === countryOf.get(b))),
  };
  const outlineWhere = inside => toVectors(topojson.mesh(topology, object, (a, b) => (a === b ? inside(a) : inside(a) !== inside(b))));

  // --- lookup ---
  const grid = new Map();
  shapes.forEach((polys, index) => {
    for (const poly of polys) {
      let x0 = 180, x1 = -180, y0 = 90, y1 = -90;
      for (const [x, y] of poly[0]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      for (let cx = Math.floor((x0 + 180) / CELL); cx <= Math.floor((x1 + 180) / CELL); cx++) {
        for (let cy = Math.floor((y0 + 90) / CELL); cy <= Math.floor((y1 + 90) / CELL); cy++) {
          const key = cx * 1000 + cy;
          let list = grid.get(key);
          if (!list) grid.set(key, (list = []));
          list.push(index, poly);
        }
      }
    }
  });

  return {
    fill,
    colors,
    vertexRange,
    lines,
    triangles: builder.indices.length / 3,
    // Index of the region at a place, or -1 over open water.
    regionAt(lng, lat) {
      const list = grid.get(Math.floor((lng + 180) / CELL) * 1000 + Math.floor((lat + 90) / CELL));
      if (!list) return -1;
      for (let i = 0; i < list.length; i += 2) if (pointInPolygon(lng, lat, list[i + 1])) return list[i];
      return -1;
    },
    // How far a set of regions spreads from a centre, in degrees: the distance that takes in 70
    // percent of their area. It frames a country without chasing its far-flung islands.
    spreadOf(indices, lng, lat) {
      const parts = [];
      let total = 0;
      for (const i of indices) for (const poly of shapes[i]) {
        let x0 = 180, x1 = -180, y0 = 90, y1 = -90;
        for (const [x, y] of poly[0]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        const squeeze = Math.cos(((y0 + y1) / 2) * RAD);
        const area = (x1 - x0) * squeeze * (y1 - y0);
        const reach = angleBetween(lng, lat, (x0 + x1) / 2, (y0 + y1) / 2) * DEG + Math.hypot((x1 - x0) * squeeze, y1 - y0) / 2;
        parts.push([reach, area]);
        total += area;
      }
      parts.sort((a, b) => a[0] - b[0]);
      let seen = 0;
      for (const [reach, area] of parts) { seen += area; if (seen >= total * 0.7) return reach; }
      return parts.length ? parts[parts.length - 1][0] : 5;
    },
    outlineOfCountry: code => outlineWhere(g => countryOf.get(g) === code),
    outlineOfRegion: index => outlineWhere(g => g === geoms[index]),
  };
}

// [lng1, lat1, lng2, lat2, ...] -> Float32Array of unit vectors, six numbers per segment.
export function segmentsToVectors(flat) {
  const out = new Float32Array((flat.length / 4) * 6);
  const v = [0, 0, 0];
  for (let i = 0, o = 0; i < flat.length; i += 2, o += 3) {
    lngLatToVec(flat[i], flat[i + 1], v);
    out[o] = v[0]; out[o + 1] = v[1]; out[o + 2] = v[2];
  }
  return out;
}

// Meridians and parallels every 30 degrees, as a faint reference grid.
export function graticule() {
  const flat = [];
  for (let lng = -180; lng < 180; lng += 30) {
    const path = [];
    for (let lat = -80; lat <= 80; lat += 2) path.push([lng, lat]);
    for (let i = 1; i < path.length; i++) flat.push(...path[i - 1], ...path[i]);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    for (let lng = -180; lng < 180; lng += 2) flat.push(lng, lat, lng + 2, lat);
  }
  return segmentsToVectors(flat);
}
