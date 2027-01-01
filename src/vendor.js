// The outside libraries the page uses, named once so each version is pinned in one place.
//   three.js   draws the globe (WebGL)
//   earcut     cuts flat polygons into triangles
//   topojson   decodes the boundary file; loaded by a <script> tag in index.html as a global

export * as THREE from 'https://cdnjs.cloudflare.com/ajax/libs/three.js/0.170.0/three.module.min.js';
export { default as earcut } from 'https://cdn.jsdelivr.net/npm/earcut@3.0.1/+esm';
export const topojson = globalThis.topojson;
