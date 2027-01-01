// The globe: one WebGL scene, drawn only when something changes.
//
// Layers, from the ground up:
//   ocean, land                     always there
//   graticule, borders, capitals    the base map
//   two data layers                 "news" (routes and pin feet) and "heat" (stability colours),
//                                   in whichever order the stack says, optionally pulled apart
//   pins                            the heads of the news markers; each stands on a stem that runs
//                                   from its place on the ground up through every layer, so the
//                                   pins stay readable and stay tied to where they belong
//
// The camera orbits; the Earth itself never moves, so a point's position in the scene is its
// position on the Earth.

import { THREE } from '../vendor.js';
import { lngLatToVec, vecToLngLat, greatCircle, angleBetween, DEG, RAD } from '../geo/math.js';
import { makeOceanMaterial, makeFillMaterial, makeLineMaterial, makeLineGeometry, makePinMaterial, makePinGeometry, rgb } from './materials.js';
import { graticule, segmentsToVectors } from './world.js';
import { GlobeControls } from './controls.js';
import { drawLabels } from './labels.js';
import { clusterPins, pinRadius, groupOf, PIN_GROUP } from '../model/events.js';
import { makeRamp, scoreToT, hexToRgb } from '../model/color.js';

const FOV = 30;
const HALF_FOV = (FOV / 2) * RAD;
const MIN_DIST = 1.2;
const LAYER_GAP = 0.0022;     // keeps stacked layers apart when they are not pulled apart
const MAX_SEPARATION = 0.14;  // how far "Separate layers" lifts the upper layer, in Earth radii
const HEAD_LIFT = 0.006;      // pin heads sit this far above the topmost layer
const SHAPE = { concentration: 0, movement: 1, planned: 2 };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrapLng = lng => ((((lng + 180) % 360) + 360) % 360) - 180;

export class Globe {
  constructor({ stage, canvas, labelCanvas, halo, world, regions, capitals, onHover, onPick, onInteract }) {
    Object.assign(this, { stage, canvas, labelCanvas, halo, world, regions, onHover, onPick, onInteract });
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setClearColor(0x000000, 0);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 10);
    this.view = { lng: 24, lat: 26, dist: 4.4 };
    this.fitDist = 4.4;
    this.camDir = new THREE.Vector3(0, 0, 1);
    this.tmp = new THREE.Vector3();
    this.width = 1; this.height = 1;

    this.stack = { order: ['heat', 'news'], heat: { visible: true, opacity: 0.8 }, news: { visible: true, opacity: 1 }, base: { borders: true, labels: true }, spacing: 0 };
    this.radius = { heat: 1, news: 1, head: 1, pick: 1 };
    this.theme = null;
    this.events = [];
    this.eventNormals = [];
    this.clusters = [];
    this.hover = null;
    this.selectedEvent = null;
    this.autoRotate = false;
    this.pointerInside = false;
    this.pendingPointer = null;
    this.dirty = true;
    this.dashPhase = 0;

    // Capitals, most important first: main capitals before secondary ones, then by Natural
    // Earth's rank, then by population.
    this.capitals = [...capitals]
      .sort((a, b) => Number(b.main) - Number(a.main) || a.rank - b.rank || (b.population || 0) - (a.population || 0))
      .map(c => ({ ...c, n: lngLatToVec(c.lng, c.lat) }));

