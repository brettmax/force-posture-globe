// The right-hand rail: the report list, the stability table and country files, and the sources.
// Everything the globe shows is also here as text, so the page works without the map.

import { h, shapeIcon, sparkline } from './dom.js';
import { CATEGORIES, THEATERS, PERIODS, groupOf } from '../model/events.js';
import { formatDate, formatWindow, formatCoord, formatCount, formatScore, foldText } from './format.js';
import { PENALTY, conflictShare } from '../model/stability.js';

const PRECISION_NOTE = { sea: 'representative point at sea', region: 'representative point for the region', country: 'representative point for the country' };
const SOURCE_KIND = { official: 'official release', wire: 'wire service', press: 'press' };
const REGIONS_SHOWN = 10;
const YEARS = ['2020', '2021', '2022', '2023', '2024', '2025'];

export function createPanels(app) {
  const { data, state, actions } = app;
  const panels = { reports: document.getElementById('panel-reports'), stability: document.getElementById('panel-stability'), sources: document.getElementById('panel-sources') };
  const tabs = { reports: document.getElementById('tab-reports'), stability: document.getElementById('tab-stability'), sources: document.getElementById('tab-sources') };

  // --- tabs -------------------------------------------------------------------------------------

  const tabNames = Object.keys(tabs);
  function showTab(name) {
    for (const n of tabNames) {
      const on = n === name;
      tabs[n].setAttribute('aria-selected', String(on));
      tabs[n].tabIndex = on ? 0 : -1;
      panels[n].hidden = !on;
    }
  }
  tabNames.forEach((name, i) => {
    tabs[name].addEventListener('click', () => actions.setTab(name));
    tabs[name].addEventListener('keydown', e => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!step) return;
      const next = tabNames[(i + step + tabNames.length) % tabNames.length];
      actions.setTab(next);
      tabs[next].focus();
    });
  });

  // Rebuilding a panel destroys the button that was just pressed. Each control carries a key, and
  // after a rebuild focus returns to the control with the same key, or to the control a stated
  // fallback picks. Returns the control that took focus, if any.
  function rebuild(panel, render, fallback) {
    const active = document.activeElement;
    const key = active && panel.contains(active) ? active.closest('[data-focus]')?.dataset.focus : null;
    render();
    if (!key) return null;
    const find = k => (k ? [...panel.querySelectorAll('[data-focus]')].find(el => el.dataset.focus === k) || null : null);
    const target = find(key) || (fallback ? fallback(key, find) : null);
    target?.focus({ preventScroll: true });
    return target || null;
  }

  // --- reports ----------------------------------------------------------------------------------

  const actorName = code => data.countryByIso.get(code)?.name || (code === 'XKX' ? 'Kosovo' : code);
  const groupColor = e => `var(--${groupOf(e)})`;
  const shortPlace = e => e.place.replace(/\s*[(;].*$/, '');

  const chip = (id, label, checked, icon, onChange) => h('label', { class: 'chip' },
    h('input', { type: 'checkbox', id, checked, onchange: e => onChange(e.target.checked) }), icon, h('span', null, label));
  const dot = name => h('span', { class: 'dot', style: { background: `var(--${name})`, borderColor: 'transparent', borderRadius: '50%' } });
  // The Set is looked up when the chip is used, not when it is built: "Clear the filters"
  // must leave the chips wired to the live filters.
  const toggleIn = (key, value) => on => { if (on) state.filters[key].add(value); else state.filters[key].delete(value); actions.filtersChanged(); };

  const theaterSelect = h('select', { id: 'filter-theater', 'aria-label': 'Theater', onchange: e => { state.filters.theater = e.target.value; actions.filtersChanged(); } },
    h('option', { value: 'all' }, 'All theaters'),
    THEATERS.map(t => h('option', { value: t.id, selected: state.filters.theater === t.id }, `${t.label} (${t.command})`)));
  const periodSelect = h('select', { id: 'filter-period', 'aria-label': 'Period', onchange: e => { state.filters.period = e.target.value; actions.filtersChanged(); } },
    PERIODS.map(p => h('option', { value: p.id, selected: state.filters.period === p.id }, p.label)));
  const textInput = h('input', { type: 'search', id: 'filter-text', placeholder: 'Filter by word, unit or place', 'aria-label': 'Filter reports by word, unit or place', value: state.filters.text, dataset: { focus: 'filter-text' },
    oninput: e => { state.filters.text = e.target.value; actions.filtersChanged(); } });
  const filterForm = h('form', { class: 'filters', onsubmit: e => e.preventDefault() },
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Type of report' },
      CATEGORIES.map(c => chip('filter-' + c.id, c.label, state.filters.categories.has(c.id), shapeIcon(c.id), toggleIn('categories', c.id)))),
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Whose forces' },
      chip('filter-us', 'US forces involved', state.filters.groups.has('us'), dot('us'), toggleIn('groups', 'us')),
      chip('filter-allied', 'Allied forces only', state.filters.groups.has('allied'), dot('allied'), toggleIn('groups', 'allied'))),
    h('div', { class: 'filter-row' }, theaterSelect, periodSelect),
    textInput);
  const listHead = h('div', { class: 'list-head', 'aria-live': 'polite' });
  const list = h('ol', { class: 'reports' });
  panels.reports.append(filterForm, listHead, list);

  function fact(term, value) { return value ? [h('dt', null, term), h('dd', null, value)] : []; }
  // Source addresses come from the web. Only an https address becomes a link; anything else is
  // shown as plain text.
  const outLink = (url, text) => (typeof url === 'string' && /^https:\/\//i.test(url) ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, text) : text);

  function reportBody(e) {
    const category = CATEGORIES.find(c => c.id === e.category);
    const umbrella = e.framework && !['national', 'bilateral'].includes(e.framework) ? e.framework : null;
    // A NATO- or EU-owned asset has no national actors: the organisation is the force.
    const forces = e.actors.length ? e.actors.map(actorName).join(', ') + (umbrella ? ` (${umbrella})` : '') : umbrella;
    const where = `${e.place} · ${formatCoord(e.lat, e.lng)}` + (PRECISION_NOTE[e.precision] ? `, ${PRECISION_NOTE[e.precision]}` : '');
    const source = h('p', { class: 'source' }, 'Source: ', outLink(e.source.url, e.source.publisher),
      e.source.date ? `, ${formatDate(e.source.date)}` : '', ` (${SOURCE_KIND[e.source.type]})`,
      e.more.length ? ['. Also: ', e.more.map((m, i) => [i ? ', ' : '', outLink(m.url, m.publisher)])] : '', '.');
    const checked = e.checked === 'confirmed' ? 'Checked against the source and confirmed.' : e.checked === 'corrected' ? 'Checked against the source and corrected.' : 'Not yet checked against the source.';
    return h('div', { class: 'report-body' },
      h('p', { class: 'summary' }, e.summary),
      h('dl', { class: 'facts' },
        fact('Type', `${category.one} · ${e.activity} · ${e.status}`),
        fact('Forces', forces),
        fact('Troops', e.troopsText || (e.troops ? formatCount(e.troops) : null)),
        fact('Units', e.units),
        fact('When', formatWindow(e.windowStart, e.windowEnd)),
        fact('Where', where),
        fact('From', e.originName)),
      source,
      h('p', { class: 'note' }, `${checked} Confidence: ${e.confidence}.`),
      e.note ? h('p', { class: 'update' }, 'Since then: ', e.note) : null);
  }

  function reportItem(e) {
    const open = state.openReport === e.id;
    return h('li', { class: 'report' + (open ? ' is-open' : ''), dataset: { id: e.id } },
      h('button', { class: 'report-head', type: 'button', 'aria-expanded': String(open), dataset: { focus: 'report:' + e.id }, onclick: () => actions.toggleReport(e.id) },
        h('span', { class: 'dateline' }, shapeIcon(e.category, groupColor(e)), `${formatDate(e.date)} · ${shortPlace(e)}`),
        h('span', { class: 'headline' }, e.title)),
      open ? reportBody(e) : null);
  }

  function drawReports() {
    const shown = app.listedEvents();
    const total = data.events.length;
    document.getElementById('tab-reports-count').textContent = String(app.filteredEvents().length);
    if (state.spot) {
      listHead.replaceChildren(h('span', null, `${shown.length} ${shown.length === 1 ? 'report' : 'reports'} at this spot`),
        h('button', { class: 'link-btn', type: 'button', dataset: { focus: 'all-reports' }, onclick: () => actions.clearSpot() }, 'Show the full list'));
    } else {
      listHead.replaceChildren(h('span', null, `${shown.length} of ${total} reports, newest first`));
    }
    if (!shown.length) {
      list.replaceChildren(h('li', { class: 'empty' },
        h('p', null, 'No reports match these filters.'),
        h('button', { class: 'text-btn', type: 'button', dataset: { focus: 'clear-filters' }, onclick: () => actions.resetFilters() }, 'Clear the filters')));
      return;
    }
    list.replaceChildren(...shown.map(reportItem));
  }
  // After "Show the full list" or "Clear the filters" the button is gone: focus goes to the first
  // report. Not to the filter box: focusing a text field brings up a phone's keyboard.
  const renderReports = () => rebuild(panels.reports, drawReports, key => (key === 'all-reports' || key === 'clear-filters' ? list.querySelector('.report-head') : null));

  function syncFilterControls() {
    for (const c of CATEGORIES) document.getElementById('filter-' + c.id).checked = state.filters.categories.has(c.id);
    document.getElementById('filter-us').checked = state.filters.groups.has('us');
    document.getElementById('filter-allied').checked = state.filters.groups.has('allied');
    theaterSelect.value = state.filters.theater;
    periodSelect.value = state.filters.period;
    textInput.value = state.filters.text;
  }

  // focus: the report was opened from another tab, whose button is now hidden.
  function revealReport(id, { focus = false } = {}) {
    const row = list.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    if (focus) row.querySelector('.report-head')?.focus({ preventScroll: true });
  }

  // --- stability ----------------------------------------------------------------------------------

  const change = c => (c.history && c.history[0] != null && c.history[5] != null ? c.history[5] - c.history[0] : null);
  const COLUMNS = [
    { key: 'name', label: 'Country', get: c => c.name },
    { key: 'score', label: 'Score', num: true, get: c => c.score },
    { key: 'regionLow', label: 'Lowest region', num: true, get: c => c.regionLow },
    { key: 'change', label: 'Since 2020', num: true, get: change },
  ];
  // A swatch of the colour the score has on the globe, beside the number it stands for.
  const swatch = score => h('span', { class: 'dot', style: { background: app.colorOfScore(score) } });

  function scoreCell(score) {
    return h('td', { class: 'num' }, score == null ? '–' : [swatch(score), formatScore(score)]);
  }

  function drawTable() {
    const query = foldText(state.countryQuery);
    const column = COLUMNS.find(c => c.key === state.sort.key) || COLUMNS[1];
    // The filter answers to the same other names as the search box: "turkey" finds Türkiye.
    const rows = data.countries.filter(c => data.places.matchesCountry(c, query)).sort((a, b) => {
      const x = column.get(a), y = column.get(b);
      if (x == null && y == null) return a.name.localeCompare(b.name);
      if (x == null) return 1;   // countries with no value always sink to the bottom
      if (y == null) return -1;
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * state.sort.dir || a.name.localeCompare(b.name);
    });
    const head = h('tr', null, COLUMNS.map(c => h('th', { class: c.num ? 'num' : null, scope: 'col', 'aria-sort': state.sort.key === c.key ? (state.sort.dir > 0 ? 'ascending' : 'descending') : null },
      h('button', { type: 'button', dataset: { focus: 'sort:' + c.key }, onclick: () => actions.sortBy(c.key) }, c.label, state.sort.key === c.key ? (state.sort.dir > 0 ? ' ↑' : ' ↓') : ''))));
    const body = rows.map(c => {
      const delta = change(c);
      return h('tr', { onclick: () => actions.selectCountry(c.code, { fly: true }) },
        h('td', null, h('button', { class: 'name-btn', type: 'button', dataset: { focus: 'row:' + c.code } }, c.name)),
        scoreCell(c.score), scoreCell(c.regionLow),
        h('td', { class: 'num' }, delta == null ? '–' : (delta > 0 ? '+' : delta < 0 ? '−' : '') + Math.abs(delta).toFixed(1)));
    });
    const finder = h('div', { class: 'finder' },
      h('input', { type: 'search', id: 'country-filter', placeholder: 'Filter countries', 'aria-label': 'Filter countries by name', value: state.countryQuery, dataset: { focus: 'country-filter' },
        oninput: e => { state.countryQuery = e.target.value; const at = e.target.selectionStart; renderStability(); document.getElementById('country-filter').setSelectionRange(at, at); } }));
    panels.stability.replaceChildren(finder,
      rows.length ? h('table', { class: 'scores' }, h('caption', { class: 'visually-hidden' }, 'Stability scores by country'), h('thead', null, head), h('tbody', null, body))
        : h('div', { class: 'empty' }, h('p', null, `No country matches “${state.countryQuery}”.`)));
  }

  function scoreNote(c) {
    if (c.scoreFrom === 'own') return null;
    const other = c.scoreOf ? data.countryByCode.get(c.scoreOf)?.name || c.scoreOf : null;
    if (c.scoreFrom === 'sovereign') return `The World Bank publishes no separate score for ${c.name}, so it is shown with ${other}'s.`;
    if (c.scoreFrom === 'parent') return `${c.name} runs its own administration but has no separate World Bank score, so it starts from ${other}'s.`;
    return `The World Bank publishes no Political Stability score for ${c.name}. Its regions are hatched on the globe.`;
  }

  function statusNote(c) {
    if (c.status === 'territory') return `Territory of ${data.countryByCode.get(c.sovereign)?.name || 'another state'}.` + (c.contested ? ' Its sovereignty is disputed.' : '');
    if (c.status === 'limited') return 'Self-governing. Few or no countries recognise it as a state.';
    if (c.status === 'partial') return 'Recognised as a state by many countries, but not by all.';
    if (c.status === 'undetermined') return 'Status undetermined or disputed.';
    return null;
  }

  function regionRow(r) {
    const deaths = r.deaths + r.deathsShared;
    const note = deaths ? `${formatCount(deaths)} conflict ${deaths === 1 ? 'death' : 'deaths'} in 2026` + (r.conflict ? `: ${r.conflict}` : '') : r.ownScore ? 'Scored separately by the World Bank' : null;
    return h('li', { class: 'bar-item' },
      h('div', { class: 'bar-row' },
        h('span', null, r.name),
        h('span', { class: 'bar-track', 'aria-hidden': 'true' }, r.score == null ? null : h('span', { class: 'bar-fill', style: { width: Math.max(2, r.score) + '%' } })),
        h('span', { class: 'val' }, r.score == null ? '–' : [swatch(r.score), formatScore(r.score)])),
      note ? h('p', { class: 'bar-note' }, note) : null);
  }

  function drawCountry(c) {
    const regions = data.regionsOf.get(c.code).map(i => data.regions[i]).sort((a, b) => (a.score ?? 999) - (b.score ?? 999) || a.name.localeCompare(b.name));
    const capitals = data.capitals.filter(k => k.country === c.code);
    const here = data.events.filter(e => e.country === c.code);
    // Several territories are filed under their sovereign's ISO code; only the state itself
    // lists what its forces are doing elsewhere.
    const ownsIso = c.iso3 && data.countryByIso.get(c.iso3) === c;
    const elsewhere = ownsIso ? data.events.filter(e => e.country !== c.code && e.actors.includes(c.iso3)) : [];
    const all = state.allRegions;
    const shownRegions = all ? regions : regions.slice(0, REGIONS_SHOWN);
    const scored = c.history ? c.history.map((v, i) => (v == null ? null : `${YEARS[i]}: ${formatScore(v)}`)).filter(Boolean) : [];
    const mini = events => h('div', { class: 'mini-reports' }, events.slice(0, 8).map(e =>
      h('button', { type: 'button', dataset: { focus: 'mini:' + e.id }, onclick: () => actions.openReport(e.id, { fly: true }) },
        h('span', { class: 'dateline' }, shapeIcon(e.category, groupColor(e)), `${formatDate(e.date)} · ${shortPlace(e)}`), e.title)),
      events.length > 8 ? h('p', { class: 'note' }, `and ${events.length - 8} more in the Reports tab.`) : null);

    panels.stability.replaceChildren(h('div', { class: 'file' },
      h('div', null, h('button', { class: 'link-btn', type: 'button', dataset: { focus: 'back' }, onclick: () => actions.selectCountry(null, { reveal: true }) }, 'All countries')),
      h('div', null,
        h('h3', null, c.name),
        capitals.length ? h('p', { class: 'note' }, capitals.map((k, i) => `${i ? '; ' : ''}${k.name} (${k.role.charAt(0).toLowerCase() + k.role.slice(1)})`).join('')) : null,
        statusNote(c) ? h('p', { class: 'note' }, statusNote(c)) : null),
      h('div', { class: 'figure-row' },
        h('div', { class: 'figure' }, c.score == null ? '–' : [swatch(c.score), formatScore(c.score)]),
        h('div', { class: 'figure-side' },
          h('span', null, 'World Bank Political Stability, 2025'),
          c.low != null ? h('span', null, `90% range ${c.low.toFixed(0)} to ${c.high.toFixed(0)} · estimate ${c.estimate > 0 ? '+' : ''}${c.estimate.toFixed(2)}`) : null,
          scored.length ? h('span', null, `${scored[0]} → ${scored[scored.length - 1]}`) : null),
        c.history ? sparkline(c.history, { label: `Score by year. ${scored.join(', ')}.` }) : null),
      scoreNote(c) ? h('p', { class: 'update' }, scoreNote(c)) : null,
      c.deaths ? h('p', { class: 'note' }, `${formatCount(c.deaths)} conflict ${c.deaths === 1 ? 'death' : 'deaths'} recorded in 2026` +
        (c.deathsCountryOnly ? `, of which ${formatCount(c.deathsCountryOnly)} ${c.deathsCountryOnly === 1 ? 'is known only at country level and is' : 'are known only at country level and are'} shared among the regions below.` : '.')) : null,
      h('div', null,
        h('h4', { class: 'eyebrow' }, regions.length > 1 ? `${regions.length} regions, least stable first` : 'Region'),
        h('ul', { class: 'bars' }, shownRegions.map(regionRow)),
        regions.length > REGIONS_SHOWN ? h('button', { class: 'link-btn', type: 'button', dataset: { focus: 'regions' }, onclick: () => { state.allRegions = !all; renderStability(); } }, all ? 'Show fewer' : `Show all ${regions.length} regions`) : null),
      here.length ? h('div', null, h('h4', { class: 'eyebrow' }, `Reports located here (${here.length})`), mini(here)) : null,
      elsewhere.length ? h('div', null, h('h4', { class: 'eyebrow' }, `Its forces elsewhere (${elsewhere.length})`), mini(elsewhere)) : null,
      !here.length && !elsewhere.length ? h('p', { class: 'note' }, 'No reports in this snapshot are located here or involve its forces.') : null));
  }

  let lastCountry = null;
  function renderStability({ reveal = false } = {}) {
    const c = state.country && data.countryByCode.get(state.country);
    const now = c ? c.code : null;
    const back = lastCountry;
    // Opening a country from the table moves focus to "All countries"; going back returns it to
    // that country's row. When a filter has hidden the row it goes to the table's first heading,
    // and when the filter matches nothing at all, to the filter itself.
    const target = rebuild(panels.stability, () => (c ? drawCountry(c) : drawTable()),
      (key, find) => (key.startsWith('row:') ? find('back') : key === 'back' ? find('row:' + back) || find('sort:name') || find('country-filter') : null));
    // A country file opens at its top. Going back to the table shows the row that was left.
    // A redraw of the same view (a sort, a filter, a new opacity) keeps its place.
    if (now && now !== back) panels.stability.scrollTop = 0;
    else if (!now && back) {
      const row = [...panels.stability.querySelectorAll('[data-focus]')].find(el => el.dataset.focus === 'row:' + back);
      if (!row) panels.stability.scrollTop = 0;
      // Asked for from inside the panel: bring the row to the reader, wherever the scrolling
      // happens. Asked for from the globe (a click on open sea): only the panel's own scroll
      // moves, so that on a narrow screen the page does not jump away from the globe. The
      // request says which it is; focus cannot, since some browsers do not focus a pressed button.
      else if (reveal || target === row) row.scrollIntoView({ block: 'center' });
      else panels.stability.scrollTop = Math.max(0, row.getBoundingClientRect().top - panels.stability.getBoundingClientRect().top + panels.stability.scrollTop - panels.stability.clientHeight / 2);
    }
    lastCountry = now;
  }

  // --- sources ------------------------------------------------------------------------------------

  function renderSources() {
    const m = data.meta;
    const u = m.stability.ucdp, r = m.reports;
    const pct = d => Math.round(conflictShare(d) * 100) + '%';
    const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
    // The reports arrive in sweeps of public reporting, one a week once a refresh is scheduled.
    // "sweeps" counts those that still have a report shown; "sweepsRun" counts every one built.
    const life = r.life;
    const origin = r.sweeps > 1
      ? (r.firstSweep === r.lastSweep
        ? `They come from ${r.sweeps} sweeps of public reporting, all on ${formatDate(r.firstSweep)}.`
        : `They come from ${r.sweeps} sweeps of public reporting, from ${formatDate(r.firstSweep)} to ${formatDate(r.lastSweep)}.`)
      : `They come from one sweep of public reporting, on ${formatDate(r.firstSweep)}.`;
    const nothingNew = r.latest.shown === 0 ? ` The latest sweep, on ${formatDate(r.latest.date)}, added nothing that is shown here.` : '';
    panels.sources.replaceChildren(h('div', { class: 'prose' },
      h('p', null, `Military reports as of ${formatDate(m.asOf)}; the stability layer carries its own dates below. The page shows the data it was last given and fetches nothing live.`),
      h('div', null, h('h3', { class: 'eyebrow' }, 'Military reports'),
        h('p', null, `${r.published} reports of United States and allied forces: where they are concentrated, where they moved, and what has been announced. ${origin}${nothingNew} Each was checked by a second pass that tried to refute it against its source.`),
        h('p', null, `A report stays for ${life.reportDays} days after its date, and a force level for ${life.forceLevelDays}. One that states a date still ahead, an end date or the start of something planned, stays until ${life.graceDays} days after that date if that is later, for ${life.maxDays} days at most. A newer report about the same force or plan replaces the older one. The oldest shown is from ${formatDate(r.since)}.`),
        r.sweepsRun > r.sweeps ? h('p', null, `The count below covers the ${r.sweeps === 1 ? 'one sweep that still has' : r.sweeps + ' sweeps that still have'} a report on the globe, out of ${r.sweepsRun} run.`) : null,
        h('table', null, h('tbody', null,
          h('tr', null, h('td', null, 'Collected'), h('td', null, formatCount(r.collected))),
          h('tr', null, h('td', null, 'Confirmed as written'), h('td', null, formatCount(r.confirmed))),
          h('tr', null, h('td', null, 'Corrected against the source'), h('td', null, formatCount(r.corrected))),
          h('tr', null, h('td', null, 'Rejected, overtaken by events or set aside'), h('td', null, formatCount(r.rejected + r.unverified + r.stale + r.setAside + (r.checked ? r.unchecked : 0)))),
          h('tr', null, h('td', null, 'Dropped for an unusable link, date or place'), h('td', null, formatCount(r.unusable + r.postDated))),
          h('tr', null, h('td', null, 'Folded into another report of the same thing'), h('td', null, formatCount(r.duplicates))),
          h('tr', null, h('td', null, 'Replaced by a newer report'), h('td', null, formatCount(r.superseded))),
          h('tr', null, h('td', null, 'No longer shown because of their age'), h('td', null, formatCount(r.aged))),
          h('tr', null, h('td', null, 'Shown on the globe'), h('td', null, formatCount(r.published))))),
        r.checked ? null : h('p', { class: 'update' }, `${formatCount(r.unchecked)} of the reports shown have not been through the second check yet.`),
        h('p', null, 'Only what a source states is shown. A pin at sea, or for a whole country or region, is a representative point, not a reported position. “Allied” means NATO members, United States treaty allies in the Pacific, and partners acting alongside them.')),
      h('div', null, h('h3', { class: 'eyebrow' }, 'Stability score'),
        h('p', null, 'Country score: ', link('https://www.worldbank.org/en/publication/worldwide-governance-indicators', 'World Bank Worldwide Governance Indicators'), `, Political Stability, on a scale of 0 to 100 where higher is more stable. Data year ${m.stability.worldBank.dataYear}, updated ${formatDate(m.stability.worldBank.updated)}. It measures the perceived likelihood of political instability and politically motivated violence, so a tightly controlled state can score well.`),
        h('p', null, 'Regional score: the country score, reduced for conflict deaths recorded in that region between ', formatDate(u.firstDay), ' and ', formatDate(u.lastDay), ' by the ', link('https://ucdp.uu.se/downloads/', 'Uppsala Conflict Data Program'), ' (Candidate Events Dataset 26.0). A region keeps'),
        h('p', null, h('strong', null, `country score × (1 − ${PENALTY.sharePerTenfold} × log10(1 + deaths ÷ ${PENALTY.deathsAtOnset}))`), `, and never less than ${Math.round((1 - PENALTY.maxShare) * 100)}% of the country score.`),
        h('table', null, h('tbody', null, [5, 50, 500, 5000, 50000].map(d => h('tr', null, h('td', null, `${formatCount(d)} deaths`), h('td', null, `loses ${pct(d)}`))))),
        h('p', null, `${formatCount(u.placed)} events with ${formatCount(u.placedDeaths)} deaths were placed in a region; ${formatCount(u.movedAcrossBorder)} of them fell just across a border on this map and were moved to the country the dataset files them under${u.movedByName ? `, and ${formatCount(u.movedByName)} more are counted in the region the dataset itself names, where this map draws the line between two regions elsewhere` : ''}. ${formatCount(u.countryOnlyDeaths)} deaths are recorded only at country level, most of them in the Russia–Ukraine war, and are shared among that country's regions in proportion to the deaths that could be located. ${formatCount(u.excludedStatus)} events that the dataset itself flags as doubtful on death counts, location or sourcing are left out.`),
        h('p', null, 'French Guiana, Martinique and Réunion are drawn as regions of France and start from their own World Bank scores.'),
        h('p', { class: 'update' }, 'The regional adjustment is this page’s own arithmetic, built to show where inside a country the violence is. It is not an official index, and it only sees organised violence that caused deaths.')),
      h('div', null, h('h3', { class: 'eyebrow' }, 'Borders and capitals'),
        h('p', null, link('https://www.naturalearthdata.com/', 'Natural Earth'), ` states and provinces at 1:10 million, simplified to ${formatCount(m.stability.regions)} regions. In fifteen countries whose units are districts or municipalities, they are merged into the larger divisions people know. Capitals are Natural Earth’s, corrected for capitals that have moved or been renamed.`),
        h('p', null, 'Lines follow Natural Earth’s de facto boundaries, with Crimea and Sevastopol shown with Ukraine. They are not an endorsement of any claim.')),
      h('div', null, h('h3', { class: 'eyebrow' }, 'Not covered'),
        h('ul', null,
          h('li', null, 'The World Bank publishes no score for Western Sahara, the Vatican or Antarctica.'),
          h('li', null, 'Forces of states that are not United States allies appear only as context in a report’s summary.'),
          h('li', null, 'Tensions that have not caused recorded deaths do not lower a regional score.')))));
  }

  return { showTab, renderReports, renderStability, renderSources, syncFilterControls, revealReport };
}
