#!/usr/bin/env python3
"""Build data/streets.json from OpenStreetMap: London's streets and paths
that can be ridden on a bike, for planning the on-road parts of a route on
the phone (where the SafeCycleLDN map has no line).

Downloads Geofabrik's Greater London extract and writes a compact graph:
junctions, the streets between them (with their shape, name and how much a
cyclist would rather avoid them), and which way each can be ridden.

Usage:  python3 tools/build_streets.py [path/to/greater-london.osm.pbf]
Needs pyosmium:  pip install osmium
"""
import json
import math
import os
import sys
import tempfile
import time
import urllib.request
from collections import defaultdict
from datetime import date

import osmium

PBF_URL = "https://download.geofabrik.de/europe/united-kingdom/england/greater-london-latest.osm.pbf"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "streets.json")

# Coordinates are stored as whole numbers of 1/100,000 of a degree (about a
# metre) from this origin.
LAT0, LON0 = 51.5, -0.1
SCALE = 100000
KX = 111320 * math.cos(math.radians(LAT0))
KY = 110540
SIMPLIFY = 1.5  # metres: shape points closer than this to the line are dropped

# How much a cyclist would rather not ride each kind of way, as a multiple of
# its length (1 = a cycle track). The app scales these down for the Balanced
# and Quickest modes.
ROAD_COST = {
    "living_street": 1.05, "residential": 1.15, "unclassified": 1.15, "road": 1.2,
    "service": 1.3, "tertiary": 1.5, "tertiary_link": 1.5,
    "secondary": 2.0, "secondary_link": 2.0, "primary": 2.6, "primary_link": 2.6,
    "trunk": 3.4, "trunk_link": 3.4,
}
PATH_COST = {"cycleway": 1.0, "path": 1.3, "track": 1.4, "bridleway": 1.5}
ALLOWED = {"yes", "designated", "permissive", "destination"}
CLOSED = {"no", "private", "customers", "delivery", "agricultural", "forestry", "military"}
SKIP_SERVICE = {"parking_aisle", "driveway", "drive-through", "emergency_access"}
UNPAVED = {"gravel", "fine_gravel", "dirt", "earth", "ground", "grass", "mud", "sand", "pebblestone", "woodchips"}


def cost(t):
    """Cost multiple for riding this way, or None if a bike can't use it."""
    hw = t.get("highway")
    bike = t.get("bicycle")
    if bike in ("no", "private") or t.get("area") == "yes":
        return None
    if t.get("access") in CLOSED and bike not in ALLOWED:
        return None
    if hw == "service" and t.get("service") in SKIP_SERVICE:
        return None
    if hw in ("footway", "pedestrian"):
        # In England you may only cycle on a footway where it's allowed.
        if bike == "designated":
            c = 1.0
        elif bike in ALLOWED:
            c = 1.3
        elif bike == "dismount":
            c = 4.0
        else:
            return None
    elif hw == "path":
        c = 1.0 if bike == "designated" else 1.3
    elif hw in PATH_COST:
        c = PATH_COST[hw]
    elif hw in ROAD_COST:
        c = ROAD_COST[hw]
        lanes = " ".join(t.get(k, "") for k in ("cycleway", "cycleway:both", "cycleway:left", "cycleway:right"))
        if "track" in lanes:
            c = min(c, 1.15)
        elif "lane" in lanes:
            c = 1 + (c - 1) * 0.6
        elif "share_busway" in lanes or "shared_lane" in lanes:
            c = 1 + (c - 1) * 0.8
    else:
        return None
    if bike == "dismount":
        c = max(c, 4.0)
    if bike == "use_sidepath":
        c *= 1.5
    if t.get("surface") in UNPAVED:
        c *= 1.3
    return c


def oneway(t):
    """1: only forwards, -1: only backwards, 0: both ways (for a bike)."""
    if t.get("oneway:bicycle") == "no":
        return 0
    for k in ("cycleway", "cycleway:left", "cycleway:right", "cycleway:both"):
        if t.get(k, "").startswith("opposite") or t.get(k + ":oneway") in ("no", "-1"):
            return 0
    ow = t.get("oneway:bicycle") or t.get("oneway")
    if ow in ("yes", "1", "true"):
        return 1
    if ow == "-1":
        return -1
    if t.get("junction") in ("roundabout", "circular") and ow != "no":
        return 1
    return 0


