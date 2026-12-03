// Riding on London's streets, planned on the phone.
//
// data/streets.json (tools/build_streets.py) holds the streets and paths a
// bike can use, from OpenStreetMap: junctions, the ways between them with
// their shape and name, which way each can be ridden, and how much a cyclist
// would rather avoid it (a busy main road costs more per metre than a quiet
// street or a cycle track). A* finds the cheapest way between two points,
// with a little extra for each turn so it doesn't zig-zag through back
// streets, and the turns along it are worked out from the shape of each junction.

import { proj } from './router.js';

const SNAP = 250;        // metres: furthest a point usually is from a street
const FAR = 1000;        // metres: furthest it can be at all
const CELL = 150;        // metres: grid for finding nearby streets
const LOOK = 12;         // metres back and ahead of a junction for its angle
const TURN_MIN = 30;     // degrees: gentler bends aren't announced
const MERGE = 25;        // metres: turns closer together than this are one
const TURN_COST = 15;    // metres of riding a turn is worth avoiding (three times that for a U-turn)
const FWD = 1, BACK = 2, RING = 4; // edge flags: can ride a→b, b→a; part of a roundabout

let loading = null;

/** The street graph, downloaded and set up the first time it's asked for. */
export function loadStreets() {
  loading ??= fetch('data/streets.json')
    .then((r) => { if (!r.ok) throw new Error(`streets ${r.status}`); return r.json(); })
    .then((data) => new Streets(data))
    .catch((err) => { loading = null; throw err; });
  return loading;
}

