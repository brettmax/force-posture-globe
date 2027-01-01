// Loads the data, builds the globe and the panels, and keeps them in step.
//
// There is one state object. Every control changes it and then calls the function that redraws
// whatever depends on it, so the globe and the text panels can never disagree.
//
// The 3D code (and the libraries it needs from a CDN) is loaded on demand further down. If
// that fails, the page still starts: the Reports and Stability tabs carry the same information.

import { HEAT_STOPS, GROUP_COLORS } from './model/palette.js';
import { makeRamp, scoreToT, rgbToHex, hexToRgb } from './model/color.js';
import { filterEvents, mergeSweeps, CATEGORIES, PIN_SIZES } from './model/events.js';
import { makePlaceIndex } from './model/places.js';
import { RAD } from './geo/math.js';
import { formatCoord, formatDate, formatCount, formatScore } from './ui/format.js';
import { h, shapeIcon, numberedPin, sizeDisc } from './ui/dom.js';
import { createPanels } from './ui/panels.js';

const $ = id => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const FILES = ['world', 'regions', 'countries', 'capitals', 'meta'];
const HINT = 'Drag to turn · scroll to zoom · click a country or a pin';

function fail(title, detail) {
  $('veil').hidden = false;
  $('veil').replaceChildren(h('p', null, h('strong', null, title), detail));
}

const loadFile = name => loadPath(`data/${name}.json`);
async function loadPath(file) {
  let response;
  try {
    response = await fetch(file);
  } catch {
    throw new Error(`${file} could not be reached. Check the connection and reload the page.`);
  }
  if (!response.ok) throw new Error(`${file} did not load (HTTP ${response.status}). Reload the page; if it keeps failing, the file is missing.`);
  return response.json();
}

// The reports come as one file per sweep, named in meta.json, so that a weekly update adds a
// file and leaves the others alone. A page given data from before that reads the single file.
async function loadReports(meta) {
  const files = meta.reports && meta.reports.files;
  if (!Array.isArray(files)) return loadFile('events');
  const paths = files.map(f => f.file);
  if (paths.some(p => typeof p !== 'string' || !/^data\/sweeps\/[\w-]+\.json$/.test(p))) throw new Error('data/meta.json names a reports file this page does not expect.');
  return mergeSweeps(await Promise.all(paths.map(loadPath)), meta.reports.hidden);
}

// On screens narrower than the three-column layout, the layers rail is a panel that slides over
// the globe and the header shows a button for it. This is set up before any data is asked for,
// so the panel is closed and the button works even if the data never arrives.
function setUpLayersRail() {
  const rail = $('layers');
  const button = $('layers-toggle');
  const narrow = matchMedia('(max-width: 1120px)');
  let open = false;
  const sync = () => {
    rail.hidden = narrow.matches && !open;
    button.setAttribute('aria-expanded', String(!rail.hidden));
  };
  button.addEventListener('click', () => {
    open = !open;
    sync();
    if (open) $('show-heat').focus();
  });
  rail.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !narrow.matches) return;
    open = false;
    sync();
    button.focus();
  });
  narrow.addEventListener('change', sync);
  sync();
}

// --- state --------------------------------------------------------------------------------------

