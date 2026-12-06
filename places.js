// Finding places in London, on the phone.
//
// data/places.json (tools/build_places.py) lists London's neighbourhoods,
// stations, parks, attractions, schools, cafés, pubs, shops, offices, named
// buildings, streets, rivers and canals from OpenStreetMap. A search matches
// every word typed against the start of a word in a place's name, its other
// names, or where it is, so "kings x" or "st john" work, and abbreviations
// match their long forms both ways. Beyond that:
// - the last words can say where to look: "tesco wembley", "pret near
//   liverpool street" (a neighbourhood, station or big park);
// - a word can be a kind of place: "pub", "cafe soho", "waterloo station";
// - a misspelt word matches the nearest real one: "wembly", "picadilly";
// - "london", "the", "in" and the like can be left in or out.
// Results are ranked by how well they match, how notable the place is, and
// how near it is to the middle of the map (or to the place named).
// Postcodes are looked up with postcodes.io.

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

// Words a search doesn't need: everywhere here is in London, "in" or "near"
// just join the words that matter, and a "bike shop" is a bike place.
// Matched, they still count.
const FILLER = new Set(['london', 'uk', 'in', 'near', 'nr', 'at', 'by', 'the', 'of', 'on', 'shop', 'shops', 'store']);
// Words for a kind of place.
const KIND_WORDS = new Map([
  ['cafe', 'cafe'], ['cafes', 'cafe'], ['coffee', 'cafe'], ['pub', 'drink'], ['pubs', 'drink'], ['bar', 'drink'],
  ['restaurant', 'food'], ['restaurants', 'food'], ['takeaway', 'food'], ['station', 'train'], ['stn', 'train'],
  ['hotel', 'home'], ['hotels', 'home'], ['bike', 'bike'], ['bikes', 'bike'], ['cycle', 'bike'],
]);
// Where the last words of a search can say to look: neighbourhoods,
// stations and big parks, and anything within this far of them.
const NEAR_METRES = 4000;

