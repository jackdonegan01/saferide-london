// Routing over the SafeCycleLDN network.
//
// The graph is the map's safe-route lines, the quiet streets that fill its
// gaps (one-way ones only the way they can be ridden), plus "connector" hops: short
// on-road links between lines that don't touch. Dijkstra runs here in the
// browser; connectors are costed by their length riding the streets (measured
// when the data is built) and how busy those streets are, the legs to/from
// the start and end by straight-line distance, both times a road penalty.
// Their real on-road geometry is planned afterwards (directions.js).

const LAT0 = 51.5, LON0 = -0.1;
const KX = 111320 * Math.cos(LAT0 * Math.PI / 180);
const KY = 110540;

export const proj = (lon, lat) => [(lon - LON0) * KX, (lat - LAT0) * KY];

// Relative cost per metre of each kind of infrastructure.
const CAT_COST = { protected: 1, popup: 1.05, park: 1.05, shared: 1.2, quiet: 1.25, lane: 1.35 };

// The source map has no "canal" category, but towpath routes are named after
// their canal. Roads and bridges that merely carry a canal's name don't count.
const CANAL = /canal|towpath|navigation|paddington (arm|basin)|limehouse (cut|basin)|river lea\b/i;
const NOT_CANAL = /canal (road|bridge)/i;
export const CANAL_AVOID = 25;
export const isCanalName = (name) => CANAL.test(name) && !NOT_CANAL.test(name);

// streetCare: how much the on-road parts avoid busy roads (streets.js), 0–1.
export const MODES = {
  safest:   { roadPenalty: 4, streetCare: 1 },
  balanced: { roadPenalty: 2.2, streetCare: 0.6 },
  quickest: { roadPenalty: 1.3, streetCare: 0.25 },
};

const ROAD_DETOUR = 1.3;   // streets are rarely straight lines
const ROAD_FIXED = 40;     // every on-road hop costs a junction or crossing
// A connector's streets cost this much per metre on average (data/streets.json:
// 1 a cycle track, 1.15 a residential street, 2.6 a main road); the busier, the
// more it costs, as much more as the mode's streetCare says.
const QUIET_STREETS = 1.15;
const ACCESS_RADIUS = 1500;
const GRID = 250;
const EDGE_GRID = 100;

export class SafeRouter {
  constructor(data) {
    const s = data.scale;
    const n = data.nodes.length / 2;
    this.n = n;
    this.lon = new Float64Array(n);
    this.lat = new Float64Array(n);
    this.x = new Float64Array(n);
    this.y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.lon[i] = data.nodes[2 * i] / s;
      this.lat[i] = data.nodes[2 * i + 1] / s;
      [this.x[i], this.y[i]] = proj(this.lon[i], this.lat[i]);
    }
    this.lines = data.lines.map(([cat, i, oneway]) => {
      const name = data.names[i];
      return { cat, name, canal: isCanalName(name), oneway: !!oneway };
    });

    // Adjacency as flat arrays: kind 0 = network edge (ref = line), 1 = connector (ref = connector id).
    const adj = Array.from({ length: n }, () => []);
    const E = data.edges;
    for (let i = 0; i < E.length; i += 3) {
      const a = E[i], b = E[i + 1], line = E[i + 2];
      const len = this.dist(a, b);
      adj[a].push(b, 0, line, len);
      if (!this.lines[line].oneway) adj[b].push(a, 0, line, len);
    }
    const C = data.connectors, CL = data.connLen || [], CB = data.connBusy || [];
    this.connectors = [];
    this.connEst = [];
    this.connBusy = [];
    for (let i = 0; i < C.length; i += 2) {
      const a = C[i], b = C[i + 1], id = this.connectors.length;
      // As the crow flies, in the same terms as a straight-line estimate.
      const len = CL[id] ? CL[id] / ROAD_DETOUR : this.dist(a, b);
      this.connectors.push([a, b]);
      this.connEst.push(len);
      this.connBusy.push(CB[id] ? Math.max(1, CB[id] / 100) / QUIET_STREETS : 1);
      adj[a].push(b, 1, id, len);
      adj[b].push(a, 1, id, len);
    }
    this.adj = adj;

