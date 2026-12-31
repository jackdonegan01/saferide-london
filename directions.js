// Turns a router result into a drawable, navigable route: plans the road
// legs on London's streets (on the phone, or with a public routing server if
// that can't), re-plans if a road hop turns out much longer than it looked,
// then builds runs (stretches of one kind of infrastructure) and turn-by-turn steps.

import { isCanalName, CANAL_AVOID } from './router.js';
import { loadStreets } from './streets.js';

// `color` is the one in use; the app picks it from `light`/`dark` by theme,
// or `cbLight`/`cbDark` in colour-blind mode. The colour-blind sets avoid
// red-against-green (based on the Okabe–Ito palette) and were checked for
// deuteranopia, protanopia and tritanopia. Shared paths are amber, for
// caution, but yellow enough to stay well apart from the road red.
export const CAT_INFO = {
  protected: { label: 'Protected cycle track', short: 'Protected', light: '#00D24E', dark: '#00D24E', cbLight: '#0072B2', cbDark: '#4DA3FF', speed: 4.4, safe: true },
  popup:     { label: 'Temporary protected lane', short: 'Pop-up lane', light: '#00D24E', dark: '#00D24E', cbLight: '#0072B2', cbDark: '#4DA3FF', speed: 4.4, safe: true },
  park:      { label: 'Park route · closed at night', short: 'Park', light: '#0097A7', dark: '#4DD0E1', cbLight: '#009E73', cbDark: '#3FD9B0', speed: 3.8, safe: true },
  shared:    { label: 'Shared path · watch for pedestrians', short: 'Shared path', light: '#EE9A00', dark: '#FFB224', cbLight: '#E69F00', cbDark: '#FFB224', speed: 3.3, safe: true },
  canal:     { label: 'Canal towpath · narrow, shared with walkers', short: 'Canal towpath', light: '#1565C0', dark: '#8C9EFF', cbLight: '#D55E00', cbDark: '#D55E00', speed: 3.3, safe: true },
  quiet:     { label: 'Quiet street · little traffic, no cycle lane', short: 'Quiet street', light: '#9C27B0', dark: '#E040FB', cbLight: '#4422CC', cbDark: '#A64DFF', speed: 4.2, safe: false },
  lane:      { label: 'Painted cycle lane', short: 'Painted lane', light: '#1B5E20', dark: '#2E7D32', cbLight: '#56B4E9', cbDark: '#BFE3FF', speed: 4.4, safe: false },
  road:      { label: 'On-road, no cycle route', short: 'Road', light: '#E0525A', dark: '#FF6B6B', cbLight: '#A0287D', cbDark: '#FF4FA3', speed: 4.2, safe: false },
};
for (const info of Object.values(CAT_INFO)) info.color = info.light;

const OSRM = 'https://routing.openstreetmap.de/routed-bike/route/v1/driving';
const BROUTER = 'https://brouter.de/brouter';
const STREETS_WAIT = 6000; // ms to wait for the street map to download before asking a server
const roadCache = new Map();