def read_ways(path):
    ways = []
    fp = (osmium.FileProcessor(path)
          .with_locations()
          .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
          .with_filter(osmium.filter.KeyFilter("highway")))
    for w in fp:
        t = {tag.k: tag.v for tag in w.tags}
        c = cost(t)
        if c is None:
            continue
        refs, pts = [], []
        for n in w.nodes:
            if not n.location.valid():
                continue
            refs.append(n.ref)
            pts.append((n.location.lon, n.location.lat))
        if len(refs) < 2:
            continue
        ways.append({
            "refs": refs, "pts": pts, "cost": c, "dir": oneway(t),
            "ring": t.get("junction") in ("roundabout", "circular"),
            "name": t.get("name") or t.get("ref") or "",
        })
    return ways


def proj(p):
    return ((p[0] - LON0) * KX, (p[1] - LAT0) * KY)


def simplify(pts):
    """Douglas-Peucker in metres; keeps both ends."""
    if len(pts) < 3:
        return pts
    xy = [proj(p) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-9
        best, far = -1, 0.0
        for i in range(a + 1, b):
            d = abs(dy * (xy[i][0] - ax) - dx * (xy[i][1] - ay)) / L
            if d > far:
                best, far = i, d
        if far > SIMPLIFY:
            keep[best] = True
            stack += [(a, best), (best, b)]
    return [p for p, k in zip(pts, keep) if k]


def morton(x, y):
    z = 0
    for i in range(22):
        z |= ((x >> i) & 1) << (2 * i) | ((y >> i) & 1) << (2 * i + 1)
    return z


def split(ways):
    """Each way cut at its junctions (nodes it shares with another way, and
    its ends), as edges {a, b, pts, cost, both, ring, name}, all rideable a to b."""
    uses = defaultdict(int)
    for w in ways:
        for i, r in enumerate(w["refs"]):
            uses[r] += 2 if i in (0, len(w["refs"]) - 1) else 1
    edges = []
    for w in ways:
        refs, pts = w["refs"], w["pts"]
        start = 0
        for i in range(1, len(refs)):
            if uses[refs[i]] > 1 or i == len(refs) - 1:
                a, b, shape = refs[start], refs[i], pts[start:i + 1]
                if a != b:
                    if w["dir"] == -1:
                        a, b, shape = b, a, shape[::-1]
                    edges.append({"a": a, "b": b, "pts": shape, "cost": w["cost"], "both": w["dir"] == 0,
                                  "ring": w["ring"], "name": w["name"]})
                start = i
    return edges


def reachable_core(edges):
    """The edges of the biggest area where every junction can be ridden to
    from every other (one-way streets included). Bits cut off from it, like a
    courtyard you could only leave the wrong way down a one-way street, can't
    be routed to or from, so they're left out."""
    out, back = defaultdict(list), defaultdict(list)
    for e in edges:
        out[e["a"]].append(e["b"]); back[e["b"]].append(e["a"])
        if e["both"]:
            out[e["b"]].append(e["a"]); back[e["a"]].append(e["b"])
    nodes = list(set(out) | set(back))
    # Kosaraju: finishing order on the graph, then components on the reverse.
    seen, order = set(), []
    for n0 in nodes:
        if n0 in seen:
            continue
        seen.add(n0)
        stack = [(n0, iter(out[n0]))]
        while stack:
            n, it = stack[-1]
            for m in it:
                if m not in seen:
                    seen.add(m)
                    stack.append((m, iter(out[m])))
                    break
            else:
                stack.pop()
                order.append(n)
    comp, sizes = {}, []
    for n0 in reversed(order):
        if n0 in comp:
            continue
        c = len(sizes)
        comp[n0], stack, size = c, [n0], 0
        while stack:
            n = stack.pop()
            size += 1
            for m in back[n]:
                if m not in comp:
                    comp[m] = c
                    stack.append(m)
        sizes.append(size)
    core = max(range(len(sizes)), key=sizes.__getitem__)
    return [e for e in edges if comp[e["a"]] == core and comp[e["b"]] == core]


def join_chains(edges):
    """Where a junction only links two edges of the same street (same name,
    cost and one-way rule), make them one edge."""
    inc = defaultdict(list)
    for i, e in enumerate(edges):
        inc[e["a"]].append(i); inc[e["b"]].append(i)
    alive = [True] * len(edges)
    for n in list(inc):
        if len(inc[n]) != 2:
            continue
        i, j = inc[n]
        e1, e2 = edges[i], edges[j]
        if i == j or (e1["cost"], e1["name"], e1["ring"], e1["both"]) != (e2["cost"], e2["name"], e2["ring"], e2["both"]):
            continue
        # Line them up as u -> n -> v, as one-way streets must run.
        if e1["b"] != n:
            e1, e2, i, j = e2, e1, j, i
        if e1["b"] != n or e2["a"] != n:
            if not e1["both"]:
                continue
            e1 = dict(e1, a=e1["b"], b=e1["a"], pts=e1["pts"][::-1]) if e1["b"] != n else e1
            e2 = dict(e2, a=e2["b"], b=e2["a"], pts=e2["pts"][::-1]) if e2["a"] != n else e2
        u, v = e1["a"], e2["b"]
        if u == v or u == n or v == n:
            continue
        edges.append(dict(e1, b=v, pts=e1["pts"] + e2["pts"][1:]))
        alive.append(True)
        k = len(edges) - 1
        alive[i] = alive[j] = False
        inc[u] = [k if x in (i, j) else x for x in inc[u]]
        inc[v] = [k if x in (i, j) else x for x in inc[v]]
        inc[n] = []
    return [e for e, ok in zip(edges, alive) if ok]


def build(path):
    edges = join_chains(reachable_core(split(read_ways(path))))
    coord = {}
    for e in edges:
        coord[e["a"]], coord[e["b"]] = e["pts"][0], e["pts"][-1]

    # Number junctions along a Z-order curve, so neighbours get nearby numbers.
    q = {r: (round((p[0] - LON0) * SCALE), round((p[1] - LAT0) * SCALE)) for r, p in coord.items()}
    mx = min(x for x, _ in q.values())
    my = min(y for _, y in q.values())
    order = sorted(q, key=lambda r: morton(q[r][0] - mx, q[r][1] - my))
    index = {r: i for i, r in enumerate(order)}

    nodes, px, py = [], 0, 0
    for r in order:
        x, y = q[r]
        nodes += [x - px, y - py]
        px, py = x, y

    names, name_ix = [""], {"": 0}
    recs = []
    for e in edges:
        if e["name"] not in name_ix:
            name_ix[e["name"]] = len(names)
            names.append(e["name"])
        flags = (3 if e["both"] else 1) | (4 if e["ring"] else 0)
        recs.append((index[e["a"]], index[e["b"]], round(e["cost"] * 10), name_ix[e["name"]], flags, simplify(e["pts"])))
    recs.sort(key=lambda e: (e[0], e[1]))

    edges, geom, pa = [], [], 0
    for a, b, c, n, f, pts in recs:
        inner = pts[1:-1]
        edges += [a - pa, b - a, c, n, f, len(inner)]
        pa = a
        x, y = q[order[a]]
        for lon, lat in inner:
            nx, ny = round((lon - LON0) * SCALE), round((lat - LAT0) * SCALE)
            geom += [nx - x, ny - y]
            x, y = nx, ny

    return {
        "built": date.today().isoformat(), "origin": [LON0, LAT0], "scale": SCALE,
        "nodes": nodes, "edges": edges, "geom": geom, "names": names,
    }


def london_extract():
    """The Greater London extract: the file named on the command line, or a
    download (reused for a day, so tools/build_places.py can share it)."""
    if len(sys.argv) > 1:
        return sys.argv[1]
    path = os.path.join(tempfile.gettempdir(), "greater-london-latest.osm.pbf")
    if not os.path.exists(path) or time.time() - os.path.getmtime(path) > 86400:
        print("Downloading", PBF_URL)
        urllib.request.urlretrieve(PBF_URL, path)
    return path


def main():
    data = build(london_extract())
    with open(OUT, "w") as f:
        json.dump(data, f, separators=(",", ":"), ensure_ascii=False)
    print(f"{len(data['nodes']) // 2} junctions, {len(data['edges']) // 6} streets, "
          f"{len(data['geom']) // 2} shape points, {os.path.getsize(OUT) / 1e6:.1f} MB -> {OUT}")


if __name__ == "__main__":
    main()
