// Colour arithmetic for the stability ramp. No rendering library, so it can be tested in Node.
//
// The ramp is blended in OKLab, a colour space where equal steps look equally different, so
// the middle of the scale does not go muddy the way a plain RGB blend does.

export function hexToRgb(hex) {
  const h = hex.trim().replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const n = parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToHex([r, g, b]) {
  const to = v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return '#' + to(r) + to(g) + to(b);
}

export const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const linearToSrgb = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

export function rgbToOklab([r, g, b]) {
  const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabToRgb([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ].map(v => Math.max(0, Math.min(1, v)));
}

// stops: hex colours, evenly spaced from t = 0 to t = 1. Returns t -> [r, g, b] in sRGB 0..1.
export function makeRamp(stops) {
  const lab = stops.map(s => rgbToOklab(hexToRgb(s)));
  return t => {
    const x = Math.max(0, Math.min(1, t)) * (lab.length - 1);
    const i = Math.min(lab.length - 2, Math.floor(x));
    const f = x - i;
    return oklabToRgb([0, 1, 2].map(k => lab[i][k] + (lab[i + 1][k] - lab[i][k]) * f));
  };
}

// A stability score of 100 sits at the calm end of the ramp (t = 0), a score of 0 at the hot end.
// Most of the world scores between 55 and 90. A straight line would paint all of it in the
// middle of the ramp, so the curve bends: colour builds slowly through the calm half of the
// scale and quickly below it. The legend is drawn through the same curve.
export const HEAT_CURVE = 1.6;
export const scoreToT = score => Math.pow(1 - Math.max(0, Math.min(100, score)) / 100, HEAT_CURVE);
