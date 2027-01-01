// Finding a country or a capital from what someone typed.

import { foldText } from '../ui/format.js';

// Other names people type for a country, mapped to this map's country codes.
export const COUNTRY_ALIASES = {
  usa: 'USA', us: 'USA', 'united states of america': 'USA', america: 'USA',
  uk: 'GBR', britain: 'GBR', 'great britain': 'GBR',
  turkey: 'TUR', 'ivory coast': 'CIV', czechia: 'CZE', uae: 'ARE', burma: 'MMR',
  drc: 'COD', 'dr congo': 'COD', 'congo kinshasa': 'COD', 'congo brazzaville': 'COG',
  holland: 'NLD', 'east timor': 'TLS', 'cape verde': 'CPV', swaziland: 'SWZ', macedonia: 'MKD',
  'holy see': 'VAT', 'west bank': 'PSX', gaza: 'PSX',
};
export const CAPITAL_ALIASES = { kiev: 'Kyiv', washington: 'Washington, D.C.', 'washington dc': 'Washington, D.C.', peking: 'Beijing' };

const startsAWord = (name, query) => name.startsWith(query) || name.includes(' ' + query);

// countries: [{ code, name, iso3 }]; capitals: [{ name, country, lng, lat }];
// byIso: Map of ISO code -> the country that answers to it.
// A place is { label, kind: 'country' | 'capital', country, lng?, lat? }.
export function makePlaceIndex(countries, capitals, byIso) {
  const nameOf = new Map(countries.map(c => [c.code, c.name]));
  const whole = new Map();    // a full name, another name or a list label, folded -> place
  const tight = new Map();    // the same keys with the spaces taken out: "cotedivoire", "ndjamena"
  const short = new Map();    // other names of three letters or fewer ("uk", "us", "uae") -> place
  const names = [];           // [folded name, place, own]: what the start of a word is looked for in;
                              // own is true for the place's real name, false for another name for it
  const listed = [];          // [folded list label, place]
  const codes = new Map();    // 'DEU' -> place
  const aliases = new Map();  // country code -> its folded other names
  const add = (name, place, searchable, own) => {
    const key = foldText(name);
    if (!key) return;
    if (!whole.has(key)) whole.set(key, place);
    const squeezed = key.replace(/ /g, '');
    if (!tight.has(squeezed)) tight.set(squeezed, place);
    if (searchable) names.push([key, place, own]);
  };
  const ofCountry = new Map();
  for (const c of countries) {
    const place = { label: c.name, kind: 'country', country: c.code };
    ofCountry.set(c.code, place);
    add(c.name, place, true, true);
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
    if (!ofCountry.has(code)) continue;
    const key = foldText(alias);
    // Two or three letters are also how other names begin ("uk" starts Ukraine), so a short
    // name is kept apart: it only counts when typed in capitals or sent with Enter.
    if (key.length <= 3) short.set(key, ofCountry.get(code));
    else add(alias, ofCountry.get(code), true, false);
    if (!aliases.has(code)) aliases.set(code, []);
    aliases.get(code).push(key);
  }
  for (const [iso, c] of byIso) if (ofCountry.has(c.code)) codes.set(String(iso).toUpperCase(), ofCountry.get(c.code));
  const ofCapital = new Map();
  for (const k of capitals) {
    const place = { label: `${k.name}, ${nameOf.get(k.country) || k.country}`, kind: 'capital', country: k.country, lng: k.lng, lat: k.lat };
    ofCapital.set(k.name, place);
    add(k.name, place, true, true);
    // The label the list offers is not searched by word: that would make every country share
    // the start of its name with its own capital ("Sarajevo, Bosnia and ..."). It is matched
    // whole, or from its own beginning.
    add(place.label, place, false, true);
    listed.push([foldText(place.label), place]);
  }
  for (const [alias, name] of Object.entries(CAPITAL_ALIASES)) if (ofCapital.has(name)) add(alias, ofCapital.get(name), true, false);

  // What the typed text means: { place }, or { count } places it could mean (0 for none).
  // guess: Enter was pressed, so the start of a name is enough when it can only mean one place.
  // Without it only a whole name counts: half-typed text is never guessed at.
  function find(text, guess = false) {
    const raw = String(text ?? '').trim();
    const query = foldText(raw);
    if (!query) return { count: 0 };
    if (whole.has(query)) return { place: whole.get(query) };
    const squeezed = query.replace(/ /g, '');
    const inCapitals = raw === raw.toUpperCase() && raw !== raw.toLowerCase();
    // "UK", "U.S." and "uk" sent with Enter; but not "uk" left behind on the way to Ukraine.
    if (short.has(squeezed) && (guess || inCapitals)) return { place: short.get(squeezed) };
    // A country code counts as a whole name only when typed as one, in capitals: "MUS" is
    // Mauritius, while "mus" is the start of Muscat.
    if (/^[A-Z]{3}$/.test(raw) && codes.has(raw)) return { place: codes.get(raw) };
    // A whole name with its spaces, apostrophe or dots left out: "cote divoire", "ndjamena".
    if (tight.has(squeezed)) return { place: tight.get(squeezed) };
    if (!guess) return { count: 0 };
    const hits = new Map(); // place -> whether its own name matched, not just another name for it
    for (const [name, place, own] of names) if (startsAWord(name, query)) hits.set(place, hits.get(place) || own);
    for (const [label, place] of listed) if (label.startsWith(query)) hits.set(place, true);
    const places = [...hits.keys()];
    if (places.length === 1) return { place: places[0] };
    if (places.length > 1) {
      const country = places.find(p => p.kind === 'country');
      if (country && places.every(p => p.country === country.country)) {
        // A country and its own capitals are one place to go to: the country, when it was the
        // country's own name that matched. When only another name for it did ("Congo Kinshasa",
        // for the start of Kinshasa), the capital is what was being typed.
        if (hits.get(country)) return { place: country };
        const cities = places.filter(p => p.kind === 'capital');
        if (cities.length === 1) return { place: cities[0] };
      }
      return { count: places.length };
    }
    const byCode = codes.get(query.toUpperCase());
    return byCode ? { place: byCode } : { count: 0 };
  }

  // For the country table's filter: does this country answer to the text (already folded)?
  function matchesCountry(country, query) {
    if (!query) return true;
    if (foldText(country.name).includes(query)) return true;
    if ((aliases.get(country.code) || []).some(a => startsAWord(a, query))) return true;
    return query.length === 3 && codes.get(query.toUpperCase())?.country === country.code;
  }

  const labels = [...new Set([...whole.values()].map(p => p.label))].sort((a, b) => a.localeCompare(b));
  return { find, matchesCountry, labels };
}
