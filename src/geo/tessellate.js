// Turns flat lon/lat polygons into triangles that hug a unit sphere.
//
// A triangulator (earcut) gives triangles on the flat map. Large ones would cut straight
// through the globe, so every edge that is too long is split at its midpoint until none is.
// The split is decided per edge, never per triangle, so two triangles that share an edge always
// agree on it and no cracks open between them.

import { lngLatToVec, edgeIsLong } from './math.js';

export class SphereMeshBuilder {
  // triangulate(flatCoords, holeIndices, 2) -> flat list of vertex indices, as earcut does.
  // maxChord: longest edge allowed, as a straight-line distance on the unit sphere.
  constructor(triangulate, maxChord = 0.035) {
    this.triangulate = triangulate;
    this.maxChord = maxChord;
    this.lngLat = [];
    this.positions = [];
    this.indices = [];
  }

  get vertexCount() { return this.lngLat.length / 2; }

  addVertex(lng, lat) {
    const index = this.vertexCount;
    this.lngLat.push(lng, lat);
    const v = lngLatToVec(lng, lat);
    this.positions.push(v[0], v[1], v[2]);
    return index;
  }

  // polygon: [outer ring, ...holes], rings closed (first point repeated last).
  // Returns the range of this.indices that the polygon produced.
  addPolygon(polygon) {
    const flat = [];
    const holes = [];
    for (let r = 0; r < polygon.length; r++) {
      const ring = polygon[r];
      const n = ring.length - 1; // drop the repeated closing point
      if (n < 3) { if (r === 0) return { start: this.indices.length, count: 0 }; continue; }
      if (r > 0) holes.push(flat.length / 2);
      for (let i = 0; i < n; i++) flat.push(ring[i][0], ring[i][1]);
    }
    const start = this.indices.length;
    const base = this.vertexCount;
    for (let i = 0; i < flat.length; i += 2) this.addVertex(flat[i], flat[i + 1]);
    const tris = this.triangulate(flat, holes.length ? holes : null, 2);

    const midpoints = new Map();
    const stack = [];
    for (let i = tris.length - 3; i >= 0; i -= 3) stack.push(base + tris[i], base + tris[i + 1], base + tris[i + 2]);
    let guard = 0;
    while (stack.length) {
      if (++guard > 4e6) throw new Error('subdivision did not settle');
      const c = stack.pop(), b = stack.pop(), a = stack.pop();
      const ab = this.isLong(a, b), bc = this.isLong(b, c), ca = this.isLong(c, a);
      const n = ab + bc + ca;
      if (n === 0) { this.emit(a, b, c); continue; }
      const mab = ab ? this.midpoint(a, b, midpoints) : -1;
      const mbc = bc ? this.midpoint(b, c, midpoints) : -1;
      const mca = ca ? this.midpoint(c, a, midpoints) : -1;
      if (n === 3) stack.push(a, mab, mca, mab, b, mbc, mca, mbc, c, mab, mbc, mca);
      else if (n === 2) {
        if (!ab) stack.push(mbc, c, mca, a, b, mbc, a, mbc, mca);
        else if (!bc) stack.push(a, mab, mca, mab, b, c, mab, c, mca);
        else stack.push(mab, b, mbc, a, mab, mbc, a, mbc, c);
      } else if (ab) stack.push(a, mab, c, mab, b, c);
      else if (bc) stack.push(a, b, mbc, a, mbc, c);
      else stack.push(a, b, mca, mca, b, c);
    }
    return { start, count: this.indices.length - start };
  }

  isLong(i, j) {
    const L = this.lngLat;
    return edgeIsLong(L[i * 2], L[i * 2 + 1], L[j * 2], L[j * 2 + 1], this.maxChord) ? 1 : 0;
  }

  midpoint(i, j, cache) {
    const key = i < j ? i * 134217728 + j : j * 134217728 + i;
    let m = cache.get(key);
    if (m === undefined) {
      const L = this.lngLat;
      m = this.addVertex((L[i * 2] + L[j * 2]) / 2, (L[i * 2 + 1] + L[j * 2 + 1]) / 2);
      cache.set(key, m);
    }
    return m;
  }

  // Triangles are stored facing outward, so the renderer can skip the far side of the globe.
  emit(a, b, c) {
    const P = this.positions;
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
    const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
    const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz < 1e-20) return; // zero area, for example at a pole
    if (nx * ax + ny * ay + nz * az >= 0) this.indices.push(a, b, c);
    else this.indices.push(a, c, b);
  }
}