/** Lower case, no accents or apostrophes, words separated by single spaces. */
export function normalise(text) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/['’`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** A normalised name without a leading "the" or "london": "the o2", "london heathrow airport". */
const bare = (name) => name.replace(/^(the|london) /, '');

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
    // added, so a word or the start of one can be found with includes(). The
    // same for the few places with other names ("Ally Pally"), kept apart.
    const vocab = new Set();
    const asText = (text) => {
      const words = normalise(text).split(' ');
      for (const w of words) vocab.add(w);
      return ` ${[...words, ...words.flatMap((w) => ALSO.get(w) ?? [])].join(' ')} `;
    };
    this.text = data.names.map(asText);
    this.alsoText = new Array(n).fill(null); // place -> its other names, as text
    this.alsoNames = new Map(); // place -> its other names, each normalised
    for (let k = 0; k < (data.also?.length ?? 0); k += 2) {
      const names = data.also[k + 1].split(';');
      this.alsoText[data.also[k]] = asText(names.join(' '));
      this.alsoNames.set(data.also[k], names.map((s) => bare(normalise(s))));
    }
    this.typed = new Map(); // words typed lately, set up for matching
    this.wordText = data.words.map((w) => ` ${normalise(w)} `);
    for (const w of this.wordText) for (const v of w.trim().split(' ')) vocab.add(v);
    this.vocab = [...vocab].sort(); // for spotting misspelt words
    // Places that a search can be "near": neighbourhoods, stations, big parks.
    this.anchors = [];
    for (let i = 0; i < n; i++) {
      const kind = this.kindNames[this.kind[i]], rank = this.rank[i];
      if (kind === 'area' && rank >= 4 || kind === 'train' && rank >= 5 || kind === 'park' && rank >= 3) this.anchors.push(i);
    }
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
    const tokens = normalise(query).split(' ').filter(Boolean);
    if (!tokens.length) return [];
    const words = tokens.map((t, k) => this.wordFor(t, k === tokens.length - 1));
    const best = new Map(); // place -> its best score
    const [nx, ny] = proj(...near);
    this.scan(words, nx, ny, Infinity, 0, best);
    // The last one to three words naming a neighbourhood, station or big
    // park: look for the words before them around there.
    for (let k = 1; k <= 3 && k < tokens.length; k++) {
      let what = words.slice(0, -k);
      while (what.length > 1 && what[what.length - 1].filler) what = what.slice(0, -1); // "in", "near"
      if (what.every((w) => w.filler)) continue;
      const anchor = this.anchor(tokens.slice(-k), nx, ny);
      if (anchor !== null) this.scan(what, this.x[anchor], this.y[anchor], NEAR_METRES, 2, best);
    }
    // The same place often appears twice (a street and its square, say).
    const seen = new Set();
    return [...best].sort((a, b) => b[1] - a[1]).slice(0, limit * 4)
      .map(([i]) => this.result(i))
      .filter((r) => !seen.has(r.main + '|' + r.sub) && seen.add(r.main + '|' + r.sub))
      .slice(0, limit);
  }

  /** A typed word, set up for matching: how to find it at the start of a
   *  word, the places' "where" words it could be, the kind of place it
   *  names, and if no word starts with it, the nearest real words (it's
   *  probably misspelt). Kept for the next search, which is usually the
   *  same words and a letter more. */
  wordFor(t, last) {
    const key = `${t} ${last}`;
    if (!this.typed.has(key)) {
      if (this.typed.size > 200) this.typed.clear();
      const where = new Set();
      for (let k = 0; k < this.wordText.length; k++) if (this.wordText[k].includes(' ' + t)) where.add(k);
      const kind = KIND_WORDS.get(t);
      this.typed.set(key, {
        t, start: ' ' + t, whole: ` ${t} `, where, filler: FILLER.has(t),
        kind: kind ? this.kindNames.indexOf(kind) : -1,
        fixes: (this.hasPrefix(t) ? [] : this.respell(t, last)).map((f) => ' ' + f),
      });
    }
    return this.typed.get(key);
  }

  /** Scores the places matching `words` into `best`: around (x, y) and
   *  within `radius` metres of it, `bonus` points for being there. */
  scan(words, x, y, radius, bonus, best) {
    const near = radius < Infinity, r2 = radius * radius;
    const needed = words.filter((w) => !w.filler).length;
    const typed = bare(words.map((w) => w.t).join(' '));
    for (let i = 0; i < this.text.length; i++) {
      const dx = this.x[i] - x, dy = this.y[i] - y;
      if (near && dx * dx + dy * dy > r2) continue;
      const text = this.text[i], also = this.alsoText[i];
      let score = 0, inName = 0, named = 0, byKind = null;
      for (let k = 0; k < words.length; k++) {
        const w = words[k], before = inName;
        if (text.includes(w.start)) { score += text.includes(w.whole) ? 3 : 2; inName++; }
        else if (also !== null && also.includes(w.start)) { score += also.includes(w.whole) ? 2.5 : 1.5; inName++; }
        else if (w.fixes.length && w.fixes.some((f) => text.includes(f) || (also !== null && also.includes(f)))) { score += 1.5; inName++; }
        else if (w.kind === this.kind[i]) { score += 2.5; (byKind ??= new Set()).add(k); }
        else if (w.where.size && this.whereOf(i).some((v) => w.where.has(v))) score += 1;
        else if (!w.filler) { score = -1; break; }
        if (inName > before && !w.filler) named++;
      }
      if (score < 0 || !(inName || byKind)) continue;
      const d = Math.sqrt(dx * dx + dy * dy);
      // The name typed in full. A kind of place after it is what it is
      // ("waterloo station"); before it, it's what's there ("cafe soho").
      const after = byKind && [...byKind].every((k) => k >= words.length - byKind.size);
      const phrase = after ? bare(words.filter((w, k) => !byKind.has(k)).map((w) => w.t).join(' ')) : typed;
      const name = bare(normalise(this.names[i]));
      const others = this.alsoNames.get(i);
      if (name === phrase || others?.includes(phrase)) score += near ? 2 : 5;
      else if (name.startsWith(phrase) || others?.some((a) => a.startsWith(phrase))) score += near ? 1 : 3;
      if (!near && named === needed) score += 1; // every word is in its name
      score -= 0.15 * Math.max(0, name.split(' ').length - inName); // words that weren't typed
      score += 0.8 * this.rank[i] + bonus;
      // A point a km from the place named, or else one per 4 km from the middle
      // of the map (half that for big places, which people come from afar for).
      score -= near ? d / 1000 : Math.min(6, d / 4000) * (this.rank[i] >= 5 ? 0.5 : 1);
      if (score > (best.get(i) ?? -Infinity)) best.set(i, score);
    }
    // Keep the best few hundred, so later scans stay quick.
    if (best.size > 400) {
      const cut = [...best.values()].sort((a, b) => b - a)[400];
      for (const [i, s] of best) if (s <= cut) best.delete(i);
    }
  }

  /** The neighbourhood, station or big park that `tokens` name, nearest
   *  (x, y) if there are several, or null. The last word can be unfinished. */
  anchor(tokens, x, y) {
    let found = null, top = -Infinity;
    for (const i of this.anchors) {
      const words = normalise(this.names[i]).replace(/^london /, '').split(' ');
      if (words.length !== tokens.length) continue;
      const exact = tokens.every((t, k) => t === words[k] || ALSO.get(words[k])?.includes(t));
      const started = !exact && tokens.at(-1).length >= 3 && words.at(-1).startsWith(tokens.at(-1))
        && tokens.slice(0, -1).every((t, k) => t === words[k] || ALSO.get(words[k])?.includes(t));
      if (!exact && !started) continue;
      const score = (exact ? 10 : 0) + this.rank[i] - Math.hypot(this.x[i] - x, this.y[i] - y) / 10000;
      if (score > top) { top = score; found = i; }
    }
    return found;
  }

  /** Where `t` would go in the sorted word list. */
  vocabAt(t) {
    let lo = 0, hi = this.vocab.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.vocab[mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  /** Whether any word in the list starts with `t`. */
  hasPrefix(t) {
    return this.vocab[this.vocabAt(t)]?.startsWith(t) ?? false;
  }

  /** Real words one typo from `t` (two, for long ones): a letter missing,
   *  extra, wrong or two swapped, though not the first letter. The last word
   *  typed may be unfinished, so it's compared with the starts of words.
   *  Numbers and short words are left as they are. */
  respell(t, last) {
    if (t.length < 4 || /\d/.test(t)) return [];
    const most = t.length >= 8 ? 2 : 1;
    const out = [];
    for (let k = this.vocabAt(t[0]); k < this.vocab.length && this.vocab[k][0] === t[0]; k++) {
      const w = this.vocab[k];
      for (const n of last ? [t.length, t.length + 1, t.length - 1] : [w.length]) {
        if (n > w.length) continue;
        const d = typos(t, w.slice(0, n), most);
        if (d <= most) { out.push([d, w.slice(0, n)]); break; }
      }
    }
    return [...new Set(out.sort((a, b) => a[0] - b[0]).map(([, w]) => w))].slice(0, 8);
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

/** How many typos turn `a` into `b` (a letter missing, extra, wrong, or two
 *  swapped), counting no higher than `most` + 1. */
function typos(a, b, most) {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let before = null, prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2] + 1);
      row.push(v);
      low = Math.min(low, v);
    }
    if (low > most) return most + 1;
    before = prev;
    prev = row;
  }
  return prev[b.length];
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
