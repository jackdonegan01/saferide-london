#!/usr/bin/env python3
"""Build the app's data files from the SafeCycleLDN Google My Maps layer.

Downloads the map's KML export, adds the quiet streets that fill its gaps
(quiet_routes.py), and writes:
  data/network.json  routing graph over the safe-route lines, plus "road
                     connector" edges that bridge gaps between them
  data/display.json  every line (incl. planned / under construction) for drawing
  data/ltn.json      Low Traffic Neighbourhood polygons

Usage:  python3 tools/build_data.py [path/to/map.kml [path/to/quiet.kml]]
With no arguments both KMLs are downloaded fresh from Google.
"""
import heapq
import json
import math
import os
import re
import sys
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict

import quiet_routes
import street_links

MAP_ID = "1XlpvN9R-Wg7qZHyezO8y-eVlftr4e0WX"
KML_URL = f"https://www.google.com/maps/d/kml?mid={MAP_ID}&forcekml=1"
NS = {"k": "http://www.opengis.net/kml/2.2"}
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data")

ROUTABLE = {"protected", "popup", "lane", "shared", "park", "quiet"}

# Graph tuning, all in metres.
SNAP_VERTEX = 10       # merge vertices of different lines closer than this
SNAP_STREET = 1        # quiet streets drawn on the street map's own lines share their junctions
                       # exactly, so they only merge points this close: small junctions keep their shape
SNAP_T_JUNCTION = 20   # join a dangling line end onto a nearby line
MAX_SEGMENT = 60       # densify so connectors can attach mid-line
CONN_DEAD_END = 800    # dead ends look this far, riding the streets, for a road hop to another line
CONN_SAMPLE = 800      # every SAMPLE_EVERY metres along a line, look this far
SAMPLE_EVERY = 200
CROW_DEAD_END = 350    # points that aren't on a street look this far as the crow flies
CROW_SAMPLE = 150
CONN_ISLAND = 1500     # isolated pieces of network get one hop this long (as the crow flies)

# Local equirectangular projection centred on London; plenty accurate at city scale.
LAT0, LON0 = 51.5, -0.1
KX = 111320 * math.cos(math.radians(LAT0))
KY = 110540


def proj(lon, lat):
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


def unproj(x, y):
    return (x / KX + LON0, y / KY + LAT0)


def category(folder, color, width):
    if folder.startswith("Under construction"):
        return "construction"
    if folder.startswith("Approved"):
        return "planned"
    color = color.upper()
    if color in ("F9A825", "FBC02D"):
        return "shared"
    if color == "097138":
        return "park"
    if color == "817717":
        return "construction"
    if color == "CE93D8":
        return "planned"
    thin = width < 2000  # map key: thick = protected, thin = unprotected
    if color == "0288D1":
        return "lane" if thin else "popup"
    return "lane" if thin else "protected"


def clean_text(s):
    s = re.sub(r"<br\s*/?>", " · ", s or "")
    s = re.sub(r"<[^>]+>", "", s)
    s = re.sub(r"https?://\S+", "", s)
    s = re.sub(r"\s+", " ", s).strip(" ·")
    return s[:160]


def parse_coords(text):
    pts = []
    for tok in text.split():
        parts = tok.split(",")
        pts.append((float(parts[0]), float(parts[1])))
    return pts