export class Streets {
  constructor(data) {
    const s = data.scale, [lon0, lat0] = data.origin;
    const n = data.nodes.length / 2;
    this.lon = new Float64Array(n); this.lat = new Float64Array(n);
    this.x = new Float64Array(n); this.y = new Float64Array(n);
    const qx = new Int32Array(n), qy = new Int32Array(n);
    let x = 0, y = 0;
    for (let i = 0; i < n; i++) {
      x += data.nodes[2 * i]; y += data.nodes[2 * i + 1];
      qx[i] = x; qy[i] = y;
      this.lon[i] = lon0 + x / s; this.lat[i] = lat0 + y / s;
      [this.x[i], this.y[i]] = proj(this.lon[i], this.lat[i]);
    }

    // Edges: ends, cost, name, flags, and their shape points in between.
    const E = data.edges, m = E.length / 6;
    this.a = new Int32Array(m); this.b = new Int32Array(m);
    this.cost = new Float32Array(m); this.name = new Int32Array(m); this.flags = new Uint8Array(m);
    this.g0 = new Int32Array(m + 1); this.len = new Float32Array(m);
    this.names = data.names;
    const G = data.geom;
    this.gx = new Float64Array(G.length / 2); this.gy = new Float64Array(G.length / 2);
    this.glon = new Float64Array(G.length / 2); this.glat = new Float64Array(G.length / 2);
    let a = 0, g = 0;
    for (let e = 0; e < m; e++) {
      a += E[6 * e];
      const b = a + E[6 * e + 1], k = E[6 * e + 5];
      this.a[e] = a; this.b[e] = b;
      this.cost[e] = E[6 * e + 2] / 10; this.name[e] = E[6 * e + 3]; this.flags[e] = E[6 * e + 4];
      this.g0[e] = g;
      let px = qx[a], py = qy[a], len = 0, lx = this.x[a], ly = this.y[a];
      for (let j = 0; j < k; j++, g++) {
        px += G[2 * g]; py += G[2 * g + 1];
        this.glon[g] = lon0 + px / s; this.glat[g] = lat0 + py / s;
        [this.gx[g], this.gy[g]] = proj(this.glon[g], this.glat[g]);
        len += Math.hypot(this.gx[g] - lx, this.gy[g] - ly);
        lx = this.gx[g]; ly = this.gy[g];
      }
      this.len[e] = len + Math.hypot(this.x[b] - lx, this.y[b] - ly);
    }
    this.g0[m] = g;

    // Each junction's edges (any direction), as one flat list.
    const deg = new Int32Array(n + 1);
    for (let e = 0; e < m; e++) { deg[this.a[e] + 1]++; deg[this.b[e] + 1]++; }
    for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
    this.at0 = deg;
    this.at = new Int32Array(2 * m);
    const fill = deg.slice(0, n);
    for (let e = 0; e < m; e++) { this.at[fill[this.a[e]]++] = e; this.at[fill[this.b[e]]++] = e; }

    // Streets by area, for snapping a point to the nearest one. And the
    // direction each half-edge (2e: a to b, 2e+1: b to a) sets off in and
    // arrives in, for pricing turns.
    this.grid = new Map();
    this.startB = new Float32Array(2 * m); this.endB = new Float32Array(2 * m);
    for (let e = 0; e < m; e++) {
      const xs = this.shapeX(e), ys = this.shapeY(e), last = xs.length - 1;
      let k = 1;
      while (k < last && Math.hypot(xs[k] - xs[0], ys[k] - ys[0]) < LOOK) k++;
      this.startB[2 * e] = compass(xs[k] - xs[0], ys[k] - ys[0]);
      this.endB[2 * e + 1] = (this.startB[2 * e] + 180) % 360;
      k = last - 1;
      while (k > 0 && Math.hypot(xs[last] - xs[k], ys[last] - ys[k]) < LOOK) k--;
      this.endB[2 * e] = compass(xs[last] - xs[k], ys[last] - ys[k]);
      this.startB[2 * e + 1] = (this.endB[2 * e] + 180) % 360;
      const seen = new Set();
      for (let i = 1; i < xs.length; i++) {
        const steps = Math.ceil(Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) / (CELL / 2));
        for (let j = i === 1 ? 0 : 1; j <= steps; j++) {
          const f = steps ? j / steps : 0;
          const k = Math.floor((xs[i - 1] + (xs[i] - xs[i - 1]) * f) / CELL) * 100000
            + Math.floor((ys[i - 1] + (ys[i] - ys[i - 1]) * f) / CELL);
          if (seen.has(k)) continue;
          seen.add(k);
          let cell = this.grid.get(k);
          if (!cell) this.grid.set(k, cell = []);
          cell.push(e);
        }
      }
    }
    this.mark = new Uint32Array(2 * m); this.stamp = 0;
    this.gScore = new Float64Array(2 * m); this.via = new Int32Array(2 * m);
  }

  // An edge's shape, a to b (projected metres, or lon/lat).
  shapeX(e) { return [this.x[this.a[e]], ...this.gx.subarray(this.g0[e], this.g0[e + 1]), this.x[this.b[e]]]; }
  shapeY(e) { return [this.y[this.a[e]], ...this.gy.subarray(this.g0[e], this.g0[e + 1]), this.y[this.b[e]]]; }
  shapeLL(e) {
    const out = [[this.lon[this.a[e]], this.lat[this.a[e]]]];
    for (let g = this.g0[e]; g < this.g0[e + 1]; g++) out.push([this.glon[g], this.glat[g]]);
    out.push([this.lon[this.b[e]], this.lat[this.b[e]]]);
    return out;
  }

  /**
   * The nearest point on a street within `radius` metres (and passing
   * `accept`, if given): { e, along (metres from its a end), pt }, or null.
   */
  snap(lon, lat, radius = SNAP, accept = null) {
    const [px, py] = proj(lon, lat);
    const cx = Math.floor(px / CELL), cy = Math.floor(py / CELL), r = Math.ceil(radius / CELL);
    let best = null, bd = radius;
    const tried = new Set();
    for (let i = -r; i <= r; i++) {
      for (let j = -r; j <= r; j++) {
        for (const e of this.grid.get((cx + i) * 100000 + cy + j) ?? []) {
          if (tried.has(e) || (accept && !accept(e))) continue;
          tried.add(e);
          const xs = this.shapeX(e), ys = this.shapeY(e), ll = this.shapeLL(e);
          let along = 0;
          for (let k = 1; k < xs.length; k++) {
            const vx = xs[k] - xs[k - 1], vy = ys[k] - ys[k - 1], l2 = vx * vx + vy * vy, l = Math.sqrt(l2);
            const t = l2 ? Math.max(0, Math.min(1, ((px - xs[k - 1]) * vx + (py - ys[k - 1]) * vy) / l2)) : 0;
            const d = Math.hypot(px - xs[k - 1] - t * vx, py - ys[k - 1] - t * vy);
            if (d < bd) {
              bd = d;
              const [l0, a0] = ll[k - 1], [l1, a1] = ll[k];
              best = { e, along: along + t * l, pt: [l0 + (l1 - l0) * t, a0 + (a1 - a0) * t] };
            }
            along += l;
          }
        }
      }
    }
    return best;
  }

  /** The name of the nearest named street within `metres`, or ''. */
  nameAt(lon, lat, metres = 60) {
    const hit = this.snap(lon, lat, metres, (e) => this.name[e] > 0);
    return hit ? this.names[this.name[hit.e]] : '';
  }

  /**
   * The best way by bike from `from` to `to` ([lon, lat]), or null. `care`
   * (0–1) is how much busy roads are avoided: 1 for Safest, less for quicker modes.
   * Returns { coords, length, hints: [{ d, angle, name, exit? }], names: [{ d, end, name }] }.
   */
  route(from, to, care = 1) {
    // Somewhere away from any street (the middle of a big park) joins the nearest one further off.
    const s = this.snap(...from) ?? this.snap(...from, FAR), t = this.snap(...to) ?? this.snap(...to, FAR);
    if (!s || !t) return null;
    const w = (e) => this.len[e] * (1 + (this.cost[e] - 1) * care);
    const frac = (e) => w(e) / (this.len[e] || 1); // cost per metre
    const [tx, ty] = proj(...t.pt);
    const toGo = (n) => Math.hypot(this.x[n] - tx, this.y[n] - ty);
    const endOf = (h) => (h & 1 ? this.a[h >> 1] : this.b[h >> 1]);

    // The search is over half-edges (a street ridden one way), so each turn
    // can be priced. State is reused between searches: `mark` says which
    // half-edges this one has reached; `via` is the half-edge before, or -1
    // for the start's own street.
    const stamp = ++this.stamp, mark = this.mark, gS = this.gScore, via = this.via;
    const heap = new Heap();
    const reach = (h, g, prev) => {
      if (mark[h] === stamp && gS[h] <= g) return;
      mark[h] = stamp; gS[h] = g; via[h] = prev;
      heap.push(h, g + toGo(endOf(h)));
    };
    const fs = this.flags[s.e], ft = this.flags[t.e];
    if (fs & FWD) reach(2 * s.e, (this.len[s.e] - s.along) * frac(s.e), -1);
    if (fs & BACK) reach(2 * s.e + 1, s.along * frac(s.e), -1);

    let best = Infinity, end = null;
    const finish = (cost, how) => { if (cost < best) { best = cost; end = how; } };
    if (s.e === t.e) {
      if (fs & FWD && t.along >= s.along) finish((t.along - s.along) * frac(s.e), { half: -1 });
      if (fs & BACK && t.along <= s.along) finish((s.along - t.along) * frac(s.e), { half: -1 });
    }
    while (heap.size) {
      const [h, f] = heap.pop();
      if (f >= best) break;
      const g = gS[h], n = endOf(h);
      if (f > g + toGo(n) + 1e-6) continue; // reached more cheaply since
      if (n === this.a[t.e] && ft & FWD) finish(g + this.turn(h, 2 * t.e, n) + t.along * frac(t.e), { half: h, fwd: true });
      if (n === this.b[t.e] && ft & BACK) finish(g + this.turn(h, 2 * t.e + 1, n) + (this.len[t.e] - t.along) * frac(t.e), { half: h, fwd: false });
      const deadEnd = this.at0[n + 1] - this.at0[n] === 1;
      for (let i = this.at0[n]; i < this.at0[n + 1]; i++) {
        const e = this.at[i], fl = this.flags[e];
        if (e === h >> 1 && !deadEnd) continue; // no U-turns, except at a dead end
        if (this.a[e] === n && fl & FWD) reach(2 * e, g + w(e) + this.turn(h, 2 * e, n), h);
        if (this.b[e] === n && fl & BACK) reach(2 * e + 1, g + w(e) + this.turn(h, 2 * e + 1, n), h);
      }
    }
    if (!end) return null;

    // Back from the end to the start: the start's street, then the half-edges ridden in full.
    const halves = [];
    for (let h = end.half; h >= 0; h = via[h]) halves.push(h);
    halves.reverse();
    return this.describe(from, to, s, t, end, halves);
  }

  // The extra cost of turning from half-edge h into h2 at junction n: none
  // where the street just bends or carries on.
  turn(h, h2, n) {
    if (this.at0[n + 1] - this.at0[n] < 3) return 0;
    const a = Math.abs(turnAngle(this.endB[h], this.startB[h2]));
    return a < 35 ? 0 : a < 135 ? TURN_COST : 3 * TURN_COST;
  }

  // Shape points of an edge between two distances along it (either order).
  slice(e, d0, d1) {
    const ll = this.shapeLL(e), xs = this.shapeX(e), ys = this.shapeY(e);
    const lo = Math.min(d0, d1), hi = Math.max(d0, d1);
    const out = [];
    let along = 0;
    const at = (k, d) => {
      const l = Math.hypot(xs[k] - xs[k - 1], ys[k] - ys[k - 1]), t = l ? (d - along) / l : 0;
      return [ll[k - 1][0] + (ll[k][0] - ll[k - 1][0]) * t, ll[k - 1][1] + (ll[k][1] - ll[k - 1][1]) * t];
    };
    for (let k = 1; k < ll.length; k++) {
      const l = Math.hypot(xs[k] - xs[k - 1], ys[k] - ys[k - 1]);
      if (!out.length && along + l >= lo) out.push(at(k, lo));
      if (out.length && along + l < hi) out.push(ll[k]);
      if (along + l >= hi) { out.push(at(k, hi)); break; }
      along += l;
    }
    return d0 <= d1 ? out : out.reverse();
  }

  describe(from, to, s, t, end, halves) {
    // The ride as pieces: { e, pts } each, with the junction each one ends at.
    const pieces = [];
    if (end.half === -1) {
      pieces.push({ e: s.e, pts: this.slice(s.e, s.along, t.along), node: -1 });
    } else {
      const [first, ...rest] = halves;
      pieces.push({ e: s.e, pts: this.slice(s.e, s.along, first & 1 ? 0 : this.len[s.e]), node: first & 1 ? this.a[s.e] : this.b[s.e] });
      for (const h of rest) {
        const e = h >> 1, pts = this.shapeLL(e);
        pieces.push({ e, pts: h & 1 ? pts.reverse() : pts, node: h & 1 ? this.a[e] : this.b[e] });
      }
      pieces.push({ e: t.e, pts: this.slice(t.e, end.fwd ? 0 : this.len[t.e], t.along), node: -1 });
    }

    const coords = [from], cum = [0], junctions = [];
    const add = (p) => {
      const last = coords[coords.length - 1];
      const d = distance(last, p);
      if (d < 0.01) return;
      coords.push(p); cum.push(cum[cum.length - 1] + d);
    };
    const names = [];
    for (const piece of pieces) {
      const d = cum[cum.length - 1];
      for (const p of piece.pts) add(p);
      const name = this.names[this.name[piece.e]];
      const last = names[names.length - 1];
      if (last && last.name === name) last.end = cum[cum.length - 1];
      else names.push({ d, end: cum[cum.length - 1], name });
      if (piece.node >= 0) junctions.push({ node: piece.node, i: coords.length - 1, e: piece.e });
    }
    add(to);
    const length = cum[cum.length - 1];

    // Turns: at real junctions (three or more ways), where the way ahead isn't
    // simply the road bending, and roundabouts as one instruction with the exit.
    const hints = [];
    const bearingAt = (i, dir) => {
      let k = i;
      while (k + dir >= 0 && k + dir < coords.length && Math.abs(cum[k] - cum[i]) < LOOK) k += dir;
      return dir < 0 ? bearing(coords[k], coords[i]) : bearing(coords[i], coords[k]);
    };
    for (let j = 0; j < junctions.length; j++) {
      const { node, i, e: inEdge } = junctions[j];
      const outEdge = j + 1 < junctions.length ? junctions[j + 1].e : t.e;
      const into = bearingAt(i, -1), onward = bearingAt(i, 1);
      const angle = turnAngle(into, onward);
      const inRing = this.flags[inEdge] & RING, outRing = this.flags[outEdge] & RING;
      if (outRing && !inRing) {
        // Onto a roundabout: count the ways off it until the one taken.
        const pieceAfter = (k) => (k + 1 < junctions.length ? junctions[k + 1].e : t.e);
        let exit = 1, k = j + 1;
        while (k < junctions.length && this.flags[pieceAfter(k)] & RING) {
          if (this.exitsAt(junctions[k].node, junctions[k].e)) exit++;
          k++;
        }
        const leaveAt = k < junctions.length ? junctions[k].i : coords.length - 1;
        hints.push({ d: cum[i], angle: turnAngle(into, bearingAt(leaveAt, 1)), exit, name: this.names[this.name[pieceAfter(k)]] });
        continue;
      }
      if (inRing || this.at0[node + 1] - this.at0[node] < 3 || Math.abs(angle) < TURN_MIN) continue;
      const outName = this.names[this.name[outEdge]];
      if (outName && outName === this.names[this.name[inEdge]] && this.straightest(node, inEdge, outEdge, into, angle)) continue;
      hints.push({ d: cum[i], end: cum[i], angle, name: outName, into, onward });
    }
    // Junctions close together (a crossing, a staggered junction, a traffic
    // island) read as one turn: the change of direction across all of them.
    // Not a left-then-right between two named streets, unless it's just a few metres.
    const turns = [];
    for (const h of hints) {
      const last = turns[turns.length - 1];
      const gap = last ? h.d - last.end : Infinity;
      if (last && !last.exit && !h.exit && (gap < 10 || (gap < MERGE && (!last.name || !h.name || last.name === h.name)))) {
        last.angle = turnAngle(last.into, h.onward);
        last.end = h.d;
        last.name = h.name || last.name;
      } else {
        turns.push(h);
      }
    }
    return {
      coords, length, names,
      hints: turns.filter((h) => h.exit || Math.abs(h.angle) >= TURN_MIN).map(({ d, angle, name, exit }) => ({ d, angle, name, exit })),
    };
  }

  // Whether a junction on a roundabout has a way off it you could ride.
  exitsAt(node, ringEdge) {
    for (let i = this.at0[node]; i < this.at0[node + 1]; i++) {
      const e = this.at[i];
      if (e === ringEdge || this.flags[e] & RING) continue;
      if ((this.a[e] === node && this.flags[e] & FWD) || (this.b[e] === node && this.flags[e] & BACK)) return true;
    }
    return false;
  }

  // Whether the way taken is the straightest one out of this junction (so the road just bends).
  straightest(node, inEdge, outEdge, into, angle) {
    for (let i = this.at0[node]; i < this.at0[node + 1]; i++) {
      const e = this.at[i];
      if (e === inEdge || e === outEdge) continue;
      const fromA = this.a[e] === node;
      if (!(fromA ? this.flags[e] & FWD : this.flags[e] & BACK)) continue;
      const ll = this.shapeLL(e);
      if (!fromA) ll.reverse();
      let k = 1;
      while (k < ll.length - 1 && distance(ll[0], ll[k]) < LOOK) k++;
      if (Math.abs(turnAngle(into, bearing(ll[0], ll[k]))) < Math.abs(angle)) return false;
    }
    return true;
  }
}