function initialState(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  const pickSet = (list, allowed) => new Set(Array.isArray(list) ? list.filter(x => allowed.includes(x)) : allowed);
  const order = Array.isArray(s.order) && s.order.join() === 'news,heat' ? ['news', 'heat'] : ['heat', 'news'];
  return {
    stack: {
      order,
      heat: { visible: s.heatVisible !== false, opacity: clamp(Number(s.heatOpacity) || 0.8, 0.25, 1) },
      news: { visible: s.newsVisible !== false, opacity: 1 },
      base: { borders: s.borders !== false, labels: s.labels !== false },
      spacing: clamp(Number(s.spacing) || 0, 0, 1),
    },
    filters: {
      categories: pickSet(s.categories, CATEGORIES.map(c => c.id)),
      groups: pickSet(s.groups, ['us', 'allied']),
      theater: typeof s.theater === 'string' ? s.theater : 'all',
      period: typeof s.period === 'string' ? s.period : 'all',
      text: typeof s.text === 'string' ? s.text : '',
    },
    tab: ['reports', 'stability', 'sources'].includes(s.tab) ? s.tab : 'reports',
    country: typeof s.country === 'string' ? s.country : null,
    openReport: typeof s.openReport === 'string' ? s.openReport : null,
    spot: null,
    sort: { key: 'score', dir: 1 },
    countryQuery: '',
    allRegions: false,
    rotate: s.rotate === undefined ? !matchMedia('(prefers-reduced-motion: reduce)').matches : !!s.rotate,
    view: s.view && Number.isFinite(s.view.lng) && Number.isFinite(s.view.lat) && Number.isFinite(s.view.dist) ? s.view : null,
  };
}

const snapshot = (state, globe) => ({
  order: state.stack.order, heatVisible: state.stack.heat.visible, heatOpacity: state.stack.heat.opacity, newsVisible: state.stack.news.visible,
  borders: state.stack.base.borders, labels: state.stack.base.labels, spacing: state.stack.spacing,
  categories: [...state.filters.categories], groups: [...state.filters.groups], theater: state.filters.theater, period: state.filters.period, text: state.filters.text,
  tab: state.tab, country: state.country, openReport: state.openReport, rotate: state.rotate,
  view: globe ? { lng: globe.view.lng, lat: globe.view.lat, dist: globe.view.dist } : null,
});

// --- start --------------------------------------------------------------------------------------

