// Sphere geometry in plain numbers, with no rendering library, so it can be tested in Node.
//
// Frame: a unit sphere with +y through the north pole, longitude 0 on +z and east toward +x.
// Seen from a camera on +z with y up, east is to the right, as on a map.

export const RAD = Math.PI / 180;
export const DEG = 180 / Math.PI;

export function lngLatToVec(lng, lat, out = [0, 0, 0]) {
  const phi = lat * RAD;
  const lam = lng * RAD;
  const c = Math.cos(phi);
  out[0] = c * Math.sin(lam);
  out[1] = Math.sin(phi);
  out[2] = c * Math.cos(lam);
  return out;
}

export function vecToLngLat(x, y, z) {
  const r = Math.hypot(x, y, z) || 1;
  return [Math.atan2(x, z) * DEG, Math.asin(Math.max(-1, Math.min(1, y / r))) * DEG];
}

// Angle in radians between two places.
export function angleBetween(lng1, lat1, lng2, lat2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLng = (lng2 - lng1) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Straight-line distance through the sphere between two places, for a unit sphere.
export function chord(lng1, lat1, lng2, lat2) {
  return 2 * Math.sin(angleBetween(lng1, lat1, lng2, lat2) / 2);
}

// Points along the shortest path between two places, ends included, as [lng, lat] pairs.
export function greatCircle(lng1, lat1, lng2, lat2, steps) {
  const a = lngLatToVec(lng1, lat1);
  const b = lngLatToVec(lng2, lat2);
  const omega = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (omega < 1e-9) { out.push([lng1, lat1]); continue; }
    const s1 = Math.sin((1 - t) * omega) / Math.sin(omega);
    const s2 = Math.sin(t * omega) / Math.sin(omega);
    out.push(vecToLngLat(a[0] * s1 + b[0] * s2, a[1] * s1 + b[1] * s2, a[2] * s1 + b[2] * s2));
  }
  return out;
}

// Is the point inside the ring? Rings are closed lists of [lng, lat], read as flat map coordinates.
export function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// polygon: [outer ring, ...holes]
export function pointInPolygon(lng, lat, polygon) {
  if (!pointInRing(lng, lat, polygon[0])) return false;
  for (let i = 1; i < polygon.length; i++) if (pointInRing(lng, lat, polygon[i])) return false;
  return true;
}

// Boundary data is drawn on a flat lon/lat grid, so a long edge means "straight on that grid"
// (along a parallel, say), not "shortest path on the sphere". An edge is too long to draw as one
// straight segment when its ends are far apart on the sphere, or span many degrees of longitude.
export const MAX_LNG_SPAN = 15;

export function edgeIsLong(lng1, lat1, lng2, lat2, maxChord) {
  if (Math.abs(lng2 - lng1) > MAX_LNG_SPAN) return true;
  return chord(lng1, lat1, lng2, lat2) > maxChord;
}

// Cuts a lon/lat path into pieces short enough to follow the sphere. Returns a flat array of
// segments: [lng1, lat1, lng2, lat2, ...]. Segments that only exist because the data was cut
// at the edge of the map (along the antimeridian, or along the pole) are left out.
export function segmentsOfPath(path, maxChord, out = []) {
  for (let i = 1; i < path.length; i++) {
    const [x1, y1] = path[i - 1];
    const [x2, y2] = path[i];
    if (isMapEdge(x1, y1, x2, y2)) continue;
    pushSplit(x1, y1, x2, y2, maxChord, out, 0);
  }
  return out;
}

export function isMapEdge(x1, y1, x2, y2) {
  if (Math.abs(x1) > 179.99 && Math.abs(x2) > 179.99 && Math.sign(x1) === Math.sign(x2)) return true;
  if (y1 < -89.9 && y2 < -89.9) return true;
  if (y1 > 89.9 && y2 > 89.9) return true;
  return false;
}

function pushSplit(x1, y1, x2, y2, maxChord, out, depth) {
  if (depth < 12 && edgeIsLong(x1, y1, x2, y2, maxChord)) {
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    pushSplit(x1, y1, mx, my, maxChord, out, depth + 1);
    pushSplit(mx, my, x2, y2, maxChord, out, depth + 1);
  } else {
    out.push(x1, y1, x2, y2);
  }
}
