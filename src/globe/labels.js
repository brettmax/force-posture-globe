// Text drawn over the globe: capital names and the counts on grouped pins.
//
// Labels are drawn on a flat canvas laid over the 3D one, which keeps the type sharp. Each
// frame the capitals on the near side are placed in order of importance; a label that would
// overlap one already placed tries the other side of its dot, and is skipped if nothing fits.
// A capital whose dot lies under a pin keeps its name, set beside the pin.

const PAD = 3;

// items: [{ x, y, name, main, named }] already projected, most important first. An item that is
// not "named" at this zoom is drawn as a small dot only.
// pins:  [{ x, y, r, count }] for the count badges, and so labels keep clear of pins.
// style: { ink, halo, faint, pinText, font, fontSmall, countFont }
export function drawLabels(ctx, width, height, items, pins, style) {
  ctx.clearRect(0, 0, width, height);
  const taken = [];
  const free = box => {
    if (box.x < 2 || box.y < 2 || box.x + box.w > width - 2 || box.y + box.h > height - 2) return false;
    for (const t of taken) if (box.x < t.x + t.w && box.x + box.w > t.x && box.y < t.y + t.h && box.y + box.h > t.y) return false;
    return true;
  };
  for (const p of pins) taken.push({ x: p.x - p.r - 2, y: p.y - p.r - 2, w: p.r * 2 + 4, h: p.r * 2 + 4 });
  // A capital whose dot lies under a pin's face or rim loses only the dot, which would be drawn
  // across the pin. Its name is set beside the pin, as it would be beside the dot.
  const RIM = 2.5;
  const coverOf = item => pins.find(p => (item.x - p.x) ** 2 + (item.y - p.y) ** 2 < (p.r + RIM) ** 2) || null;
  items = items.map(item => ({ ...item, cover: coverOf(item) }));
  // Every dot is reserved before any name is placed, so no name covers another capital's dot.
  for (const item of items) if (!item.cover) taken.push({ x: item.x - 3, y: item.y - 3, w: 6, h: 6 });

  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  // Dots without a name go down first, so a name placed afterwards is never drawn under one.
  for (const item of items) {
    if (item.named || item.cover) continue;
    ctx.beginPath();
    ctx.arc(item.x, item.y, 2.4, 0, Math.PI * 2);
    ctx.fillStyle = style.halo;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(item.x, item.y, 1.5, 0, Math.PI * 2);
    ctx.fillStyle = style.ink;
    ctx.fill();
  }
  for (const item of items) {
    if (!item.named) continue;
    ctx.font = item.main ? style.font : style.fontSmall;
    const w = ctx.measureText(item.name).width;
    const h = item.main ? 14 : 13;
    const dot = item.main ? 2.6 : 2;
    // The name goes beside the dot, or beside the pin that covers the dot.
    const at = item.cover ? { x: item.cover.x, y: item.cover.y, reach: item.cover.r + RIM } : { x: item.x, y: item.y, reach: dot };
    // The corners, for when all four sides are taken. Beside a pin the corner has to clear the
    // square kept free around the pin, not just its circle.
    const slant = item.cover ? at.reach + 0.5 : at.reach * 0.71 + 3;
    const spots = [
      { x: at.x + at.reach + 4, y: at.y - h / 2 },
      { x: at.x - at.reach - 4 - w, y: at.y - h / 2 },
      { x: at.x - w / 2, y: at.y - at.reach - 3 - h },
      { x: at.x - w / 2, y: at.y + at.reach + 3 },
      { x: at.x + slant, y: at.y - slant - h },
      { x: at.x + slant, y: at.y + slant },
      { x: at.x - slant - w, y: at.y - slant - h },
      { x: at.x - slant - w, y: at.y + slant },
    ];
    const spot = spots.find(s => free({ x: s.x - PAD, y: s.y - 1, w: w + PAD * 2, h: h + 2 }));

    // The dot is drawn even when its name has no room: only a pin hides a capital's dot.
    if (!item.cover) {
      ctx.beginPath();
      ctx.arc(item.x, item.y, dot + 1.2, 0, Math.PI * 2);
      ctx.fillStyle = style.halo;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(item.x, item.y, dot, 0, Math.PI * 2);
      if (item.main) { ctx.fillStyle = style.ink; ctx.fill(); }
      else { ctx.lineWidth = 1.2; ctx.strokeStyle = style.ink; ctx.stroke(); }
    }

    if (!spot) continue;
    taken.push({ x: spot.x - PAD, y: spot.y - 1, w: w + PAD * 2, h: h + 2 });
    ctx.lineWidth = 3.2;
    ctx.strokeStyle = style.halo;
    ctx.strokeText(item.name, spot.x, spot.y + h / 2);
    ctx.fillStyle = item.main ? style.ink : style.faint;
    ctx.fillText(item.name, spot.x, spot.y + h / 2);
  }

  ctx.font = style.countFont;
  ctx.textAlign = 'center';
  ctx.fillStyle = style.pinText;
  for (const p of pins) if (p.count > 1) ctx.fillText(String(p.count), p.x, p.y + 0.5);
  ctx.textAlign = 'left';
}