// A min-heap of (item, priority).
class Heap {
  constructor() { this.items = []; this.keys = []; }
  get size() { return this.items.length; }
  push(item, key) {
    const it = this.items, ks = this.keys;
    let i = it.length;
    it.push(item); ks.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (ks[p] <= key) break;
      it[i] = it[p]; ks[i] = ks[p]; i = p;
    }
    it[i] = item; ks[i] = key;
  }
  pop() {
    const it = this.items, ks = this.keys, top = [it[0], ks[0]];
    const item = it.pop(), key = ks.pop();
    if (it.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= it.length) break;
        if (c + 1 < it.length && ks[c + 1] < ks[c]) c++;
        if (ks[c] >= key) break;
        it[i] = it[c]; ks[i] = ks[c]; i = c;
      }
      it[i] = item; ks[i] = key;
    }
    return top;
  }
}

function distance(p, q) {
  const [px, py] = proj(...p), [qx, qy] = proj(...q);
  return Math.hypot(px - qx, py - qy);
}

function bearing(p, q) {
  const [px, py] = proj(...p), [qx, qy] = proj(...q);
  return compass(qx - px, qy - py);
}

// Compass bearing (0 = north) of a step east `dx`, north `dy`.
const compass = (dx, dy) => (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;

// Signed change of direction, -180 (hard left) to 180 (hard right).
const turnAngle = (from, to) => ((to - from + 540) % 360) - 180;