    this.buildScene();
    this.controls = new GlobeControls(stage, this.view, {
      limits: () => ({ min: MIN_DIST, max: this.fitDist * 1.3 }),
      degreesPerPixel: () => ((this.view.dist - 1) * 2 * Math.tan(HALF_FOV) / this.height) * DEG,
      onChange: () => { this.dirty = true; },
      // A press or a turn of the wheel makes the last resting place of the pointer old news:
      // a drag reports no moves, so after one it would still be where the drag began.
      onInteract: () => { this.lastPointer = null; this.onInteract(); },
      onClick: e => { const p = this.localPoint(e); this.onPick(this.pick(p.x, p.y), e); },
      onPointer: e => { this.pointerInside = true; this.pendingPointer = this.lastPointer = e; this.dirty = true; },
      onLeave: e => { this.pointerInside = false; this.pendingPointer = this.lastPointer = null; this.setHover(null, e); },
    });
    stage.addEventListener('dblclick', e => {
      if (e.target instanceof Element && e.target.closest('button')) return; // the zoom buttons sit on the stage
      const p = this.localPoint(e);
      const at = this.lngLatAt(p.x, p.y, this.radius.pick);
      if (at) this.controls.flyTo(at[0], at[1], Math.max(MIN_DIST, this.view.dist * 0.55), 600);
    });
    canvas.addEventListener('webglcontextlost', e => e.preventDefault());
    canvas.addEventListener('webglcontextrestored', () => { this.dirty = true; });
    new ResizeObserver(() => this.resize()).observe(stage);
    this.resize();
    this.last = performance.now();
    this.frame = this.frame.bind(this);
    requestAnimationFrame(this.frame);
  }

  // --- scene ---------------------------------------------------------------------------------------

  buildScene() {
    const { world, scene } = this;
    this.lines = [];

    this.ocean = new THREE.Mesh(new THREE.SphereGeometry(0.9985, 128, 80), makeOceanMaterial());
    this.ocean.renderOrder = 0;
    scene.add(this.ocean);

    this.land = new THREE.Mesh(world.fill, makeFillMaterial({ vertexColors: false }));
    this.land.renderOrder = 1;
    scene.add(this.land);

    this.heat = new THREE.Mesh(world.fill, makeFillMaterial({ vertexColors: true }));
    scene.add(this.heat);

    const staticLines = (vectors, radius, order, width) => {
      const mesh = this.addLines(vectors.length / 6, {}, () => radius(), order, width);
      this.fillLines(mesh, vectors);
      return mesh;
    };
    this.graticule = staticLines(graticule(), () => 1.0004, 2, 0.7);
    this.inner = staticLines(world.lines.inner, () => 1.0006, 3, 0.7);
    this.coast = staticLines(world.lines.coast, () => 1.0008, 4, 0.9);
    this.borders = staticLines(world.lines.borders, () => 1.001, 5, 1.15);
    // The same outlines again, riding on the heat layer: its fills would otherwise cover the
    // borders drawn on the ground, and when it is lifted they keep the layer readable.
    this.heatInner = new THREE.Mesh(this.inner.geometry, makeLineMaterial());
    this.heatCoast = new THREE.Mesh(this.coast.geometry, makeLineMaterial());
    this.heatBorders = new THREE.Mesh(this.borders.geometry, makeLineMaterial());
    for (const [mesh, width] of [[this.heatInner, 0.7], [this.heatCoast, 0.9], [this.heatBorders, 1.15]]) {
      mesh.frustumCulled = false;
      mesh.userData = { radius: () => this.radius.heat + 0.0004, width };
      this.lines.push(mesh);
      scene.add(mesh);
    }

    this.arcs = this.addLines(64, { instanceColor: true, dashed: true }, () => this.radius.news, 11, 1.5);
    this.selectedArc = this.addLines(128, { instanceColor: true, dashed: true }, () => this.radius.news + 0.0003, 12, 2.6);
    this.stems = this.addLines(64, { instanceColor: true }, () => 1.0006, 30, 1.2);
    this.stems.userData.radiusB = () => this.radius.head;
    this.hoverOutline = this.addLines(64, {}, () => this.radius.pick + 0.0008, 40, 1.8);
    this.selectionOutline = this.addLines(64, {}, () => this.radius.pick + 0.001, 41, 2.4);

    this.pins = new THREE.Mesh(makePinGeometry(64), makePinMaterial());
    this.pins.frustumCulled = false;
    this.pins.renderOrder = 50;
    scene.add(this.pins);
  }

  addLines(capacity, options, radius, order, width) {
    const mesh = new THREE.Mesh(makeLineGeometry(capacity, options), makeLineMaterial(options));
    mesh.frustumCulled = false;
    mesh.renderOrder = order;
    mesh.userData = { radius, width, options, capacity };
    this.lines.push(mesh);
    this.scene.add(mesh);
    return mesh;
  }

  // vectors: six numbers per segment. colors and along are optional per-segment extras.
  fillLines(mesh, vectors, colors, along) {
    const count = vectors.length / 6;
    if (count > mesh.userData.capacity) {
      mesh.geometry.dispose();
      mesh.userData.capacity = Math.ceil(count * 1.3) + 16;
      mesh.geometry = makeLineGeometry(mesh.userData.capacity, mesh.userData.options);
    }
    const g = mesh.geometry;
    const start = g.attributes.iStart.array, end = g.attributes.iEnd.array;
    for (let i = 0; i < count; i++) {
      start[i * 3] = vectors[i * 6]; start[i * 3 + 1] = vectors[i * 6 + 1]; start[i * 3 + 2] = vectors[i * 6 + 2];
      end[i * 3] = vectors[i * 6 + 3]; end[i * 3 + 1] = vectors[i * 6 + 4]; end[i * 3 + 2] = vectors[i * 6 + 5];
    }
    g.attributes.iStart.needsUpdate = true;
    g.attributes.iEnd.needsUpdate = true;
    if (colors && g.attributes.iColor) { g.attributes.iColor.array.set(colors.subarray(0, count * 3)); g.attributes.iColor.needsUpdate = true; }
    if (along && g.attributes.iAlong) { g.attributes.iAlong.array.set(along.subarray(0, count * 2)); g.attributes.iAlong.needsUpdate = true; }
    g.instanceCount = count;
    this.dirty = true;
  }

  // --- what the page sets ---------------------------------------------------------------------------

  // theme: colours as hex strings, read from the page's CSS tokens.
  setTheme(theme) {
    this.theme = theme;
    this.ocean.material.uniforms.uColor.value.copy(rgb(theme.ocean));
    this.ocean.material.uniforms.uEdge.value.copy(rgb(theme.oceanEdge));
    this.land.material.uniforms.uColor.value.copy(rgb(theme.land));
    this.heat.material.uniforms.uHatch.value.copy(rgb(theme.hatch));
    const tint = (mesh, hex, opacity) => { mesh.material.uniforms.uColor.value.copy(rgb(hex)); mesh.userData.opacity = opacity; };
    tint(this.graticule, theme.graticule, 1);
    tint(this.inner, theme.inner, 1);
    tint(this.coast, theme.coast, 1);
    tint(this.borders, theme.border, 1);
    // On the heat layer the region lines are drawn in the text colour, which stays apart from the
    // fills across the scale; the map's own mid grey vanishes against mid-scale colours.
    tint(this.heatInner, theme.ink, 1);
    tint(this.heatCoast, theme.coast, 1);
    tint(this.heatBorders, theme.border, 1);
    tint(this.hoverOutline, theme.ink, 0.9);
    tint(this.selectionOutline, theme.ink, 1);
    const u = this.pins.material.uniforms;
    u.uColorUs.value.copy(rgb(theme.us));
    u.uColorAllied.value.copy(rgb(theme.allied));
    u.uColorMixed.value.copy(rgb(theme.ink));
    u.uRing.value.copy(rgb(theme.surface));
    u.uInk.value.copy(rgb(theme.ink));
    this.paintHeat();
    this.buildArcs();
    this.dirty = true;
  }

  paintHeat() {
    const ramp = makeRamp(this.theme.heat);
    const { colors, vertexRange, fill } = this.world;
    this.regions.forEach((region, i) => {
      const [from, to] = vertexRange[i];
      let r = 0, g = 0, b = 0, a = 0;
      if (region.score != null) {
        const c = ramp(scoreToT(region.score));
        r = c[0] * 255; g = c[1] * 255; b = c[2] * 255; a = 255;
      }
      for (let v = from * 4; v < to * 4; v += 4) { colors[v] = r; colors[v + 1] = g; colors[v + 2] = b; colors[v + 3] = a; }
    });
    fill.attributes.aColor.needsUpdate = true;
  }

  setStack(stack) {
    this.stack = stack;
    const lower = 1 + LAYER_GAP;
    const upper = lower + LAYER_GAP + stack.spacing * MAX_SEPARATION;
    const heatOnTop = stack.order[0] === 'heat';
    this.radius.heat = heatOnTop ? upper : lower;
    this.radius.news = heatOnTop ? lower : upper;
    const top = Math.max(stack.heat.visible ? this.radius.heat : 1, stack.news.visible ? this.radius.news : 1);
    this.radius.head = top + HEAD_LIFT;
    this.radius.pick = stack.heat.visible ? this.radius.heat : 1;

    this.heat.visible = stack.heat.visible;
    this.heat.renderOrder = heatOnTop ? 20 : 10;
    this.heat.material.uniforms.uOpacity.value = stack.heat.opacity;
    const outlined = stack.heat.visible && stack.base.borders;
    for (const mesh of [this.heatInner, this.heatCoast, this.heatBorders]) {
      mesh.visible = outlined;
      mesh.renderOrder = this.heat.renderOrder + 1;
    }
    this.arcs.renderOrder = heatOnTop ? 11 : 21;
    this.selectedArc.renderOrder = this.arcs.renderOrder + 1;
    for (const mesh of [this.arcs, this.selectedArc, this.stems, this.pins]) mesh.visible = stack.news.visible;
    this.graticule.visible = this.coast.visible = this.borders.visible = this.inner.visible = stack.base.borders;
    this.pins.material.uniforms.uOpacity.value = stack.news.opacity;
    this.dirty = true;
  }

  // events: the reports to draw, already filtered.
  setEvents(events) {
    this.events = events;
    this.eventNormals = events.map(e => lngLatToVec(e.lng, e.lat));
    this.eventRadius = events.map(pinRadius);
    const need = events.length + 4;
    if (this.pins.geometry.attributes.iNormal.count < need) {
      this.pins.geometry.dispose();
      this.pins.geometry = makePinGeometry(need);
    }
    this.buildArcs();
    // The pin groups of the last drawing point into the old list. They are dropped until the
    // next drawing, and the hover is then worked out again where the pointer rests.
    this.clusters = [];
    if (this.hover && this.hover.kind === 'pins') this.hover = null;
    if (this.lastPointer) this.pendingPointer = this.lastPointer;
    this.dirty = true;
  }

  // Routes for the movements whose origin the source gives: faint at the start, full at the end.
  buildArcs() {
    if (!this.theme) return;
    const vectors = [], colors = [], along = [];
    const selVectors = [], selColors = [], selAlong = [];
    const surface = hexToRgb(this.theme.land);
    for (const e of this.events) {
      if (e.originLat == null || e.originLng == null) continue;
      const angle = angleBetween(e.originLng, e.originLat, e.lng, e.lat);
      if (angle < 0.004) continue;
      const steps = clamp(Math.ceil(angle / 0.03), 6, 120);
      const path = greatCircle(e.originLng, e.originLat, e.lng, e.lat, steps);
      const color = hexToRgb(this.theme[groupOf(e)]);
      const selected = this.selectedEvent && this.selectedEvent.id === e.id;
      const [V, C, A] = selected ? [selVectors, selColors, selAlong] : [vectors, colors, along];
      for (let i = 1; i < path.length; i++) {
        const t = selected ? 1 : 0.3 + 0.7 * (i / steps);
        V.push(...lngLatToVec(...path[i - 1]), ...lngLatToVec(...path[i]));
        C.push(surface[0] + (color[0] - surface[0]) * t, surface[1] + (color[1] - surface[1]) * t, surface[2] + (color[2] - surface[2]) * t);
        A.push((angle * (i - 1)) / steps, (angle * i) / steps);
      }
    }
    this.fillLines(this.arcs, new Float32Array(vectors), new Float32Array(colors), new Float32Array(along));
    this.fillLines(this.selectedArc, new Float32Array(selVectors), new Float32Array(selColors), new Float32Array(selAlong));
    this.arcs.material.uniforms.uDash.value.set(0.035, 0.62, 0);
  }

  // country: code or null. event: a report or null.
  setSelection({ country = null, event = null }) {
    this.selectedEvent = event;
    this.fillLines(this.selectionOutline, country ? this.world.outlineOfCountry(country) : new Float32Array(0));
    this.buildArcs();
    this.dirty = true;
  }

  setAutoRotate(on) { this.autoRotate = on; this.dirty = true; }
  flyTo(lng, lat, dist, ms) { this.controls.flyTo(lng, lat, dist, ms); }
  zoomBy(factor) { this.controls.zoomBy(factor); }
  resetView() { this.controls.flyTo(24, 26, this.fitDist, 700); }

  // --- geometry of the view ---------------------------------------------------------------------------

  resize() {
    const w = this.stage.clientWidth, h = this.stage.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = w; this.height = h; this.dpr = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.labelCanvas.width = Math.round(w * dpr);
    this.labelCanvas.height = Math.round(h * dpr);
    this.camera.aspect = w / h;
    // Far enough back that the whole globe fits the smaller side of the stage, with a margin.
    const half = Math.min(HALF_FOV, Math.atan(Math.tan(HALF_FOV) * this.camera.aspect));
    const fit = 1 / Math.sin(half * 0.86);
    if (!this.zoomed || this.view.dist > fit * 1.3) this.view.dist = fit;
    this.fitDist = fit;
    // Resizing a canvas clears it. Redraw now, or the stage would be blank for a frame.
    if (this.theme) { this.dirty = false; this.render(); }
    else this.dirty = true;
  }

  localPoint(e) {
    const box = this.stage.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  }

  // Screen position of a unit vector n lifted to a radius. Returns false when behind the camera plane.
  project(n, radius, out) {
    this.tmp.set(n[0] * radius, n[1] * radius, n[2] * radius).project(this.camera);
    out.x = (this.tmp.x * 0.5 + 0.5) * this.width;
    out.y = (-this.tmp.y * 0.5 + 0.5) * this.height;
    return out;
  }

  // Where a screen point meets a sphere of the given radius: [lng, lat], or null if it misses.
  lngLatAt(x, y, radius) {
    const origin = this.camera.position;
    const dir = this.tmp.set((x / this.width) * 2 - 1, -(y / this.height) * 2 + 1, 0.5).unproject(this.camera).sub(origin).normalize();
    const b = origin.dot(dir);
    const disc = b * b - (origin.lengthSq() - radius * radius);
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    if (t < 0) return null;
    return vecToLngLat(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t);
  }

  // What is under a screen point: a group of pins, a region, open sea, or nothing.
  pick(x, y) {
    if (this.stack.news.visible) {
      let best = null, bestDist = Infinity;
      for (const c of this.clusters) {
        const d = Math.hypot(c.x - x, c.y - y);
        if (d <= Math.max(c.r + 5, 12) && d < bestDist) { best = c; bestDist = d; }
      }
      if (best) return { kind: 'pins', events: best.members.map(i => this.events[i]), anchor: best.members[0], x: best.x, y: best.y };
    }
    const at = this.lngLatAt(x, y, this.radius.pick);
    if (!at) return null;
    const index = this.world.regionAt(at[0], at[1]);
    return index >= 0 ? { kind: 'region', index, lng: at[0], lat: at[1] } : { kind: 'sea', lng: at[0], lat: at[1] };
  }

  setHover(hit, e) {
    const key = h => (!h ? '' : h.kind === 'pins' ? 'p' + h.events.map(x => x.id).join(',') : h.kind === 'region' ? 'r' + h.index : 's');
    const changed = key(hit) !== key(this.hover);
    this.hover = hit;
    if (changed) {
      this.fillLines(this.hoverOutline, hit && hit.kind === 'region' ? this.world.outlineOfRegion(hit.index) : new Float32Array(0));
      this.stage.style.cursor = hit && hit.kind !== 'sea' ? 'pointer' : '';
      this.dirty = true;
    }
    this.onHover(hit, e, changed);
  }

  // --- drawing ---------------------------------------------------------------------------------------

  frame(now) {
    try {
      const dt = Math.min(64, now - this.last);
      this.last = now;
      let moving = this.controls.step(now, dt);
      if (this.autoRotate && !this.controls.busy && !moving && !this.pointerInside) {
        this.view.lng = wrapLng(this.view.lng - dt * 0.0016);
        moving = true;
      }
      if (this.selectedArc.geometry.instanceCount && this.selectedArc.visible && !this.controls.reducedMotion) {
        this.dashPhase = (this.dashPhase + dt * 0.0011) % 1;
        moving = true;
      }
      if (moving) this.dirty = true;
      if (this.dirty && this.theme) {
        this.dirty = false;
        this.render();
      }
      // The hover is worked out after drawing, against the pins as they now stand.
      if (this.pendingPointer && !this.controls.busy) {
        const e = this.pendingPointer;
        this.pendingPointer = null;
        const p = this.localPoint(e);
        this.setHover(this.pick(p.x, p.y), e);
      }
      this.failures = 0;
    } catch (err) {
      // One bad frame must not stop the globe for good. A fault that comes back every frame does.
      console.error(err);
      this.failures = (this.failures || 0) + 1;
      if (this.failures > 30) return;
    }
    requestAnimationFrame(this.frame);
  }

  render() {
    const { view, camera } = this;
    const d = lngLatToVec(view.lng, view.lat);
    this.camDir.set(d[0], d[1], d[2]);
    camera.position.copy(this.camDir).multiplyScalar(view.dist);
    camera.up.set(0, 1, 0);
    camera.lookAt(0, 0, 0);
    camera.near = Math.max(0.02, view.dist - 1.5);
    camera.far = view.dist + 1.5;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    if (view.dist < this.fitDist * 0.98) this.zoomed = true;

    this.ocean.material.uniforms.uCamDir.value.copy(this.camDir);
    this.heat.material.uniforms.uRadius.value = this.radius.heat;
    this.heat.material.uniforms.uPixelRatio.value = this.dpr;
    // Region borders only matter once you are close enough to tell regions apart.
    const near = clamp((this.fitDist * 0.82 - view.dist) / (this.fitDist * 0.82 - 1.6), 0, 1);
    this.inner.userData.opacity = 0.75 * near;
    this.heatInner.userData.opacity = 0.4 * near;
    this.graticule.userData.opacity = 0.9;
    for (const mesh of this.lines) {
      const u = mesh.material.uniforms;
      const ra = mesh.userData.radius();
      const rb = mesh.userData.radiusB ? mesh.userData.radiusB() : ra;
      u.uRadiusA.value = ra; u.uRadiusB.value = rb;
      u.uHalfSize.value.set(this.width / 2, this.height / 2);
      u.uCamDir.value.copy(this.camDir);
      u.uHorizon.value = Math.min(ra, rb) / view.dist;
      u.uWidth.value = mesh.userData.width;
      if (mesh.userData.opacity != null) u.uOpacity.value = mesh.userData.opacity;
    }
    this.arcs.material.uniforms.uOpacity.value = 0.85 * this.stack.news.opacity;
    this.selectedArc.material.uniforms.uDash.value.set(0.03, 0.6, this.dashPhase);
    this.stems.material.uniforms.uOpacity.value = 0.8 * this.stack.news.opacity;
    // A stem is visible while its foot is: use the ground's horizon, not the layer's.
    this.stems.material.uniforms.uHorizon.value = 1 / view.dist;

    this.placePins();
    const p = this.pins.material.uniforms;
    p.uRadius.value = this.radius.head;
    p.uHalfSize.value.set(this.width / 2, this.height / 2);
    p.uCamDir.value.copy(this.camDir);
    p.uHorizon.value = 1 / view.dist;

    this.renderer.render(this.scene, camera);
    this.drawOverlay();

    // The soft halo behind the globe is a CSS element; it only needs the globe's size on screen.
    const globePx = this.height / 2 / (Math.tan(HALF_FOV) * Math.sqrt(view.dist * view.dist - 1));
    this.halo.style.setProperty('--globe-r', globePx.toFixed(1) + 'px');
  }

  // Groups the pins that overlap at this zoom and writes one head and one stem per group.
  placePins() {
    const horizon = 1 / this.view.dist;
    const points = [];
    const at = { x: 0, y: 0 };
    if (this.stack.news.visible) {
      for (let i = 0; i < this.events.length; i++) {
        const n = this.eventNormals[i];
        if (n[0] * this.camDir.x + n[1] * this.camDir.y + n[2] * this.camDir.z - horizon < 0.012) continue;
        this.project(n, this.radius.head, at);
        points.push({ x: at.x, y: at.y, r: this.eventRadius[i], index: i });
      }
    }
    const clusters = clusterPins(points);
    const g = this.pins.geometry;
    const normals = g.attributes.iNormal.array, styles = g.attributes.iStyle.array;
    const stemVectors = new Float32Array(clusters.length * 6), stemColors = new Float32Array(clusters.length * 3);
    const hovered = this.hover && this.hover.kind === 'pins' ? this.hover.anchor : -1;
    clusters.forEach((c, k) => {
      const anchor = c.members[0];
      const n = this.eventNormals[anchor];
      const count = c.members.length;
      // 0: every report involves the United States; 1: none does; 2: the pin holds both kinds.
      const usCount = c.members.filter(i => groupOf(this.events[i]) === 'us').length;
      const group = usCount === count ? 0 : usCount === 0 ? 1 : 2;
      const selected = this.selectedEvent && c.members.some(i => this.events[i].id === this.selectedEvent.id);
      c.count = count;
      // c.r arrives as the radius of the largest pin in the group.
      c.r = count > 1 ? Math.max(PIN_GROUP, c.r) : c.r;
      normals.set(n, k * 3);
      styles[k * 4] = c.r;
      styles[k * 4 + 1] = count > 1 ? 0 : SHAPE[this.events[anchor].category];
      styles[k * 4 + 2] = group;
      styles[k * 4 + 3] = selected ? 2 : anchor === hovered ? 1 : 0;
      stemVectors.set(n, k * 6); stemVectors.set(n, k * 6 + 3);
      stemColors.set(hexToRgb(group === 0 ? this.theme.us : group === 1 ? this.theme.allied : this.theme.ink), k * 3);
    });
    g.attributes.iNormal.needsUpdate = true;
    g.attributes.iStyle.needsUpdate = true;
    g.instanceCount = clusters.length;
    const wasDirty = this.dirty;
    this.fillLines(this.stems, stemVectors, stemColors);
    this.dirty = wasDirty;
    this.clusters = clusters;
  }

  drawOverlay() {
    const ctx = this.labelCanvas.getContext('2d');
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const items = [];
    if (this.stack.base.labels) {
      const horizon = 1 / this.view.dist;
      // 0 when the whole globe is in view, 1 at the closest zoom: closer shows more capitals.
      const detail = clamp((this.fitDist - this.view.dist) / (this.fitDist - MIN_DIST), 0, 1);
      const maxRank = detail < 0.08 ? 1 : detail < 0.25 ? 2 : detail < 0.45 ? 3 : Infinity;
      const at = { x: 0, y: 0 };
      for (const c of this.capitals) {
        // Every main capital keeps its dot at any zoom, unless a pin covers it; its name appears
        // once there is room for capitals of its rank. Secondary capitals wait until the view is close.
        if (!c.main && detail < 0.45) continue;
        if (c.n[0] * this.camDir.x + c.n[1] * this.camDir.y + c.n[2] * this.camDir.z - horizon < 0.05) continue;
        // Capitals ride on the topmost map, so they stay over the right country when the
        // heat layer is lifted off the ground.
        this.project(c.n, this.radius.pick + 0.001, at);
        items.push({ x: at.x, y: at.y, name: c.name, main: c.main, named: c.rank <= maxRank });
      }
    }
    const pins = this.stack.news.visible ? this.clusters.map(c => ({ x: c.x, y: c.y, r: c.r, count: c.count })) : [];
    drawLabels(ctx, this.width, this.height, items, pins, this.theme.labels);
  }
}