export function haversine(a, b) {
  const R = 6371008, r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bearing(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r);
  const x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

const MODIFIER_ANGLE = {
  straight: 0, 'slight left': -40, left: -90, 'sharp left': -145,
  'slight right': 40, right: 90, 'sharp right': 145, uturn: 180,
};

// The public routers rate-limit bursts, so keep at most two requests in flight
// and retry once after a pause.
let inFlight = 0;
const waiting = [];
async function politeFetch(url) {
  if (inFlight >= 2) await new Promise((r) => waiting.push(r));
  inFlight++;
  try {
    let res = await fetch(url);
    if (res.status === 429 || res.status === 403) {
      await new Promise((r) => setTimeout(r, 1200));
      res = await fetch(url);
    }
    return res;
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}

async function streetLeg(from, to, care, wait = STREETS_WAIT) {
  const streets = await Promise.race([
    loadStreets(),
    new Promise((_, fail) => setTimeout(fail, wait, new Error('Street map still downloading'))),
  ]);
  const road = streets.route(from, to, care);
  if (!road) throw new Error('No street route');
  road.hints = road.hints.map((h) => ({ ...h, text: h.exit ? `At the roundabout, take exit ${h.exit}` : turnWords(h.angle) }));
  return road;
}

async function osrmLeg(from, to) {
  const res = await politeFetch(`${OSRM}/${from[0]},${from[1]};${to[0]},${to[1]}?overview=full&geometries=geojson&steps=true`);
  if (!res.ok) throw new Error(`OSRM ${res.status}`);
  const route = (await res.json()).routes?.[0];
  if (!route) throw new Error('OSRM: no route');
  const coords = route.geometry.coordinates;
  const lead = haversine(from, coords[0]);
  const hints = [], names = [];
  let d = lead;
  for (const s of route.legs[0].steps) {
    names.push({ d, end: d + s.distance, name: s.name });
    const { type, modifier = 'straight', exit } = s.maneuver;
    const angle = MODIFIER_ANGLE[modifier] ?? 0;
    const skip = type === 'depart' || type === 'arrive' ||
      ((type === 'new name' || type === 'continue') && Math.abs(angle) < 30);
    if (!skip) {
      const text = type === 'roundabout' || type === 'rotary'
        ? `At the roundabout, take exit ${exit ?? 1}`
        : turnWords(angle);
      hints.push({ d, angle, text, name: s.name });
    }
    d += s.distance;
  }
  return { coords: [from, ...coords, to], length: lead + route.distance + haversine(coords[coords.length - 1], to), hints, names };
}

async function brouterLeg(from, to) {
  const res = await politeFetch(`${BROUTER}?lonlats=${from[0]},${from[1]}|${to[0]},${to[1]}` +
    '&profile=safety&alternativeidx=0&format=geojson&timode=3');
  if (!res.ok) throw new Error(`BRouter ${res.status}`);
  const f = (await res.json()).features[0];
  const coords = [from, ...f.geometry.coordinates.map((c) => [c[0], c[1]]), to];
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
  const hints = (f.properties.voicehints || [])
    .filter(([, cmd]) => cmd !== 1)
    .map(([i, cmd, exit, , angle]) => ({
      d: cum[Math.min(i + 1, cum.length - 1)], angle,
      text: cmd === 14 || cmd === 15 ? `At the roundabout, take exit ${exit}` : turnWords(angle),
    }));
  return { coords, length: cum[cum.length - 1], hints };
}

/**
 * On-road geometry between two points: planned on the phone, else OSRM bike,
 * then BRouter, then a straight line. `care` is the mode's streetCare.
 */
const roadKey = (from, to, care) => [...from, ...to].map((v) => v.toFixed(5)).join(',') + ',' + care;

export async function fetchRoad(from, to, care = 1) {
  const key = roadKey(from, to, care);
  if (roadCache.has(key)) return roadCache.get(key);
  const straight = haversine(from, to);
  let result;
  if (straight < 40) {
    result = { coords: [from, to], length: straight, hints: [] };
  } else {
    for (const leg of [streetLeg, osrmLeg, brouterLeg]) {
      try { result = await leg(from, to, care); break; } catch (err) { console.warn(err.message); }
    }
    result ??= { coords: [from, to], length: straight * 1.3, hints: [], approx: true };
  }
  roadCache.set(key, result);
  return result;
}

/** Like fetchRoad, but only if the street map is already on the phone (else null): no servers. */
async function localRoad(from, to, care) {
  const key = roadKey(from, to, care);
  if (roadCache.has(key)) return roadCache.get(key);
  const straight = haversine(from, to);
  let result = straight < 40 ? { coords: [from, to], length: straight, hints: [] } : null;
  try { result ??= await streetLeg(from, to, care, 0); } catch { return null; }
  roadCache.set(key, result);
  return result;
}

function groupLegs(hops) {
  const legs = [];
  for (const h of hops) {
    const last = legs[legs.length - 1];
    if (h.kind === 'net') {
      if (last && last.kind === 'net') last.hops.push(h);
      else legs.push({ kind: 'net', hops: [h] });
    } else if (last && last.kind === 'road') {
      last.to = h.to; last.keys.push(h.key); last.ests.push(h.est); last.est += h.est;
    } else {
      legs.push({ kind: 'road', from: h.from, to: h.to, keys: [h.key], ests: [h.est], est: h.est });
    }
  }
  return legs;
}

/** Towpaths show as their own type, whichever category the map files them under. */
const lineCat = (line) => (line.canal ? 'canal' : line.cat);

/** Metres of a road hop that run along a canal towpath. */
function towpathMetres(router, road) {
  return splitRoad(router, road)
    .filter((p) => p.cat === 'canal')
    .reduce((m, p) => m + p.coords.slice(1).reduce((s, c, i) => s + haversine(p.coords[i], c), 0), 0);
}

/** Plan a route; returns null when no route exists. */
export async function planRoute(router, from, to, opts) {
  const known = new Map();
  // The ways onto the network from the start, and off it to the end, are all
  // measured on the streets first, so a river or a railway between a point and
  // the routes near it is known before planning, not found one try at a time.
  const node = (v) => [router.lon[v], router.lat[v]];
  const measure = async (key, a, b) => {
    const road = await localRoad(a, b, opts.streetCare);
    if (road) known.set(key, road.length * (opts.avoidCanals && towpathMetres(router, road) > 60 ? CANAL_AVOID : 1));
  };
  await Promise.all([
    ...router.accessCandidates(...from).map(({ v }) => measure('s' + v, from, node(v))),
    ...router.accessCandidates(...to).map(({ v }) => measure('e' + v, node(v), to)),
  ]);
  let legs;
  // Near the river, every street on the far bank can look close in turn, so
  // allow plenty of goes; each one takes a few milliseconds.
  for (let iter = 0; iter < 16; iter++) {
    const hops = router.route(from, to, opts, known);
    if (!hops) return null;
    legs = groupLegs(hops);
    const roadLegs = legs.filter((l) => l.kind === 'road');
    await Promise.all(roadLegs.map(async (l) => { l.road = await fetchRoad(l.from, l.to, opts.streetCare); }));
    // Feed what each road hop turned out to be back in, and plan again if
    // that changes things: one much longer than its straight line (a river,
    // a railway), or, with Avoid canals on, one the road router sent along a
    // towpath (it's priced like a towpath on the network).
    let surprised = false;
    for (const l of roadLegs) {
      const towpath = opts.avoidCanals && towpathMetres(router, l.road) > 60;
      l.keys.forEach((k, i) => {
        if (known.has(k)) return;
        // Each hop gets its share of the leg, by how long it looked.
        known.set(k, (l.road.length * (l.est ? l.ests[i] / l.est : 1 / l.keys.length)) * (towpath ? CANAL_AVOID : 1));
        if (towpath || l.road.length > l.est * 1.7 + 80) surprised = true;
      });
    }
    if (!surprised) break;
  }
  return assemble(router, legs);
}

const MATCH_MIN = 40; // metres along a mapped route before a road stretch counts as on it
const GAP_MAX = 25;   // brief misses inside a matched stretch are smoothed over
// Off-road paths the road router names (e.g. "Regent's Canal towpath") but the map doesn't have.
const PATH_NAME = /towpath|canal|navigation|\bpath\b|greenway|\bwalk\b|\btrail\b/i;
const NOT_PATH = /\b(road|street|avenue|lane|bridge|place|row)\b/i;

/**
 * Split on-road geometry into pieces: stretches that actually run along a
 * mapped route (e.g. a canal towpath the road router chose) take that route's
 * category and name, as do stretches on a named off-road path; the rest stays "road".
 * A piece's label is a line index, a path name (string), or -1 for road.
 */
function splitRoad(router, road) {
  const pathAt = (d) => {
    const r = (road.names || []).find((n) => d >= n.d && d < n.end);
    return r && PATH_NAME.test(r.name) && !NOT_PATH.test(r.name) ? r.name : -1;
  };
  const pts = [road.coords[0]], cum = [0];
  for (let i = 1; i < road.coords.length; i++) {
    const a = road.coords[i - 1], b = road.coords[i];
    const len = haversine(a, b), n = Math.max(1, Math.ceil(len / 15));
    for (let k = 1; k <= n; k++) {
      pts.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
      cum.push(cum[cum.length - 1] + len / n);
    }
  }

  let groups = [];
  for (let i = 0; i < pts.length - 1; i++) {
    let line = router.lineAlong(pts[i], pts[i + 1]);
    if (line < 0) line = pathAt((cum[i] + cum[i + 1]) / 2);
    const last = groups[groups.length - 1];
    if (last && last.line === line) last.to = i + 1;
    else groups.push({ line, from: i, to: i + 1 });
  }
  const len = (g) => cum[g.to] - cum[g.from];
  const merge = (gs) => gs.reduce((out, g) => {
    const last = out[out.length - 1];
    if (last && last.line === g.line) last.to = g.to; else out.push({ ...g });
    return out;
  }, []);
  // Matches too short to be "riding along it" become road; then short road
  // gaps between two stretches of the same route are filled in.
  groups = merge(groups.map((g) => (g.line !== -1 && len(g) < MATCH_MIN ? { ...g, line: -1 } : g)));
  groups = merge(groups.map((g, i) => {
    const prev = groups[i - 1], next = groups[i + 1];
    return g.line === -1 && prev && next && prev.line === next.line && len(g) < GAP_MAX ? { ...g, line: prev.line } : g;
  }));

  return groups.map((g) => {
    const start = cum[g.from], end = cum[g.to];
    const line = typeof g.line === 'number' && g.line >= 0 ? router.lines[g.line] : null;
    const path = typeof g.line === 'string' ? g.line : null;
    return {
      cat: line ? lineCat(line) : path ? (isCanalName(path) ? 'canal' : 'shared') : 'road',
      name: line ? line.name : path || '',
      coords: pts.slice(g.from, g.to + 1),
      hints: road.hints.filter((h) => h.d >= start && h.d < end).map((h) => ({ ...h, d: h.d - start })),
      approx: road.approx,
    };
  });
}

function assemble(router, legs) {
  const runs = [];
  const push = (cat, name, coords, extra = {}) => {
    const last = runs[runs.length - 1];
    if (last && last.cat === cat && last.name === name && !extra.hints && !last.hints) {
      last.coords.push(...coords.slice(1));
    } else {
      runs.push({ cat, name, coords: [...coords], ...extra });
    }
  };
  for (const leg of legs) {
    if (leg.kind === 'road') {
      for (const p of splitRoad(router, leg.road)) push(p.cat, p.name, p.coords, { hints: p.hints, approx: p.approx });
      continue;
    }
    for (const h of leg.hops) {
      const line = router.lines[h.line];
      push(lineCat(line), line.name, [[router.lon[h.a], router.lat[h.a]], [router.lon[h.b], router.lat[h.b]]]);
    }
  }

  // One continuous polyline with cumulative distance, for drawing and tracking.
  const coords = [], along = [];
  let total = 0;
  for (const run of runs) {
    run.start = total;
    run.coords.forEach((c, i) => {
      if (coords.length && i === 0) return;
      if (coords.length) total += haversine(coords[coords.length - 1], c);
      coords.push(c); along.push(total);
    });
    run.end = total;
    run.length = run.end - run.start;
  }

  const byCat = {};
  let seconds = 0;
  for (const run of runs) {
    byCat[run.cat] = (byCat[run.cat] || 0) + run.length;
    seconds += run.length / CAT_INFO[run.cat].speed;
  }
  const share = (pred) => (total ? Object.entries(byCat).reduce((s, [c, m]) => s + (pred(c) ? m : 0), 0) / total : 0);

  const route = {
    runs, coords, along, length: total, seconds, byCat,
    safeShare: share((c) => CAT_INFO[c].safe),
    onRouteShare: share((c) => c !== 'road'),
  };
  route.steps = buildSteps(route);
  return route;
}

/** Interpolated point at a distance along the route. */
export function pointAt(route, d) {
  const { coords, along } = route;
  d = Math.max(0, Math.min(route.length, d));
  let lo = 0, hi = along.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (along[mid] <= d) lo = mid; else hi = mid;
  }
  const seg = along[hi] - along[lo];
  const t = seg ? (d - along[lo]) / seg : 0;
  return [coords[lo][0] + (coords[hi][0] - coords[lo][0]) * t, coords[lo][1] + (coords[hi][1] - coords[lo][1]) * t];
}

/** The part of the route between two distances along it, as a coordinate list. */
export function sliceRoute(route, a, b) {
  const out = [pointAt(route, a)];
  route.along.forEach((d, i) => { if (d > a && d < b) out.push(route.coords[i]); });
  out.push(pointAt(route, b));
  return out;
}

/** The run (stretch of one infrastructure type) at a distance along the route. */
export function runAt(route, d) {
  return route.runs.find((r) => d < r.end) || route.runs[route.runs.length - 1];
}

function turnAt(route, d, win = 25) {
  const before = bearing(pointAt(route, d - win), pointAt(route, d));
  const after = bearing(pointAt(route, d), pointAt(route, d + win));
  return ((after - before + 540) % 360) - 180;
}

/**
 * Real turns along a stretch of mapped route, e.g. where a cycleway turns at
 * a junction. Compares the direction over the 20 m before and after each
 * point, so small wiggles in the hand-drawn map lines don't count.
 */
function bendsBetween(route, start, end) {
  const STEP = 5, MIN_ANGLE = 45, EDGE = 25;
  const bends = [];
  let cluster = null;
  for (let d = start + EDGE; d <= end - EDGE; d += STEP) {
    const angle = turnAt(route, d, 20);
    if (Math.abs(angle) >= MIN_ANGLE) {
      // Neighbouring samples see the same corner; keep its sharpest point.
      if (cluster && d - cluster.last <= STEP) {
        cluster.last = d;
        if (Math.abs(angle) > Math.abs(cluster.angle)) Object.assign(cluster, { at: d, angle });
      } else {
        cluster = { at: d, angle, last: d };
        bends.push(cluster);
      }
    }
  }
  return bends;
}

export function turnWords(delta) {
  const a = Math.abs(delta), side = delta < 0 ? 'left' : 'right';
  if (a < 25) return 'Continue';
  if (a < 60) return `Bear ${side}`;
  if (a < 135) return `Turn ${side}`;
  if (a < 170) return `Sharp ${side}`;
  return 'Make a U-turn';
}

// Steps follow named routes rather than every protected/painted switch, so a
// cycleway that alternates between the two reads as one instruction.
function segments(route) {
  const segs = [];
  for (const run of route.runs) {
    const key = run.cat === 'road' ? null : run.name || '~';
    const last = segs[segs.length - 1];
    const bend = last ? Math.abs(turnAt(route, run.start)) : 0;
    if (last && key !== null && last.key === key && bend < 60) {
      last.runs.push(run); last.end = run.end;
    } else {
      segs.push({ key, name: run.name, runs: [run], start: run.start, end: run.end });
    }
  }
  return segs;
}

function makeup(seg) {
  const m = {};
  for (const r of seg.runs) m[r.cat] = (m[r.cat] || 0) + r.length;
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
}

function buildSteps(route) {
  const steps = [];
  const compass = (deg) => ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(deg / 45) % 8];

  segments(route).forEach((seg, k, segs) => {
    const mix = makeup(seg);
    const cat = mix[0][0];
    const road = seg.key === null;
    const firstHint = road && seg.runs[0].hints?.find((h) => h.d < 20 && h.name);
    const where = road
      ? (firstHint ? firstHint.name : 'the road')
      : seg.name || CAT_INFO[cat].short.toLowerCase();
    const sub = road
      ? CAT_INFO.road.label + (seg.runs[0].approx ? ' · route approximate' : '')
      : mix.slice(0, 2).map(([c]) => CAT_INFO[c].short).join(' + ');
    if (k === 0) {
      const head = bearing(pointAt(route, 0), pointAt(route, 30));
      steps.push({ at: 0, angle: 0, cat, text: `Head ${compass(head)} on ${where}`, sub });
    } else {
      const angle = turnAt(route, seg.start);
      const stay = seg.name && seg.name === segs[k - 1].name;
      // Where a road hop meets a route the join is rarely a clean turn.
      const joining = !road && segs[k - 1].key === null && Math.abs(angle) >= 150;
      const text = joining ? `Join ${where}`
        : stay ? `${turnWords(angle)} to stay on ${where}`
        : `${turnWords(angle)} onto ${where}`;
      steps.push({ at: seg.start, angle, cat, text, sub });
    }
    for (const run of seg.runs) {
      for (const h of run.hints || []) {
        const at = run.start + h.d;
        if (h.d < 20 || run.end - at < 20 || h.text === 'Continue') continue;
        steps.push({ at, angle: h.angle, cat: run.cat, text: h.name ? `${h.text} onto ${h.name}` : h.text, sub });
      }
    }
    // Turns along the same mapped route (the road router already gave us
    // the turns on roads), unless one of its own turns is already there.
    if (!road) {
      for (const b of bendsBetween(route, seg.start, seg.end)) {
        if (steps.some((s) => Math.abs(s.at - b.at) < 25)) continue;
        const verb = turnWords(b.angle);
        steps.push({
          at: b.at, angle: b.angle, cat: runAt(route, b.at).cat, sub,
          text: seg.name ? `${verb} to stay on ${seg.name}` : verb,
        });
      }
    }
  });
  steps.sort((a, b) => a.at - b.at);
  // Turns a few metres apart read better as one instruction.
  const merged = [];
  for (const s of steps) {
    const prev = merged[merged.length - 1];
    if (prev && s.at - prev.at < 30 && !prev.then) {
      prev.text += `, then ${s.text.charAt(0).toLowerCase()}${s.text.slice(1)}`;
      prev.then = true;
      prev.thenAngle = s.angle;
    } else {
      merged.push(s);
    }
  }
  merged.push({ at: route.length, angle: 0, cat: 'arrive', text: 'Arrive at your destination', sub: '' });
  for (let i = 0; i < merged.length - 1; i++) merged[i].length = merged[i + 1].at - merged[i].at;
  return merged;
}

export function fmtDist(m) {
  if (m < 950) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(m < 9500 ? 1 : 0)} km`;
}

export function fmtTime(s) {
  const min = Math.max(1, Math.round(s / 60));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}