def rdp(pts, eps):
    """Douglas-Peucker on projected (x, y) points."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = pts[a]
        bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-9
        best, bi = -1, -1
        for i in range(a + 1, b):
            px, py = pts[i]
            d = abs(dy * (px - ax) - dx * (py - ay)) / L
            if d > best:
                best, bi = d, i
        if best > eps:
            keep[bi] = True
            stack.append((a, bi))
            stack.append((bi, b))
    return [p for p, k in zip(pts, keep) if k]


def load_kml(path):
    if path:
        with open(path, "rb") as f:
            return f.read()
    print("Downloading KML…", file=sys.stderr)
    with urllib.request.urlopen(KML_URL, timeout=60) as r:
        return r.read()


def parse(kml_bytes):
    doc = ET.fromstring(kml_bytes).find("k:Document", NS)
    lines, ltns = [], []
    for folder in doc.findall("k:Folder", NS):
        fname = folder.findtext("k:name", default="", namespaces=NS)
        for pm in folder.findall(".//k:Placemark", NS):
            name = (pm.findtext("k:name", default="", namespaces=NS) or "").strip()
            desc = clean_text(pm.findtext("k:description", default="", namespaces=NS))
            style = pm.findtext("k:styleUrl", default="", namespaces=NS)
            m = re.match(r"#line-(\w{6})-(\d+)", style)
            for ls in pm.iter(f"{{{NS['k']}}}LineString"):
                if not m:
                    continue
                cat = category(fname, m.group(1), int(m.group(2)))
                pts = parse_coords(ls.findtext("k:coordinates", namespaces=NS))
                if len(pts) >= 2:
                    lines.append({"cat": cat, "name": name, "desc": desc, "lonlat": pts})
            for poly in pm.iter(f"{{{NS['k']}}}Polygon"):
                if "LTN" not in fname:
                    continue
                ring = poly.find(".//k:outerBoundaryIs//k:coordinates", NS)
                if ring is not None:
                    ltns.append({"name": name, "lonlat": parse_coords(ring.text)})
    return lines, ltns


def r5(v):
    return round(v, 5)


def write_display(lines, ltns):
    feats = []
    for ln in lines:
        xy = rdp([proj(*p) for p in ln["lonlat"]], 1.5)
        coords = [[r5(c) for c in unproj(*p)] for p in xy]
        props = {"c": ln["cat"]}
        if ln["name"]:
            props["n"] = ln["name"]
        if ln["desc"]:
            props["d"] = ln["desc"]
        feats.append({"type": "Feature", "properties": props,
                      "geometry": {"type": "LineString", "coordinates": coords}})
    dump("display.json", {"type": "FeatureCollection", "features": feats})

    feats = []
    for z in ltns:
        ring = [proj(*p) for p in z["lonlat"]]
        mid = len(ring) // 2  # simplify in halves: a closed ring has no chord
        xy = rdp(ring[:mid + 1], 3)[:-1] + rdp(ring[mid:], 3)
        coords = [[r5(c) for c in unproj(*p)] for p in xy]
        if len(coords) >= 4:
            feats.append({"type": "Feature", "properties": {"n": z["name"]},
                          "geometry": {"type": "Polygon", "coordinates": [coords]}})
    dump("ltn.json", {"type": "FeatureCollection", "features": feats})


def dump(fname, obj):
    os.makedirs(OUT_DIR, exist_ok=True)
    path = os.path.join(OUT_DIR, fname)
    with open(path, "w") as f:
        json.dump(obj, f, separators=(",", ":"))
    print(f"wrote {fname}: {os.path.getsize(path) / 1e6:.2f} MB", file=sys.stderr)


class Grid:
    def __init__(self, cell):
        self.cell = cell
        self.d = defaultdict(list)

    def key(self, x, y):
        return (int(math.floor(x / self.cell)), int(math.floor(y / self.cell)))

    def add(self, x, y, item):
        self.d[self.key(x, y)].append(item)

    def near(self, x, y, r):
        cx0, cy0 = self.key(x - r, y - r)
        cx1, cy1 = self.key(x + r, y + r)
        for cx in range(cx0, cx1 + 1):
            for cy in range(cy0, cy1 + 1):
                yield from self.d.get((cx, cy), ())


def build_network(lines, links=(), streets=None):
    """`links`: pairs of lon/lat points that should have a road hop between them.
    `streets`: the street map (quiet_routes.Streets), for finding and measuring road hops."""
    routable = [ln for ln in lines if ln["cat"] in ROUTABLE]
    names = sorted({ln["name"] for ln in routable})
    name_idx = {n: i for i, n in enumerate(names)}

    verts = []  # vertex id -> (x, y)
    vgrid = Grid(SNAP_VERTEX)

    def vertex(x, y, snap):
        if snap:
            best, bd = None, snap
            for v in vgrid.near(x, y, snap):
                d = math.hypot(verts[v][0] - x, verts[v][1] - y)
                if d < bd:
                    best, bd = v, d
            if best is not None:
                return best
        verts.append((x, y))
        vgrid.add(x, y, len(verts) - 1)
        return len(verts) - 1

    # 1. Vertex snapping: nearby points on different lines become one vertex.
    paths = []
    for ln in routable:
        xy = rdp([proj(*p) for p in ln["lonlat"]], 1.5)
        path = []
        for x, y in xy:
            v = vertex(x, y, SNAP_STREET if ln.get("exact") else SNAP_VERTEX)
            if not path or path[-1] != v:
                path.append(v)
        if len(path) >= 2:
            paths.append(path)
        else:
            paths.append(None)

    def seg_index():
        g = Grid(50)
        for li, path in enumerate(paths):
            if not path:
                continue
            for si in range(len(path) - 1):
                (ax, ay), (bx, by) = verts[path[si]], verts[path[si + 1]]
                for cx in range(*_span(ax, bx, 50)):
                    for cy in range(*_span(ay, by, 50)):
                        g.d[(cx, cy)].append((li, si))
        return g

    inserts = defaultdict(list)  # (line, seg) -> [(t, vid)]

    # 2. Segment crossings become shared vertices.
    sg = seg_index()
    seen = set()
    for cell_items in sg.d.values():
        n = len(cell_items)
        for i in range(n):
            l1, s1 = cell_items[i]
            for j in range(i + 1, n):
                l2, s2 = cell_items[j]
                if l1 == l2 and abs(s1 - s2) <= 1:
                    continue
                key = (l1, s1, l2, s2)
                if key in seen:
                    continue
                seen.add(key)
                p1, p2 = verts[paths[l1][s1]], verts[paths[l1][s1 + 1]]
                p3, p4 = verts[paths[l2][s2]], verts[paths[l2][s2 + 1]]
                hit = seg_intersect(p1, p2, p3, p4)
                if hit:
                    t, u, x, y = hit
                    if 0.001 < t < 0.999 and 0.001 < u < 0.999:
                        v = vertex(x, y, 0)
                        inserts[(l1, s1)].append((t, v))
                        inserts[(l2, s2)].append((u, v))

    # 3. T-junctions: a dangling end within SNAP_T_JUNCTION of another line joins it.
    head, tail = {}, {}
    use = defaultdict(int)
    for path in paths:
        if path:
            for v in set(path):
                use[v] += 1
    for li, path in enumerate(paths):
        if not path:
            continue
        for end in (0, -1):
            v = path[end]
            if use[v] > 1:
                continue
            x, y = verts[v]
            best = None
            for l2, s2 in sg.near(x, y, SNAP_T_JUNCTION):
                if l2 == li and (s2 >= len(path) - 2 if end == -1 else s2 <= 1):
                    continue
                a, b = verts[paths[l2][s2]], verts[paths[l2][s2 + 1]]
                t, d, px, py = point_seg(x, y, a, b)
                if d < SNAP_T_JUNCTION and (best is None or d < best[0]):
                    best = (d, l2, s2, t, px, py)
            if best:
                d, l2, s2, t, px, py = best
                if t <= 0.001:
                    nv = paths[l2][s2]
                elif t >= 0.999:
                    nv = paths[l2][s2 + 1]
                else:
                    nv = vertex(px, py, 0)
                    inserts[(l2, s2)].append((t, nv))
                if nv != v:
                    # Applied in step 4 so segment indices stay valid meanwhile.
                    (head if end == 0 else tail)[li] = nv

    # 4. Apply insertions and densify long segments.
    edges = []  # (a, b, line)
    line_meta = []
    for li, path in enumerate(paths):
        if not path:
            continue
        lm = len(line_meta)
        ln = routable[li]
        # A third value of 1: one-way, ridden in the order the line is drawn.
        line_meta.append([ln["cat"], name_idx[ln["name"]]] + ([1] if ln.get("oneway") else []))
        full = [head[li]] if li in head else []
        for si in range(len(path) - 1):
            full.append(path[si])
            for _, v in sorted(inserts.get((li, si), ())):
                full.append(v)
        full.append(path[-1])
        if li in tail:
            full.append(tail[li])
        prev = full[0]
        for v in full[1:]:
            if v == prev:
                continue
            (ax, ay), (bx, by) = verts[prev], verts[v]
            L = math.hypot(bx - ax, by - ay)
            k = int(L // MAX_SEGMENT)
            last = prev
            for i in range(1, k + 1):
                f = i / (k + 1)
                mid = vertex(ax + (bx - ax) * f, ay + (by - ay) * f, 0)
                edges.append((last, mid, lm))
                last = mid
            edges.append((last, v, lm))
            prev = v

    # Dedupe undirected edges (overlapping lines drawn per direction).
    uniq = {}
    for a, b, lm in edges:
        k = (a, b) if a < b else (b, a)
        if k not in uniq:
            uniq[k] = (a, b, lm)  # one-way edges keep their direction
    edges = list(uniq.values())

    # Compact vertex ids to those actually used.
    used = sorted({v for a, b, _ in edges for v in (a, b)})
    remap = {v: i for i, v in enumerate(used)}
    nodes = [verts[v] for v in used]
    edges = [(remap[a], remap[b], lm) for a, b, lm in edges]

    ngrid = Grid(20)
    for i, (x, y) in enumerate(nodes):
        ngrid.add(x, y, i)

    def node_at(lonlat):
        x, y = proj(*lonlat)
        near = [(math.hypot(nodes[i][0] - x, nodes[i][1] - y), i) for i in ngrid.near(x, y, 30)]
        return min(near)[1] if near else None

    extra = []
    for p, q in links:
        a, b = node_at(p), node_at(q)
        if a is not None and b is not None and a != b:
            extra.append((min(a, b), max(a, b)))
    connectors = build_connectors(nodes, edges, extra, streets)

    flat_nodes = []
    for x, y in nodes:
        lon, lat = unproj(x, y)
        flat_nodes += [round(lon * 1e5), round(lat * 1e5)]
    flat_edges = [v for e in edges for v in e]
    flat_conn = [v for a, b, _, _ in connectors for v in (a, b)]
    dump("network.json", {
        "scale": 1e5,
        "nodes": flat_nodes,
        "edges": flat_edges,
        "lines": line_meta,
        "names": names,
        "connectors": flat_conn,
        # Each road hop's length riding the streets (0: not known), and how
        # busy those streets are (average streets.json cost per metre × 100).
        "connLen": [round(m) for _, _, m, _ in connectors],
        "connBusy": [round(b * 100) for _, _, _, b in connectors],
    })
    print(f"graph: {len(nodes)} nodes, {len(edges)} edges, "
          f"{len(connectors)} connectors", file=sys.stderr)


def _span(a, b, cell):
    lo, hi = min(a, b), max(a, b)
    return int(math.floor(lo / cell)), int(math.floor(hi / cell)) + 1


def seg_intersect(p1, p2, p3, p4):
    x1, y1 = p1
    x2, y2 = p2
    x3, y3 = p3
    x4, y4 = p4
    den = (x2 - x1) * (y4 - y3) - (y2 - y1) * (x4 - x3)
    if abs(den) < 1e-9:
        return None
    t = ((x3 - x1) * (y4 - y3) - (y3 - y1) * (x4 - x3)) / den
    u = ((x3 - x1) * (y2 - y1) - (y3 - y1) * (x2 - x1)) / den
    return t, u, x1 + t * (x2 - x1), y1 + t * (y2 - y1)


def point_seg(x, y, a, b):
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0 if L2 == 0 else max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / L2))
    px, py = ax + t * dx, ay + t * dy
    return t, math.hypot(x - px, y - py), px, py


def build_connectors(nodes, edges, extra=(), streets=None):
    """Road hops between lines that don't touch on the network, as
    (a, b, metres, busyness); metres is 0 where it isn't known.

    A connector a-b is added only when the network itself doesn't already link
    a and b by a reasonably short path (`extra` ones always are). With the
    street map, they're found by riding out along the streets (street_links.py),
    so they never jump a river or a railway; points that aren't on a street look
    as the crow flies. The app fetches real on-road geometry for any connector
    a route uses.
    """
    links = street_links.StreetLinks(streets, nodes) if streets else None
    found = {}  # (a, b) -> (metres, busyness) where riding the streets found it
    adj = defaultdict(list)
    line_of = {}
    for a, b, lm in edges:
        L = math.dist(nodes[a], nodes[b])
        adj[a].append((b, L))
        adj[b].append((a, L))
        line_of.setdefault(a, lm)
        line_of.setdefault(b, lm)

    grid = Grid(100)
    for i, (x, y) in enumerate(nodes):
        grid.add(x, y, i)

    def net_dist(src, limit):
        dist = {src: 0.0}
        pq = [(0.0, src)]
        while pq:
            d, u = heapq.heappop(pq)
            if d > dist.get(u, 1e18) or d > limit:
                continue
            for v, w in adj[u]:
                nd = d + w
                if nd < dist.get(v, 1e18) and nd <= limit:
                    dist[v] = nd
                    heapq.heappush(pq, (nd, v))
        return dist

    out = set(extra)

    def connect(src, radius, crow, max_links):
        x, y = nodes[src]
        if not (links and links.attached(src)):
            radius = crow
        reach = net_dist(src, radius * 3 + 100)
        best_per_line = {}
        if links and links.attached(src):
            near = links.reach(src, radius).items()
        else:
            near = [(v, (math.dist(nodes[src], nodes[v]), None)) for v in grid.near(x, y, radius)]
        for v, (d, busy) in near:
            if v == src or d < 1 or d > radius or v not in line_of:
                continue
            nd = reach.get(v)
            if nd is not None and nd < d * 2 + 60:
                continue  # already well linked
            lm = line_of[v]
            if lm not in best_per_line or d < best_per_line[lm][0]:
                best_per_line[lm] = (d, v, busy)
        for d, v, busy in sorted(best_per_line.values())[:max_links]:
            k = (src, v) if src < v else (v, src)
            out.add(k)
            if busy is not None:
                found[k] = (d, busy)

    dead_ends = [n for n, nb in adj.items() if len({v for v, _ in nb}) == 1]
    for n in dead_ends:
        connect(n, CONN_DEAD_END, CROW_DEAD_END, 4)

    # Periodic samples along lines link up roughly parallel routes.
    visited = set()
    for start in adj:
        if start in visited:
            continue
        # BFS over the component, sampling a node every SAMPLE_EVERY metres.
        stack = [(start, 0.0)]
        visited.add(start)
        while stack:
            u, acc = stack.pop()
            if acc >= SAMPLE_EVERY:
                connect(u, CONN_SAMPLE, CROW_SAMPLE, 2)
                acc = 0.0
            for v, w in adj[u]:
                if v not in visited:
                    visited.add(v)
                    stack.append((v, acc + w))

    # Islands left over get one longer hop to their nearest neighbour.
    parent = list(range(len(nodes)))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for a, b, _ in edges:
        parent[find(a)] = find(b)
    for a, b in out:
        parent[find(a)] = find(b)
    members = defaultdict(list)
    for i in range(len(nodes)):
        members[find(i)].append(i)
    biggest = max(members, key=lambda r: len(members[r]))
    for root, ms in members.items():
        if root == biggest:
            continue
        best = None
        for u in ms[::3]:
            x, y = nodes[u]
            for v in grid.near(x, y, CONN_ISLAND):
                if find(v) == find(u):
                    continue
                d = math.dist(nodes[u], nodes[v])
                if d <= CONN_ISLAND and (best is None or d < best[0]):
                    best = (d, u, v)
        if best:
            _, u, v = best
            out.add((u, v) if u < v else (v, u))
            parent[find(u)] = find(v)

    result = []
    for a, b in sorted(out):
        m = found.get((a, b))
        if m is None and links and links.attached(a) and links.attached(b):
            limit = min(3000, math.dist(nodes[a], nodes[b]) * 3 + 300)
            m = links.measure(a, b, limit) or links.measure(b, a, limit)  # either way: one-way streets
            if m is None:
                continue  # the streets don't go there (a river, a railway): not a hop at all
        result.append((a, b, *(m or (0, 1.0))))
    return result


def main():
    kml = load_kml(sys.argv[1] if len(sys.argv) > 1 else None)
    lines, ltns = parse(kml)
    print(f"parsed {len(lines)} lines, {len(ltns)} LTN polygons", file=sys.stderr)
    mapped = [ln["lonlat"] for ln in lines if ln["cat"] in ROUTABLE]
    streets = quiet_routes.Streets()
    quiet, links = quiet_routes.quiet_lines(quiet_routes.load_kml(sys.argv[2] if len(sys.argv) > 2 else None), mapped, streets)
    print(f"added {len(quiet)} quiet streets, {len(links)} road links between them", file=sys.stderr)
    lines += quiet
    write_display(lines, ltns)
    build_network(lines, links, streets)


if __name__ == "__main__":
    main()