async function start(saved) {
  setUpLayersRail();
  let files, events;
  try {
    files = await Promise.all(FILES.map(loadFile));
    events = await loadReports(files[4]);
  } catch (err) {
    fail('The data did not load', err.message);
    return;
  }
  const [topology, regions, countries, capitals, meta] = files;
  const data = {
    regions, countries, capitals, events, meta,
    countryByCode: new Map(countries.map(c => [c.code, c])),
    countryByIso: new Map(),
    regionsOf: new Map(),
    eventById: new Map(events.map(e => [e.id, e])),
  };
  // Several territories share their sovereign's ISO code; the state itself wins the lookup.
  for (const c of countries) if (c.iso3 && (!data.countryByIso.has(c.iso3) || c.status === 'state')) data.countryByIso.set(c.iso3, c);
  regions.forEach((r, i) => { if (!data.regionsOf.has(r.country)) data.regionsOf.set(r.country, []); data.regionsOf.get(r.country).push(i); });
  // One index of names for the search box and for the country table's filter.
  data.places = makePlaceIndex(countries, capitals, data.countryByIso);

  const state = initialState(saved);
  if (state.country && !data.countryByCode.has(state.country)) state.country = null;
  if (state.openReport && !data.eventById.has(state.openReport)) state.openReport = null;
  // A weekly update moves the as-of day, so a report that was open can now lie outside the
  // period that was chosen. It is closed, as it would be on changing the filter by hand.
  if (state.openReport && !filterEvents(events, state.filters, meta.asOf).some(e => e.id === state.openReport)) state.openReport = null;

  let globe = null;
  let world = null;
  let ramp = makeRamp(HEAT_STOPS.light);
  let land = [1, 1, 1];
  let filtered = null;

  // The heat layer is drawn part see-through over the land colour, so the colour a score has on
  // the globe is the ramp colour mixed with the land colour by the layer's opacity. The legend
  // and every swatch use this same mix, so they match what is drawn.
  const colorOnMap = score => {
    const c = ramp(scoreToT(score));
    const a = state.stack.heat.opacity;
    return rgbToHex(land.map((v, i) => v + (c[i] - v) * a));
  };

  const app = {
    data, state,
    colorOfScore: colorOnMap,
    filteredEvents: () => (filtered ||= filterEvents(events, state.filters, meta.asOf)),
    listedEvents: () => (state.spot ? app.filteredEvents().filter(e => state.spot.has(e.id)) : app.filteredEvents()),
    actions: null,
  };

  const openEvent = () => (state.openReport ? data.eventById.get(state.openReport) : null);
  const syncSelection = () => globe?.setSelection({ country: state.country, event: openEvent() });
  function refreshEvents() {
    filtered = null;
    globe?.setEvents(app.filteredEvents());
    panels.renderReports();
  }
  // Going somewhere on purpose stops the idle rotation, or the place would drift away again.
  function fly(lng, lat, dist, ms) {
    if (!globe) return;
    if (state.rotate) setRotate(false);
    globe.flyTo(lng, lat, dist, ms);
  }
  function flyToCountry(code) {
    const c = data.countryByCode.get(code);
    if (!globe || !c) return;
    const spread = world.spreadOf(data.regionsOf.get(code) || [], c.lng, c.lat);
    fly(c.lng, c.lat, clamp(1 + spread * RAD * 4.3, 1.28, globe.fitDist));
  }

  app.actions = {
    setTab(name) { state.tab = name; panels.showTab(name); },
    filtersChanged() {
      state.spot = null;
      filtered = null;
      if (state.openReport && !app.filteredEvents().some(e => e.id === state.openReport)) state.openReport = null;
      refreshEvents();
      syncSelection();
    },
    resetFilters() {
      // The same two Sets are refilled, never replaced: the filter chips hold on to them.
      state.filters.categories.clear();
      for (const c of CATEGORIES) state.filters.categories.add(c.id);
      state.filters.groups.clear();
      state.filters.groups.add('us').add('allied');
      state.filters.theater = 'all'; state.filters.period = 'all'; state.filters.text = '';
      state.spot = null;
      panels.syncFilterControls();
      refreshEvents();
    },
    clearSpot() { state.spot = null; panels.renderReports(); },
    toggleReport(id) {
      if (state.openReport === id) { state.openReport = null; panels.renderReports(); syncSelection(); }
      else app.actions.openReport(id, { fly: true });
    },
    openReport(id, { fly: flyThere = false } = {}) {
      const e = data.eventById.get(id);
      if (!e) return;
      if (!app.filteredEvents().includes(e)) app.actions.resetFilters(); // it was filtered out: show everything again
      if (state.spot && !state.spot.has(id)) state.spot = null;
      // Opened from a country file or the sources: the button that was pressed is about to be
      // hidden with its tab, so focus has to follow the report.
      const fromAnotherTab = !!document.activeElement?.closest?.('#panel-stability, #panel-sources');
      state.openReport = id;
      app.actions.setTab('reports');
      panels.renderReports();
      panels.revealReport(id, { focus: fromAnotherTab });
      syncSelection();
      if (flyThere && globe) fly(e.lng, e.lat, clamp(globe.view.dist, 1.5, 2.3));
    },
    // reveal: asked for from inside the panel ("All countries"), so the row that was left is
    // brought into view wherever the scrolling happens.
    selectCountry(code, { fly: flyThere = false, reveal = false } = {}) {
      state.country = code;
      state.allRegions = false;
      if (code) app.actions.setTab('stability');
      panels.renderStability({ reveal });
      syncSelection();
      if (code && flyThere) flyToCountry(code);
    },
    sortBy(key) {
      state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: 1 };
      panels.renderStability();
    },
  };
  const panels = createPanels(app);

  // --- theme: colours come from the CSS tokens, so the globe follows light and dark ---

  const root = document.documentElement;
  function paintLegend() {
    const steps = Array.from({ length: 21 }, (_, i) => `${colorOnMap(i * 5)} ${i * 5}%`);
    $('ramp').style.background = $('ramp-mini').style.background = `linear-gradient(to right, ${steps.join(', ')})`;
  }
  function applyTheme() {
    const css = getComputedStyle(root);
    const token = name => css.getPropertyValue(name).trim();
    const mode = token('--mode') === 'dark' ? 'dark' : 'light';
    ramp = makeRamp(HEAT_STOPS[mode]);
    land = hexToRgb(token('--land'));
    root.style.setProperty('--us', GROUP_COLORS[mode].us);
    root.style.setProperty('--allied', GROUP_COLORS[mode].allied);
    paintLegend();
    globe?.setTheme({
      mode,
      ocean: token('--ocean'), oceanEdge: token('--ocean-edge'), land: token('--land'),
      coast: token('--coast'), border: token('--border'), inner: token('--inner'), graticule: token('--graticule'),
      hatch: token('--hatch'), ink: token('--ink'), surface: token('--pin-ring'),
      us: GROUP_COLORS[mode].us, allied: GROUP_COLORS[mode].allied,
      heat: HEAT_STOPS[mode],
      labels: {
        ink: token('--ink'), faint: token('--ink-2'), halo: token('--label-halo'), pinText: token('--pin-text'),
        font: '600 13px "Barlow Condensed", "Arial Narrow", sans-serif',
        fontSmall: '500 12px "Barlow Condensed", "Arial Narrow", sans-serif',
        countFont: '600 11px "Barlow", "Segoe UI", sans-serif',
      },
    });
    panels.renderStability();
  }

  // --- the globe ---

  const stage = $('stage');
  const tip = $('tip');
  const readout = $('readout');

  function describe(hit) {
    if (hit.kind === 'region') {
      const r = regions[hit.index];
      const c = data.countryByCode.get(r.country);
      const deaths = r.deaths + r.deathsShared;
      const beside = !r.ownScore && r.score != null && r.score !== c.score ? ` · country ${formatScore(c.score)}` : '';
      return [
        h('span', { class: 'tip-title' }, r.name),
        r.name === c.name ? null : h('span', { class: 'tip-line' }, c.name + (r.kind ? ` · ${r.kind}` : '')),
        h('span', { class: 'tip-value' }, r.score == null ? 'No score published' : `Stability ${formatScore(r.score)}${beside}`),
        r.ownScore ? h('span', { class: 'tip-line' }, 'Scored separately by the World Bank') : null,
        deaths ? h('span', { class: 'tip-line' }, `${formatCount(deaths)} conflict ${deaths === 1 ? 'death' : 'deaths'} in 2026`) : null,
      ];
    }
    if (hit.kind === 'pins') {
      if (hit.events.length === 1) {
        const e = hit.events[0];
        return [
          h('span', { class: 'tip-line' }, `${formatDate(e.date)} · ${CATEGORIES.find(c => c.id === e.category).one}`),
          h('span', { class: 'tip-title' }, e.title),
          h('span', { class: 'tip-line' }, e.place),
        ];
      }
      return [
        h('span', { class: 'tip-title' }, `${hit.events.length} reports here`),
        hit.events.slice(0, 3).map(e => h('span', { class: 'tip-line' }, e.title)),
        hit.events.length > 3 ? h('span', { class: 'tip-line' }, `and ${hit.events.length - 3} more`) : null,
        h('span', { class: 'tip-value' }, 'Click to list them'),
      ];
    }
    return null;
  }

  function onHover(hit, e) {
    const content = hit && e && e.pointerType !== 'touch' ? describe(hit) : null;
    if (!content) { tip.hidden = true; }
    else {
      tip.replaceChildren(...content.flat().filter(Boolean));
      tip.hidden = false;
      const box = stage.getBoundingClientRect();
      const x = e.clientX - box.left, y = e.clientY - box.top;
      const w = tip.offsetWidth, hgt = tip.offsetHeight;
      tip.style.left = (x + 16 + w > box.width ? Math.max(4, x - w - 12) : x + 16) + 'px';
      tip.style.top = (y + 16 + hgt > box.height ? Math.max(4, y - hgt - 12) : y + 16) + 'px';
    }
    if (hit && hit.kind === 'pins') readout.textContent = `${formatCoord(hit.events[0].lat, hit.events[0].lng)} · ${hit.events[0].place}`;
    else if (hit && hit.lat != null) readout.textContent = `${formatCoord(hit.lat, hit.lng)} · ${hit.kind === 'region' ? data.countryByCode.get(regions[hit.index].country).name : 'Open water'}`;
    else readout.textContent = HINT;
  }

  function onPick(hit) {
    tip.hidden = true;
    if (!hit) return;
    if (hit.kind === 'pins') {
      if (hit.events.length === 1) { app.actions.openReport(hit.events[0].id, { fly: true }); return; }
      state.spot = new Set(hit.events.map(e => e.id));
      state.openReport = null;
      app.actions.setTab('reports');
      panels.renderReports();
      syncSelection();
      fly(hit.events[0].lng, hit.events[0].lat, Math.max(1.25, globe.view.dist * 0.6), 700);
    } else if (hit.kind === 'region') {
      app.actions.selectCountry(regions[hit.index].country);
    } else if (state.country) {
      app.actions.selectCountry(null);
    }
  }

  function setRotate(on) {
    state.rotate = on;
    $('rotate').setAttribute('aria-pressed', String(on));
    globe?.setAutoRotate(on);
  }

  try {
    const [{ buildWorld }, { Globe }] = await Promise.all([import('./globe/world.js'), import('./globe/globe.js')]);
    world = buildWorld(topology, regions);
    globe = new Globe({
      stage, canvas: $('globe'), labelCanvas: $('labels'), halo: $('halo'), world, regions, capitals,
      onHover, onPick,
      onInteract: () => { tip.hidden = true; if (state.rotate) setRotate(false); },
    });
    if (state.view) Object.assign(globe.view, state.view), (globe.zoomed = true);
  } catch (err) {
    console.error(err);
    world = null;
    globe = null;
    if (err && err.name === 'MapMismatch') fail('The globe could not be drawn', 'The map files of this page are out of step with each other, so the page has to be updated as a whole. The Reports and Stability tabs still list everything.');
    else fail('The globe could not start', 'A 3D library did not load, or this browser does not provide WebGL. The Reports and Stability tabs still list everything the globe shows.');
  }

  // --- layer controls ---

  const stackEl = $('stack');
  function applyStack() {
    const [top, below] = state.stack.order;
    const row = name => stackEl.querySelector(`[data-layer="${name}"]`);
    // Rows move only when the order really changed. Moving a row takes it out of the page for a
    // moment, which would drop focus from the checkbox or slider being used inside it.
    if (stackEl.firstElementChild !== row(top)) stackEl.prepend(row(top), row(below));
    $('order-' + top).textContent = 'Top';
    $('order-' + below).textContent = 'Below';
    $('swap').textContent = top === 'heat' ? 'Put reports on top' : 'Put the heatmap on top';
    globe?.setStack(state.stack);
  }
  const bindCheck = (id, set) => { $(id).addEventListener('change', e => { set(e.target.checked); applyStack(); }); };
  $('show-heat').checked = state.stack.heat.visible;
  $('show-news').checked = state.stack.news.visible;
  $('show-borders').checked = state.stack.base.borders;
  $('show-labels').checked = state.stack.base.labels;
  $('heat-opacity').value = Math.round(state.stack.heat.opacity * 100);
  $('spacing').value = Math.round(state.stack.spacing * 100);
  bindCheck('show-heat', v => { state.stack.heat.visible = v; });
  bindCheck('show-news', v => { state.stack.news.visible = v; });
  bindCheck('show-borders', v => { state.stack.base.borders = v; });
  bindCheck('show-labels', v => { state.stack.base.labels = v; });
  $('heat-opacity').addEventListener('input', e => { state.stack.heat.opacity = e.target.value / 100; applyStack(); paintLegend(); });
  $('heat-opacity').addEventListener('change', () => panels.renderStability()); // the swatches follow once the slider is let go
  $('spacing').addEventListener('input', e => { state.stack.spacing = e.target.value / 100; applyStack(); });
  $('swap').addEventListener('click', () => { state.stack.order.reverse(); applyStack(); });
  $('rotate').addEventListener('click', () => setRotate(!state.rotate));
  $('reset').addEventListener('click', () => globe?.resetView());
  // Zooming with the buttons is using the globe, so it stops the idle rotation like a drag does.
  const zoom = factor => { if (state.rotate) setRotate(false); globe?.zoomBy(factor); };
  $('zoom-in').addEventListener('click', () => zoom(0.75));
  $('zoom-out').addEventListener('click', () => zoom(1 / 0.75));

  // --- search: countries and capitals by name, with accents and case folded away ---

  $('places').replaceChildren(...data.places.labels.map(label => h('option', { value: label })));

  const searchBox = $('search');
  const searchStatus = $('search-status');
  // The status line stays in the page while it is empty, so a screen reader hears each message.
  const say = message => { searchStatus.textContent = message; };
  // What the box held when a search last acted. Enter leaves the box "edited" in the browser's
  // eyes, so it reports a change when focus leaves; that must not run the same search again
  // and undo whatever was selected in between.
  let handled = null;
  // guess: Enter was pressed, so the start of a name is accepted when it can only mean one place.
  // Leaving the box, or picking from the list, acts on a whole name only: half-typed text is
  // never guessed at.
  function goTo(text, guess) {
    say('');
    const typed = String(text).trim();
    if (!typed) return;
    const { place, count } = data.places.find(typed, guess);
    if (!place) {
      if (guess) say(count ? `${count} places match “${typed}”. Type more of the name, or pick one from the list.` : `No country or capital matches “${typed}”.`);
      return;
    }
    searchBox.value = handled = place.label;
    if (place.kind === 'capital') { app.actions.selectCountry(place.country); fly(place.lng, place.lat, 1.6); }
    else app.actions.selectCountry(place.country, { fly: true });
  }
  searchBox.addEventListener('change', e => { if (e.target.value !== handled) goTo(e.target.value, false); });
  searchBox.addEventListener('input', () => { say(''); handled = null; });
  searchBox.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); goTo(e.target.value, true); } });

  // --- legend for the pins ---

  $('key-shapes').replaceChildren(
    shapeIcon('concentration'), h('span', null, 'Concentration'),
    shapeIcon('movement'), h('span', null, 'Movement; a dashed line runs from where it began'),
    shapeIcon('planned'), h('span', null, 'Planned action'),
    shapeIcon('concentration', 'var(--us)'), h('span', null, 'United States forces involved'),
    shapeIcon('concentration', 'var(--allied)'), h('span', null, 'Allied forces only'),
    numberedPin('var(--ink)'), h('span', null, 'Several reports in one place; this colour when they mix both kinds'));
  $('key-sizes').replaceChildren(...[...PIN_SIZES].reverse().flatMap(s => [sizeDisc(s.r), h('span', null, s.label)]));

  // --- first draw ---

  $('stamp').textContent = `As of ${formatDate(meta.asOf)}`;
  applyTheme();
  applyStack();
  panels.showTab(state.tab);
  refreshEvents();
  // The sources text depends on the shape of meta.json. If the page and its data are ever out
  // of step, that one panel says so; it must not keep the globe behind the loading screen.
  try { panels.renderSources(); }
  catch (err) { console.error(err); $('panel-sources').replaceChildren(h('div', { class: 'prose' }, h('p', null, 'The sources text could not be drawn: the page and its data files are out of step.'))); }
  syncSelection();
  setRotate(state.rotate && !!globe);
  if (globe) $('veil').hidden = true;

  // Web fonts change the width of every label: redraw once they are in.
  document.fonts?.ready.then(() => { if (globe) globe.dirty = true; });
  new MutationObserver(applyTheme).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  // Keep what the viewer set up when the page is republished under them.
  window.claude?.hot?.snapshot?.(() => snapshot(state, globe));
}

if (window.claude?.hot?.ready) window.claude.hot.ready(start);
else start(window.claude?.hot?.data ?? {});
