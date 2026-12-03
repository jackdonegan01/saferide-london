// Finding places in London, on the phone.
//
// data/places.json (tools/build_places.py) lists London's neighbourhoods,
// stations, parks, attractions, schools, cafés, pubs, shops and named
// streets from OpenStreetMap. A search matches every word typed against the
// start of a word in a place's name (or where it is), so "kings x" or "st
// john" work, and abbreviations match their long forms both ways. Results
// are ranked by how well they match, how notable the place is, and how near
// it is to the middle of the map. Postcodes are looked up with postcodes.io.

import { proj } from './router.js';

// Words that are often abbreviated: each matches the others in its row.
const SAME = [
  ['street', 'st'], ['saint', 'st'], ['road', 'rd'], ['avenue', 'ave', 'av'], ['lane', 'ln'],
  ['square', 'sq'], ['place', 'pl'], ['gardens', 'gdns'], ['terrace', 'ter', 'terr'],
  ['crescent', 'cres'], ['court', 'ct'], ['close', 'cl'], ['drive', 'dr'], ['grove', 'gr'],
  ['station', 'stn'], ['mount', 'mt'], ['park', 'pk'], ['and', '&'], ['great', 'gt'], ['cross', 'x'],
];
const ALSO = new Map();
for (const row of SAME) for (const w of row) ALSO.set(w, [...(ALSO.get(w) ?? []), ...row.filter((v) => v !== w)]);

/** Lower case, no accents or apostrophes, words separated by single spaces. */
export function normalise(text) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

let loading = null;

/** The place list, downloaded and set up the first time it's asked for. */
export function loadPlaces() {
  loading ??= fetch('data/places.json')
    .then((r) => { if (!r.ok) throw new Error(`places ${r.status}`); return r.json(); })
    .then((data) => new Places(data))
    .catch((err) => { loading = null; throw err; });
  return loading;
}

export class Places {
  constructor(data) {
    const s = data.scale, [lon0, lat0] = data.origin, n = data.names.length;
    this.names = data.names;
    this.kindNames = data.kinds;
    this.words = data.words;
    this.where = data.where;
    this.lon = new Float64Array(n); this.lat = new Float64Array(n);
    this.x = new Float64Array(n); this.y = new Float64Array(n);
    this.kind = new Uint8Array(n); this.rank = new Uint8Array(n);
    let x = 0, y = 0;
    for (let i = 0; i < n; i++) {
      x += data.xy[2 * i]; y += data.xy[2 * i + 1];
      this.lon[i] = lon0 + x / s; this.lat[i] = lat0 + y / s;
      [this.x[i], this.y[i]] = proj(this.lon[i], this.lat[i]);
      this.kind[i] = data.kind[i] >> 3; this.rank[i] = data.kind[i] & 7;
    }
    // Each name as " word word … " with the other forms of abbreviated words
    // added, so a word or the start of one can be found with includes().
    this.text = data.names.map((name) => {
      const words = normalise(name).split(' ');
      return ` ${[...words, ...words.flatMap((w) => ALSO.get(w) ?? [])].join(' ')} `;
    });
    this.wordText = data.words.map((w) => ` ${normalise(w)} `);
  }

  /** The `where` word indexes of place i. */
  whereOf(i) {
    const w = this.where[i];
    return Array.isArray(w) ? w : w ? [w] : [];
  }

  result(i) {
    return {
      lonlat: [this.lon[i], this.lat[i]],
      main: this.names[i],
      sub: this.whereOf(i).map((w) => this.words[w]).join(', '),
      kind: this.kindNames[this.kind[i]],
    };
  }

  /** Up to `limit` places matching `query`, best first; `near` is [lon, lat]. */
  search(query, near, limit = 6) {
    const q = normalise(query);
    const tokens = q.split(' ').filter(Boolean);
    if (!tokens.length) return [];
    const [nx, ny] = proj(...near);
    // Which "where" words each typed word could be (a neighbourhood, a street, a postcode district).
    const inWords = tokens.map((t) => new Set(this.wordText.flatMap((w, k) => (w.includes(' ' + t) ? [k] : []))));
    const best = [];
    for (let i = 0; i < this.text.length; i++) {
      const text = this.text[i];
      let score = 0, inName = 0;
      for (let k = 0; k < tokens.length; k++) {
        const t = tokens[k];
        if (text.includes(' ' + t + ' ')) { score += 3; inName++; }
        else if (text.includes(' ' + t)) { score += 2; inName++; }
        else if (inWords[k].size && this.whereOf(i).some((w) => inWords[k].has(w))) score += 1;
        else { score = -1; break; }
      }
      if (score < 0 || !inName) continue;
      const name = normalise(this.names[i]);
      if (name === q) score += 5;
      else if (name.startsWith(q)) score += 3;
      score -= 0.15 * Math.max(0, name.split(' ').length - inName); // words that weren't typed
      score += 0.8 * this.rank[i];
      score -= Math.min(6, Math.hypot(this.x[i] - nx, this.y[i] - ny) / 4000); // a point per 4 km
      if (best.length < limit * 4 || score > best[best.length - 1].score) {
        best.push({ i, score });
        best.sort((a, b) => b.score - a.score);
        if (best.length > limit * 4) best.pop();
      }
    }
    // The same place often appears twice (a street and its square, say).
    const seen = new Set();
    return best.map(({ i }) => this.result(i))
      .filter((r) => !seen.has(r.main + '|' + r.sub) && seen.add(r.main + '|' + r.sub))
      .slice(0, limit);
  }

  /** The nearest place within `metres` that isn't a street (or is one of `kinds`), or null. */
  nearest([lon, lat], metres, kinds = null) {
    const [px, py] = proj(lon, lat);
    let best = null, bd = metres;
    for (let i = 0; i < this.x.length; i++) {
      const kind = this.kindNames[this.kind[i]];
      if (kinds ? !kinds.includes(kind) : kind === 'road') continue;
      const d = Math.hypot(this.x[i] - px, this.y[i] - py);
      if (d < bd) { bd = d; best = i; }
    }
    return best === null ? null : this.result(best);
  }
}

const POSTCODE = /^([a-z]{1,2}\d[a-z\d]?)\s*(\d[a-z]{2})$/i;
const OUTCODE = /^[a-z]{1,2}\d[a-z\d]?$/i;

/** A postcode ("SW9 8HE") or postcode district ("SW9") as a search result, or null if it isn't one. */
export async function findPostcode(query) {
  const q = query.trim();
  if (POSTCODE.test(q)) {
    const res = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(q.replace(/\s+/g, ''))}`);
    if (!res.ok) return null;
    const r = (await res.json()).result;
    return r && { lonlat: [r.longitude, r.latitude], main: r.postcode, sub: [r.admin_ward, r.admin_district].filter(Boolean).join(', '), kind: 'pin' };
  }
  if (OUTCODE.test(q)) {
    const res = await fetch(`https://api.postcodes.io/outcodes/${encodeURIComponent(q)}`);
    if (!res.ok) return null;
    const r = (await res.json()).result;
    return r && { lonlat: [r.longitude, r.latitude], main: r.outcode, sub: (r.admin_district ?? []).slice(0, 2).join(', '), kind: 'area' };
  }
  return null;
}
