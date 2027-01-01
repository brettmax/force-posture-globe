// Small helpers for building the page's DOM. Text always goes in as text, never as markup:
// report titles and place names come from the web and must not be able to inject HTML.

const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key === 'style') Object.assign(el.style, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'hidden' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'value') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(3)) {
    if (child == null || child === false) continue;
    el.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return el;
}

function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

// The three pin shapes, as they appear on the globe. color is any CSS colour, a variable included.
export function shapeIcon(category, color = 'var(--ink)') {
  const root = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  let shape;
  if (category === 'movement') shape = svg('polygon', { points: '8,2 14.5,13.5 1.5,13.5' });
  else if (category === 'planned') shape = svg('polygon', { points: '8,2 14,8 8,14 2,8', 'stroke-width': '2.4' });
  else shape = svg('circle', { cx: 8, cy: 8, r: 6 });
  if (category === 'planned') { shape.style.fill = 'none'; shape.style.stroke = color; }
  else shape.style.fill = color;
  root.append(shape);
  return root;
}

export function numberedPin(color = 'var(--ink)') {
  const text = svg('text', { x: 8, y: 11.4, 'text-anchor': 'middle', 'font-size': 9, 'font-weight': 600 });
  text.textContent = '3';
  text.style.fill = 'var(--surface)';
  const circle = svg('circle', { cx: 8, cy: 8, r: 7 });
  circle.style.fill = color;
  return svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' }, circle, text);
}

// One of the legend's pin sizes, drawn at the size it has on the globe.
export function sizeDisc(radius) {
  const size = Math.ceil(radius * 2 + 2);
  const circle = svg('circle', { cx: size / 2, cy: size / 2, r: radius });
  circle.style.fill = 'var(--ink)';
  return svg('svg', { viewBox: `0 0 ${size} ${size}`, width: size, height: size, 'aria-hidden': 'true' }, circle);
}

// A small line chart of a few yearly values, with the last point emphasised. It is drawn in the
// text colour: the stability colours fade into the page at the calm end of the scale, where
// most countries sit, so a line in them would be invisible. label says the values in words.
export function sparkline(values, { color = 'var(--ink)', label = '' } = {}) {
  const pts = values.map((v, i) => ({ v, i })).filter(p => p.v != null);
  const root = svg('svg', { class: 'spark', viewBox: '0 0 132 40', role: 'img', 'aria-label': label });
  if (pts.length < 2) return root;
  const lo = Math.min(...pts.map(p => p.v)), hi = Math.max(...pts.map(p => p.v));
  const span = Math.max(4, hi - lo);
  const mid = (hi + lo) / 2;
  const x = i => 4 + (i / (values.length - 1)) * 124;
  const y = v => 20 - ((v - mid) / span) * 28;
  const line = pts.map(p => `${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const area = svg('polygon', { points: `${x(pts[0].i)},40 ${line} ${x(pts[pts.length - 1].i)},40` });
  area.style.fill = color; area.style.opacity = 0.12;
  const path = svg('polyline', { points: line, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' });
  path.style.stroke = color;
  const last = pts[pts.length - 1];
  const ring = svg('circle', { cx: x(last.i), cy: y(last.v), r: 5.5 });
  ring.style.fill = 'var(--surface)';
  const dot = svg('circle', { cx: x(last.i), cy: y(last.v), r: 3.5 });
  dot.style.fill = color;
  root.append(area, path, ring, dot);
  return root;
}
