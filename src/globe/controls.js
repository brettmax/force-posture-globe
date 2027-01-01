// Turning and zooming the globe with a mouse, touch or the keyboard.
//
// The camera always looks at the centre of the Earth with north up, so its whole position is
// three numbers: the longitude and latitude it hovers over, and its distance in Earth radii.
// Everything here just moves those three numbers and tells the globe when they change.

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrapLng = lng => ((((lng + 180) % 360) + 360) % 360) - 180;
const MAX_LAT = 84;
// Buttons that sit on top of the globe (zoom in, zoom out) are not part of it: a press on one
// must not be read as a press on the map underneath.
const onControl = e => e.target instanceof Element && e.target.closest('button, a, input, select, label') !== null;

export class GlobeControls {
  // view: { lng, lat, dist }. limits(): { min, max } distances.
  // degreesPerPixel(): how far the surface under the cursor moves per pixel at the current zoom.
  constructor(element, view, { limits, degreesPerPixel, onChange, onInteract, onClick, onPointer, onLeave }) {
    this.el = element;
    this.view = view;
    this.limits = limits;
    this.degreesPerPixel = degreesPerPixel;
    this.onChange = onChange;
    this.onInteract = onInteract;
    this.onClick = onClick;
    this.onPointer = onPointer;
    this.onLeave = onLeave;
    this.pointers = new Map();
    this.velocity = { lng: 0, lat: 0 };
    this.flight = null;
    this.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.bind();
  }

  bind() {
    const el = this.el;
    el.addEventListener('pointerdown', e => {
      if (onControl(e)) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      el.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.flight = null;
      this.velocity.lng = this.velocity.lat = 0;
      if (this.pointers.size === 1) this.press = { x: e.clientX, y: e.clientY, t: performance.now(), moved: 0 };
      // A second finger makes it a pinch, which is never a tap however brief it is.
      if (this.pointers.size === 2) { this.pinch = this.pinchSpan(); this.press = null; }
      this.onInteract();
    });
    el.addEventListener('pointermove', e => {
      const p = this.pointers.get(e.pointerId);
      if (!p) { if (onControl(e)) this.onLeave(e); else this.onPointer(e); return; }
      // A mouse button let go where no event reported it (over another window, say) shows up
      // here as a move with no button held: that ends the drag instead of turning the globe.
      if (e.pointerType === 'mouse' && e.buttons === 0) {
        release(e);
        if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
        this.onPointer(e);
        return;
      }
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (this.pointers.size === 2) {
        const span = this.pinchSpan();
        if (this.pinch > 0 && span > 0) this.zoomBy(this.pinch / span);
        this.pinch = span;
        return;
      }
      if (this.press) this.press.moved += Math.abs(dx) + Math.abs(dy);
      const k = this.degreesPerPixel();
      const dLng = (-dx * k) / Math.max(0.25, Math.cos((this.view.lat * Math.PI) / 180));
      const dLat = dy * k;
      this.rotateBy(dLng, dLat);
      this.velocity.lng = dLng; this.velocity.lat = dLat; this.lastMove = performance.now();
    });
    const release = e => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.delete(e.pointerId);
      this.pinch = 0;
      if (this.pointers.size) return;
      const press = this.press;
      this.press = null;
      if (press && press.moved < 6 && performance.now() - press.t < 500) {
        this.velocity.lng = this.velocity.lat = 0;
        if (e.type === 'pointerup') this.onClick(e);
      } else if (this.reducedMotion || performance.now() - (this.lastMove || 0) > 60) {
        this.velocity.lng = this.velocity.lat = 0; // the hand had stopped before letting go
      }
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    // If the browser takes the pointer away mid-drag (another window comes forward), end the drag.
    el.addEventListener('lostpointercapture', release);
    el.addEventListener('pointerleave', e => { if (!this.pointers.size) this.onLeave(e); });
    el.addEventListener('wheel', e => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 300 : 1;
      this.flight = null;
      this.zoomBy(Math.exp(clamp(e.deltaY * unit, -240, 240) * 0.0016));
      this.onInteract();
    }, { passive: false });
    el.addEventListener('keydown', e => {
      // Only plain keys pressed on the globe itself: Ctrl and Cmd shortcuts (browser zoom,
      // history) and keys pressed on the buttons inside it are left alone.
      if (e.target !== el || e.ctrlKey || e.metaKey || e.altKey) return;
      const step = clamp(this.degreesPerPixel() * 60, 0.5, 12);
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (moves[e.key]) this.rotateBy(...moves[e.key]);
      else if (e.key === '+' || e.key === '=') this.zoomBy(0.85);
      else if (e.key === '-' || e.key === '_') this.zoomBy(1 / 0.85);
      else return;
      e.preventDefault();
      this.flight = null;
      this.onInteract();
    });
  }

  pinchSpan() {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  rotateBy(dLng, dLat) {
    this.view.lng = wrapLng(this.view.lng + dLng);
    this.view.lat = clamp(this.view.lat + dLat, -MAX_LAT, MAX_LAT);
    this.onChange();
  }

  zoomBy(factor) {
    this.flight = null;
    const { min, max } = this.limits();
    this.view.dist = clamp(this.view.dist * factor, min, max);
    this.onChange();
  }

  // Glide to a place. dist is optional.
  flyTo(lng, lat, dist, ms = 900) {
    const { min, max } = this.limits();
    const target = { lng: wrapLng(lng), lat: clamp(lat, -MAX_LAT, MAX_LAT), dist: clamp(dist ?? this.view.dist, min, max) };
    this.velocity.lng = this.velocity.lat = 0;
    if (this.reducedMotion || ms <= 0) {
      Object.assign(this.view, target);
      this.flight = null;
      this.onChange();
      return;
    }
    const from = { ...this.view };
    const turn = wrapLng(target.lng - from.lng); // the short way round
    this.flight = { from, target, turn, start: performance.now(), ms };
    this.onChange();
  }

  // Called once per frame. Returns true while something is still moving.
  step(now, dt) {
    if (this.flight) {
      const f = this.flight;
      const t = clamp((now - f.start) / f.ms, 0, 1);
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      this.view.lng = wrapLng(f.from.lng + f.turn * e);
      this.view.lat = f.from.lat + (f.target.lat - f.from.lat) * e;
      // Pull back a little mid-flight on long hops, so the route is visible.
      const lift = Math.sin(Math.PI * t) * Math.min(1.2, Math.abs(f.turn) / 90) * 0.5;
      this.view.dist = clamp(f.from.dist + (f.target.dist - f.from.dist) * e + lift, this.limits().min, this.limits().max);
      if (t >= 1) this.flight = null;
      return true;
    }
    if (!this.pointers.size && (Math.abs(this.velocity.lng) > 0.004 || Math.abs(this.velocity.lat) > 0.004)) {
      const frames = dt / 16.7;
      this.view.lng = wrapLng(this.view.lng + this.velocity.lng * frames);
      this.view.lat = clamp(this.view.lat + this.velocity.lat * frames, -MAX_LAT, MAX_LAT);
      const keep = Math.pow(0.9, frames);
      this.velocity.lng *= keep; this.velocity.lat *= keep;
      return true;
    }
    return false;
  }

  get busy() { return this.pointers.size > 0 || !!this.flight; }
}
