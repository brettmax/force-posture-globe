import test from 'node:test';
import assert from 'node:assert/strict';
import { lngLatToVec, vecToLngLat, angleBetween, greatCircle, pointInPolygon, segmentsOfPath, isMapEdge, chord, RAD } from '../src/geo/math.js';
import { SphereMeshBuilder } from '../src/geo/tessellate.js';

const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b}, got ${a}`);

test('longitude and latitude round-trip through the sphere', () => {
  for (const [lng, lat] of [[0, 0], [90, 0], [-73.9, 40.7], [139.7, 35.7], [-179.5, -77], [12.5, 89]]) {
    const [x, y, z] = lngLatToVec(lng, lat);
    close(Math.hypot(x, y, z), 1, 1e-12, 'unit length');
    const [lng2, lat2] = vecToLngLat(x, y, z);
    close(lng2, lng, 1e-9, 'lng');
    close(lat2, lat, 1e-9, 'lat');
  }
});

test('east is to the right of a camera looking at longitude 0', () => {
  assert.deepEqual(lngLatToVec(0, 0).map(v => +v.toFixed(6)), [0, 0, 1]);
  assert.deepEqual(lngLatToVec(90, 0).map(v => +v.toFixed(6)), [1, 0, 0]);
  assert.deepEqual(lngLatToVec(0, 90).map(v => +v.toFixed(6)), [0, 1, 0]);
});

test('angle between London and New York is about 5,570 km', () => {
  close(angleBetween(-0.13, 51.51, -74.0, 40.71) * 6371, 5570, 25);
});

test('a great circle starts and ends where asked and stays on the shortest path', () => {
  const path = greatCircle(-122.4, 37.8, 139.7, 35.7, 32); // San Francisco to Tokyo crosses the antimeridian
  assert.equal(path.length, 33);
  close(path[0][0], -122.4, 1e-6); close(path[32][1], 35.7, 1e-6);
  let total = 0;
  for (let i = 1; i < path.length; i++) total += angleBetween(...path[i - 1], ...path[i]);
  close(total, angleBetween(-122.4, 37.8, 139.7, 35.7), 1e-9, 'path length');
  assert.ok(Math.max(...path.map(p => p[1])) > 45, 'the route arcs north over the Pacific');
});

test('point in polygon respects holes', () => {
  const outer = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
  const hole = [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]];
  assert.equal(pointInPolygon(2, 2, [outer, hole]), true);
  assert.equal(pointInPolygon(5, 5, [outer, hole]), false);
  assert.equal(pointInPolygon(12, 5, [outer, hole]), false);
});

test('long border edges are cut along the flat-map line, and map-edge cuts are dropped', () => {
  // The 49th parallel from 123W to 95W is one straight edge in the data.
  const seg = segmentsOfPath([[-123, 49], [-95, 49]], 0.035);
  assert.ok(seg.length / 4 >= 8, 'split into several pieces');
  for (let i = 0; i < seg.length; i += 4) {
    close(seg[i + 1], 49, 1e-9, 'stays on the parallel');
    assert.ok(chord(seg[i], seg[i + 1], seg[i + 2], seg[i + 3]) <= 0.035 + 1e-9);
  }
  assert.equal(isMapEdge(180, 60, 180, 70), true);
  assert.equal(isMapEdge(-180, -85, 180, -90), false);
  assert.equal(isMapEdge(10, -90, 50, -90), true);
  assert.equal(segmentsOfPath([[180, 60], [180, 70], [170, 70]], 0.035).length / 4 >= 1, true);
  assert.equal(segmentsOfPath([[180, 60], [180, 70]], 0.035).length, 0);
});

// A stand-in for earcut that is enough for convex test shapes.
const fan = flat => { const out = []; for (let i = 1; i < flat.length / 2 - 1; i++) out.push(0, i, i + 1); return out; };

function meshStats(builder) {
  const P = builder.positions, I = builder.indices, L = builder.lngLat;
  let area = 0, inward = 0, longest = 0, widest = 0;
  const edges = new Map();
  for (let t = 0; t < I.length; t += 3) {
    const [a, b, c] = [I[t], I[t + 1], I[t + 2]];
    const A = [P[a * 3], P[a * 3 + 1], P[a * 3 + 2]], B = [P[b * 3], P[b * 3 + 1], P[b * 3 + 2]], C = [P[c * 3], P[c * 3 + 1], P[c * 3 + 2]];
    const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    area += Math.hypot(...n) / 2;
    if (n[0] * A[0] + n[1] * A[1] + n[2] * A[2] < 0) inward++;
    for (const [i, j] of [[a, b], [b, c], [c, a]]) {
      longest = Math.max(longest, Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]));
      widest = Math.max(widest, Math.abs(L[i * 2] - L[j * 2]));
      const key = Math.min(i, j) + '_' + Math.max(i, j);
      edges.set(key, (edges.get(key) || 0) + 1);
    }
  }
  return { area, inward, longest, widest, edges };
}

test('a 40-degree square becomes a crack-free patch that follows the sphere', () => {
  const b = new SphereMeshBuilder(fan, 0.035);
  const range = b.addPolygon([[[0, 0], [40, 0], [40, 40], [0, 40], [0, 0]]]);
  assert.equal(range.start, 0);
  assert.ok(range.count > 300, 'subdivided');
  const s = meshStats(b);
  close(s.area, 40 * RAD * Math.sin(40 * RAD), 0.002, 'area');
  assert.equal(s.inward, 0, 'every triangle faces outward');
  assert.ok(s.longest <= 0.035 + 1e-9, 'no edge longer than allowed');
  // An edge used once must be on the outline; anywhere else it would be a crack.
  for (const [key, count] of s.edges) {
    assert.ok(count === 1 || count === 2, 'edge shared by at most two triangles');
    if (count === 1) {
      const [i, j] = key.split('_').map(Number);
      const onOutline = k => [0, 40].includes(+b.lngLat[k * 2].toFixed(9)) || [0, 40].includes(+b.lngLat[k * 2 + 1].toFixed(9));
      assert.ok(onOutline(i) && onOutline(j), 'single-use edge lies on the outline');
    }
  }
});

test('a polar cap that spans the whole map is filled, not folded across the antimeridian', () => {
  const b = new SphereMeshBuilder(fan, 0.035);
  b.addPolygon([[[-180, -70], [180, -70], [180, -90], [-180, -90], [-180, -70]]]);
  const s = meshStats(b);
  close(s.area, 2 * Math.PI * (1 - Math.sin(70 * RAD)), 0.004, 'cap area');
  assert.ok(s.widest <= 15 + 1e-9, 'no triangle spans more than 15 degrees of longitude');
  assert.equal(s.inward, 0);
});

test('degenerate rings are ignored', () => {
  const b = new SphereMeshBuilder(fan, 0.035);
  assert.equal(b.addPolygon([[[1, 1], [2, 2], [1, 1]]]).count, 0);
});