    this.grid = new Map();
    for (let i = 0; i < n; i++) {
      const k = this.cellKey(this.x[i], this.y[i]);
      if (!this.grid.has(k)) this.grid.set(k, []);
      this.grid.get(k).push(i);
    }

    // Network edges by area, for matching on-road geometry to mapped routes.
    this.edgeGrid = new Map();
    for (let i = 0; i < E.length; i += 3) {
      const a = E[i], b = E[i + 1];
      const [cx0, cx1] = [this.x[a], this.x[b]].map((v) => Math.floor(v / EDGE_GRID)).sort((p, q) => p - q);
      const [cy0, cy1] = [this.y[a], this.y[b]].map((v) => Math.floor(v / EDGE_GRID)).sort((p, q) => p - q);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const k = cx + ',' + cy;
          if (!this.edgeGrid.has(k)) this.edgeGrid.set(k, []);
          this.edgeGrid.get(k).push(a, b, E[i + 2]);
        }
      }
    }
  }

  /**
   * The mapped line that the short segment p→q runs along: within `tol`
   * metres and roughly parallel. Returns a line index, or -1.
   */
  lineAlong(p, q, tol = 15) {
    const [px, py] = proj(...p), [qx, qy] = proj(...q);
    const mx = (px + qx) / 2, my = (py + qy) / 2;
    const ux = qx - px, uy = qy - py, ul = Math.hypot(ux, uy);
    const cx = Math.floor(mx / EDGE_GRID), cy = Math.floor(my / EDGE_GRID);
    let best = -1, bd = tol;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const cell = this.edgeGrid.get((cx + i) + ',' + (cy + j));
        if (!cell) continue;
        for (let k = 0; k < cell.length; k += 3) {
          const a = cell[k], b = cell[k + 1];
          const ax = this.x[a], ay = this.y[a], vx = this.x[b] - ax, vy = this.y[b] - ay;
          const vl2 = vx * vx + vy * vy;
          const t = vl2 ? Math.max(0, Math.min(1, ((mx - ax) * vx + (my - ay) * vy) / vl2)) : 0;
          const d = Math.hypot(mx - ax - t * vx, my - ay - t * vy);
          if (d >= bd) continue;
          // Within ~30° of parallel, so crossing a route doesn't count as riding it.
          if (ul > 1 && vl2 && Math.abs(ux * vy - uy * vx) / (ul * Math.sqrt(vl2)) > 0.5) continue;
          bd = d;
          best = cell[k + 2];
        }
      }
    }
    return best;
  }

  dist(a, b) {
    return Math.hypot(this.x[a] - this.x[b], this.y[a] - this.y[b]);
  }

  cellKey(x, y) {
    return Math.floor(x / GRID) + ',' + Math.floor(y / GRID);
  }

  // Nearest node on each nearby line, closest lines first, and on the
  // nearest few quiet streets as well (a street drawn in pieces counts once).
  // Quiet streets are many and short, so they get places of their own rather
  // than crowding out the mapped routes a little further away.
  accessCandidates(lon, lat, limit = 14, quietLimit = 6) {
    const [x, y] = proj(lon, lat);
    const r = Math.ceil(ACCESS_RADIUS / GRID);
    const cx = Math.floor(x / GRID), cy = Math.floor(y / GRID);
    const perLine = new Map(), perStreet = new Map();
    for (let i = -r; i <= r; i++) {
      for (let j = -r; j <= r; j++) {
        const cell = this.grid.get((cx + i) + ',' + (cy + j));
        if (!cell) continue;
        for (const v of cell) {
          const d = Math.hypot(this.x[v] - x, this.y[v] - y);
          if (d > ACCESS_RADIUS) continue;
          const line = this.lineOf(v);
          const quiet = this.lines[line]?.cat === 'quiet';
          const [group, key] = quiet ? [perStreet, this.lines[line].name || line] : [perLine, line];
          const cur = group.get(key);
          if (!cur || d < cur.d) group.set(key, { v, d });
        }
      }
    }
    const nearest = (group, n) => [...group.values()].sort((a, b) => a.d - b.d).slice(0, n);
    return [...nearest(perLine, limit), ...nearest(perStreet, quietLimit)];
  }

  lineOf(v) {
    const a = this.adj[v];
    for (let i = 0; i < a.length; i += 4) if (a[i + 1] === 0) return a[i + 2];
    return -1;
  }

  roadCost(len, penalty) {
    return (len * ROAD_DETOUR + ROAD_FIXED) * penalty;
  }

  /**
   * @param from,to  [lon, lat]
   * @param opts     { roadPenalty, avoidParks, avoidShared, avoidCanals }
   * @param known    Map of road-leg key -> measured on-road length (from BRouter),
   *                 used instead of the straight-line estimate.
   * @returns array of hops: { kind: 'net', a, b, line } | { kind: 'road', key, from, to, est }
   */
  route(from, to, opts, known = new Map()) {
    const n = this.n, S = n, T = n + 1;
    const P = opts.roadPenalty;
    const catCost = { ...CAT_COST };
    if (opts.avoidParks) catCost.park = 60;
    if (opts.avoidShared) catCost.shared = 3;
    const legLen = (key, est) => (known.has(key) ? known.get(key) / ROAD_DETOUR : est);

    const dist = new Float64Array(n + 2).fill(Infinity);
    const prev = new Int32Array(n + 2).fill(-1);
    const prevKind = new Int8Array(n + 2);
    const prevRef = new Int32Array(n + 2);
    const heap = new Heap();

    const [sx, sy] = proj(...from);
    const [tx, ty] = proj(...to);
    const directLen = Math.hypot(tx - sx, ty - sy);

    const relax = (u, v, cost, kind, ref) => {
      const nd = dist[u] + cost;
      if (nd < dist[v]) {
        dist[v] = nd; prev[v] = u; prevKind[v] = kind; prevRef[v] = ref;
        heap.push(nd, v);
      }
    };

    dist[S] = 0;
    for (const { v, d } of this.accessCandidates(...from)) {
      relax(S, v, this.roadCost(legLen('s' + v, d), P), 2, v);
    }
    relax(S, T, this.roadCost(legLen('direct', directLen), P), 4, 0);

    const exits = new Map();
    for (const { v, d } of this.accessCandidates(...to)) {
      exits.set(v, this.roadCost(legLen('e' + v, d), P));
    }

    heap.push(0, S);
    while (heap.size) {
      const [du, u] = heap.pop();
      if (du > dist[u]) continue;
      if (u === T) break;
      if (u === S) continue;
      const ex = exits.get(u);
      if (ex !== undefined) relax(u, T, ex, 3, u);
      const a = this.adj[u];
      for (let i = 0; i < a.length; i += 4) {
        const v = a[i], kind = a[i + 1], ref = a[i + 2], len = a[i + 3];
        let cost;
        if (kind === 0) {
          const line = this.lines[ref];
          cost = len * catCost[line.cat] * (opts.avoidCanals && line.canal ? CANAL_AVOID : 1);
        } else {
          cost = this.roadCost(legLen('c' + ref, len), P) * this.connBusy[ref] ** (opts.streetCare ?? 1);
        }
        relax(u, v, cost, kind, ref);
      }
    }
    if (dist[T] === Infinity) return null;

    const hops = [];
    const pt = (v) => (v === S ? from : v === T ? to : [this.lon[v], this.lat[v]]);
    for (let v = T; v !== S; v = prev[v]) {
      const u = prev[v], kind = prevKind[v], ref = prevRef[v];
      if (kind === 0) {
        hops.push({ kind: 'net', a: u, b: v, line: ref });
      } else {
        const key = kind === 1 ? 'c' + ref : kind === 2 ? 's' + v : kind === 3 ? 'e' + u : 'direct';
        const est = kind === 1 ? this.connEst[ref]
          : Math.hypot(...sub(proj(...pt(v)), proj(...pt(u))));
        hops.push({ kind: 'road', key, from: pt(u), to: pt(v), est });
      }
    }
    return hops.reverse();
  }
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v;
    const top = [k[0], v[0]];
    const lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}
