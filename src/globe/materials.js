// The four kinds of thing the globe draws, each with its own small shader.
//
// All of them take geometry on a unit sphere and a radius, so one set of shapes can be drawn as
// any layer of the stack. Colours are passed and written as ordinary sRGB values, which makes a
// half-transparent layer blend the way CSS opacity does.
//
// "Facing" is how far a point is on the near side of its layer: the dot product of its
// direction with the camera's, minus the layer's horizon. Lines and pins use it to drop
// whatever is round the back of the globe.

import { THREE } from '../vendor.js';
import { hexToRgb } from '../model/color.js';

export const rgb = hex => new THREE.Vector3(...hexToRgb(hex));

// --- ocean: a plain sphere, slightly darker toward the limb so it reads as a ball ----------------

export function makeOceanMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Vector3() }, uEdge: { value: new THREE.Vector3() }, uCamDir: { value: new THREE.Vector3(0, 0, 1) } },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform vec3 uEdge; uniform vec3 uCamDir;
      varying vec3 vDir;
      void main() {
        float facing = clamp(dot(normalize(vDir), uCamDir), 0.0, 1.0);
        gl_FragColor = vec4(mix(uEdge, uColor, pow(facing, 0.55)), 1.0);
      }`,
  });
}

// --- fills: land, and the stability layer ---------------------------------------------------------

// With vertexColors, each vertex carries its region's colour in aColor (alpha 0 marks "no score",
// drawn as a hatch). Without, the whole mesh takes uColor.
export function makeFillMaterial({ vertexColors }) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uRadius: { value: 1 },
      uOpacity: { value: 1 },
      uColor: { value: new THREE.Vector3(1, 1, 1) },
      uHatch: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
      uPixelRatio: { value: 1 },
    },
    vertexShader: /* glsl */ `
      uniform float uRadius;
      ${vertexColors ? 'attribute vec4 aColor; varying vec4 vColor;' : ''}
      void main() {
        ${vertexColors ? 'vColor = aColor;' : ''}
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position * uRadius, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uOpacity; uniform vec3 uColor; uniform vec3 uHatch; uniform float uPixelRatio;
      ${vertexColors ? 'varying vec4 vColor;' : ''}
      void main() {
        vec3 color = uColor;
        float alpha = uOpacity;
        ${vertexColors ? /* glsl */ `
        color = vColor.rgb;
        if (vColor.a < 0.5) {
          float stripe = step(0.5, fract((gl_FragCoord.x + gl_FragCoord.y) / (8.0 * uPixelRatio)));
          color = uHatch;
          alpha *= mix(0.12, 0.6, stripe);
        }` : ''}
        gl_FragColor = vec4(color, alpha);
      }`,
    transparent: vertexColors,
    depthWrite: !vertexColors,
    side: THREE.FrontSide,
  });
}

// --- lines: borders, routes and pin stems ----------------------------------------------------------

// WebGL's own lines are one device pixel wide whatever you ask for, so each segment is drawn as
// a thin rectangle facing the screen. One rectangle is shared; the segments are instances of it.
// Segment ends are unit vectors; uRadiusA and uRadiusB place the start and the end, so a border
// uses one radius for both and a pin stem runs from one layer up to another.
export function makeLineMaterial({ instanceColor = false, dashed = false } = {}) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uRadiusA: { value: 1 },
      uRadiusB: { value: 1 },
      uHalfSize: { value: new THREE.Vector2(400, 300) }, // half the stage size in CSS pixels
      uWidth: { value: 1 },
      uColor: { value: new THREE.Vector3(0, 0, 0) },
      uOpacity: { value: 1 },
      uCamDir: { value: new THREE.Vector3(0, 0, 1) },
      uHorizon: { value: 0 },
      uDash: { value: new THREE.Vector3(0, 1, 0) }, // period in radians, lit share, phase
    },
    vertexShader: /* glsl */ `
      attribute vec3 iStart; attribute vec3 iEnd;
      ${instanceColor ? 'attribute vec3 iColor; varying vec3 vColor;' : ''}
      ${dashed ? 'attribute vec2 iAlong; varying float vAlong;' : ''}
      uniform float uRadiusA; uniform float uRadiusB; uniform vec2 uHalfSize; uniform float uWidth;
      uniform vec3 uCamDir; uniform float uHorizon;
      varying float vSide; varying float vFacing;
      void main() {
        vec4 a = projectionMatrix * modelViewMatrix * vec4(iStart * uRadiusA, 1.0);
        vec4 b = projectionMatrix * modelViewMatrix * vec4(iEnd * uRadiusB, 1.0);
        vec2 sa = a.xy / a.w * uHalfSize;
        vec2 sb = b.xy / b.w * uHalfSize;
        vec2 dir = sb - sa;
        float len = length(dir);
        dir = len > 1e-4 ? dir / len : vec2(1.0, 0.0);
        vec2 across = vec2(-dir.y, dir.x);
        float halfWidth = uWidth * 0.5 + 0.75;
        vec4 p = mix(a, b, position.x);
        vec2 shift = across * position.y * halfWidth + dir * (position.x * 2.0 - 1.0) * uWidth * 0.3;
        p.xy += shift / uHalfSize * p.w;
        gl_Position = p;
        vSide = position.y * halfWidth;
        vFacing = dot(normalize(mix(iStart, iEnd, position.x)), uCamDir) - uHorizon;
        ${instanceColor ? 'vColor = iColor;' : ''}
        ${dashed ? 'vAlong = mix(iAlong.x, iAlong.y, position.x);' : ''}
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform float uOpacity; uniform float uWidth; uniform vec3 uDash;
      varying float vSide; varying float vFacing;
      ${instanceColor ? 'varying vec3 vColor;' : ''}
      ${dashed ? 'varying float vAlong;' : ''}
      void main() {
        if (vFacing < 0.0) discard;
        ${dashed ? 'if (uDash.x > 0.0 && fract(vAlong / uDash.x - uDash.z) > uDash.y) discard;' : ''}
        float edge = 1.0 - smoothstep(uWidth * 0.5 - 0.75, uWidth * 0.5 + 0.75, abs(vSide));
        float alpha = uOpacity * edge * smoothstep(0.0, 0.04, vFacing);
        gl_FragColor = vec4(${instanceColor ? 'vColor' : 'uColor'}, alpha);
      }`,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

// The shared rectangle: x runs along the segment (0 to 1), y across it (-1 to 1).
export function makeLineGeometry(capacity, { instanceColor = false, dashed = false } = {}) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const add = (name, size) => {
    const attr = new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size);
    attr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute(name, attr);
  };
  add('iStart', 3);
  add('iEnd', 3);
  if (instanceColor) add('iColor', 3);
  if (dashed) add('iAlong', 2);
  g.instanceCount = 0;
  return g;
}

// --- pins: the heads of the news markers --------------------------------------------------------------

// Each pin is a small square that always faces the screen; the shape is cut out of it by maths
// in the fragment shader, which keeps the edge sharp at any size.
// iStyle: x radius in CSS pixels, y shape (0 disc, 1 triangle, 2 open diamond),
//         z group (0 United States involved, 1 allied only, 2 a numbered pin holding both),
//         w state (0 plain, 1 hovered, 2 selected).
export function makePinMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uRadius: { value: 1 },
      uHalfSize: { value: new THREE.Vector2(400, 300) },
      uCamDir: { value: new THREE.Vector3(0, 0, 1) },
      uHorizon: { value: 0 },
      uColorUs: { value: new THREE.Vector3() },
      uColorAllied: { value: new THREE.Vector3() },
      uColorMixed: { value: new THREE.Vector3() },
      uRing: { value: new THREE.Vector3(1, 1, 1) },   // the surface colour, to part pins from the map
      uInk: { value: new THREE.Vector3(0, 0, 0) },    // outline of the hovered or selected pin
      uOpacity: { value: 1 },
    },
    vertexShader: /* glsl */ `
      attribute vec3 iNormal; attribute vec4 iStyle;
      uniform float uRadius; uniform vec2 uHalfSize; uniform vec3 uCamDir; uniform float uHorizon;
      varying vec2 vPx; varying vec4 vStyle; varying float vFacing;
      void main() {
        vec4 clip = projectionMatrix * modelViewMatrix * vec4(iNormal * uRadius, 1.0);
        // Room for the widest outline, out to the points of the open diamond: its outline of 3.25
        // px lies (0.86 r + 3.85) x 1.414 from the centre, which a margin fixed in px would cut.
        float reach = iStyle.x * 1.22 + 5.6;
        clip.xy += position.xy * reach / uHalfSize * clip.w;
        gl_Position = clip;
        vPx = position.xy * reach;
        vStyle = iStyle;
        vFacing = dot(iNormal, uCamDir) - uHorizon;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColorUs; uniform vec3 uColorAllied; uniform vec3 uColorMixed; uniform vec3 uRing; uniform vec3 uInk; uniform float uOpacity;
      varying vec2 vPx; varying vec4 vStyle; varying float vFacing;
      float triangle(vec2 p, float r) {
        const float k = 1.7320508;
        p.x = abs(p.x) - r;
        p.y = p.y + r / k;
        if (p.x + k * p.y > 0.0) p = vec2(p.x - k * p.y, -k * p.x - p.y) / 2.0;
        p.x -= clamp(p.x, -2.0 * r, 0.0);
        return -length(p) * sign(p.y);
      }
      void main() {
        if (vFacing < 0.0) discard;
        float r = vStyle.x;
        float d;
        if (vStyle.y < 0.5) d = length(vPx) - r;
        else if (vStyle.y < 1.5) d = triangle(vPx + vec2(0.0, r * 0.12), r * 1.08);
        else d = (abs(vPx.x) + abs(vPx.y)) * 0.7071 - r * 0.86;
        vec3 fill = vStyle.z < 0.5 ? uColorUs : (vStyle.z < 1.5 ? uColorAllied : uColorMixed);
        // A hovered or selected pin keeps its surface-coloured rim and gains an ink line outside
        // it. Ink alone would vanish on a mixed pin, whose fill is the ink colour.
        float ringWidth = vStyle.w > 0.5 ? 3.25 : 1.75;
        vec3 ring = vStyle.w > 0.5 ? mix(uRing, uInk, smoothstep(1.2, 1.8, d)) : uRing;
        // An open diamond keeps a coloured rim and a surface-coloured middle.
        vec3 body = fill;
        if (vStyle.y > 1.5) body = mix(uRing, fill, smoothstep(-2.6, -1.9, d));
        vec3 color = mix(body, ring, smoothstep(-0.5, 0.5, d));
        float alpha = (1.0 - smoothstep(ringWidth - 0.6, ringWidth + 0.6, d)) * uOpacity * smoothstep(0.0, 0.03, vFacing);
        if (alpha < 0.01) discard;
        gl_FragColor = vec4(color, alpha);
      }`,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
  });
}

export function makePinGeometry(capacity) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  for (const [name, size] of [['iNormal', 3], ['iStyle', 4]]) {
    const attr = new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size);
    attr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute(name, attr);
  }
  g.instanceCount = 0;
  return g;
}
