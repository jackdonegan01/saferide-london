"""Quiet streets that fill the gaps between SafeCycleLDN's routes.

They come from Jon Stone's London Cycle Routes map, of rides along quiet
back streets (each one filmed for his YouTube channel). Each ride is matched onto the street map
(data/streets.json), so it follows the real streets with their names and
one-way rules. Busy roads are left out, and so is anything SafeCycleLDN
already has. What's left becomes "quiet" lines, one per stretch of street,
and those that stop at a SafeCycleLDN line are joined onto it.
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

MAP_ID = "1h9Hxm57fPvZmcuSXajM_Wu0G0s6f_bs"
KML_URL = f"https://www.google.com/maps/d/kml?mid={MAP_ID}&forcekml=1"
NS = {"k": "http://www.opengis.net/kml/2.2"}
STREETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "streets.json")

# All in metres.
SAMPLE = 10      # rides are looked at every this far
CORRIDOR = 35    # a street further than this from the ride isn't on it
OFF_TRACE = 10   # a street this far from the ride costs twice its length to match
COVERED = 20     # a street within this of a SafeCycleLDN line, and alongside it, is already mapped
JOIN = 40        # a quiet street stopping this close to a SafeCycleLDN line is joined onto it
MIN_PIECE = 15   # shorter leftovers are dropped
BUSY = 1.5       # streets.json cost above this (secondary roads and busier) isn't quiet
LINK_MAX = 600   # a ride's stretch of busy road up to this long links the quiet streets either side

LAT0, LON0 = 51.5, -0.1
KX = 111320 * math.cos(math.radians(LAT0))
KY = 110540
FWD, BACK = 1, 2


def proj(lon, lat):
    return ((lon - LON0) * KX, (lat - LAT0) * KY)


def unproj(x, y):
    return (x / KX + LON0, y / KY + LAT0)


def load_kml(path=None):
    if path:
        with open(path, "rb") as f:
            return f.read()
    print("Downloading the quiet routes KML…", file=sys.stderr)
    with urllib.request.urlopen(KML_URL, timeout=60) as r:
        return r.read()


def rides(kml_bytes):
    """Each ride as a list of projected points, newest folders first."""
    doc = ET.fromstring(kml_bytes).find("k:Document", NS)
    folders = [f for f in doc.findall("k:Folder", NS)
               if re.search(r"routes", f.findtext("k:name", default="", namespaces=NS), re.I)]
    folders.sort(key=lambda f: f.findtext("k:name", default="", namespaces=NS), reverse=True)
    out = []
    for folder in folders:
        for ls in folder.iter(f"{{{NS['k']}}}LineString"):
            pts = [proj(*map(float, t.split(",")[:2])) for t in ls.findtext("k:coordinates", namespaces=NS).split()]
            if len(pts) >= 2:
                out.append(pts)
    return out


class SegIndex:
    """Line segments by area, for 'how far is this point from the nearest one'."""

    def __init__(self, cell=50):
        self.cell = cell
        self.d = defaultdict(list)

    def add(self, a, b, tag=None):
        c = self.cell
        for cx in range(int(math.floor(min(a[0], b[0]) / c)), int(math.floor(max(a[0], b[0]) / c)) + 1):
            for cy in range(int(math.floor(min(a[1], b[1]) / c)), int(math.floor(max(a[1], b[1]) / c)) + 1):
                self.d[(cx, cy)].append((a, b, tag))

    def nearest(self, p, r, along=None):
        """(distance, tag, point) of the nearest segment within r, or None. With
        `along` (a direction), only segments within ~35° of parallel count."""
        c = self.cell
        best = None
        for cx in range(int(math.floor((p[0] - r) / c)), int(math.floor((p[0] + r) / c)) + 1):
            for cy in range(int(math.floor((p[1] - r) / c)), int(math.floor((p[1] + r) / c)) + 1):
                for a, b, tag in self.d.get((cx, cy), ()):
                    vx, vy = b[0] - a[0], b[1] - a[1]
                    L2 = vx * vx + vy * vy
                    if along and L2:
                        ux, uy = along
                        ul = math.hypot(ux, uy)
                        if ul and abs(ux * vy - uy * vx) / (ul * math.sqrt(L2)) > 0.57:
                            continue
                    t = 0 if not L2 else max(0, min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L2))
                    q = (a[0] + t * vx, a[1] + t * vy)
                    d = math.hypot(p[0] - q[0], p[1] - q[1])
                    if d <= r and (best is None or d < best[0]):
                        best = (d, tag, q)
        return best


def densify(pts, step):
    out = [pts[0]]
    for a, b in zip(pts, pts[1:]):
        L = math.dist(a, b)
        n = max(1, int(math.ceil(L / step)))
        out += [(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n) for i in range(1, n + 1)]
    return out


class Streets:
    """data/streets.json, decoded: junctions, and edges with shape, cost, name and one-way flags."""

    def __init__(self, path=STREETS):
        with open(path) as f:
            d = json.load(f)
        s, (lon0, lat0) = d["scale"], d["origin"]
        N, E, G = d["nodes"], d["edges"], d["geom"]
        qx, qy, x, y = [], [], 0, 0
        for i in range(0, len(N), 2):
            x += N[i]
            y += N[i + 1]
            qx.append(x)
            qy.append(y)
        self.xy = [proj(lon0 + qx[i] / s, lat0 + qy[i] / s) for i in range(len(qx))]
        self.names = d["names"]
        self.a, self.b, self.cost, self.name, self.flags, self.shape = [], [], [], [], [], []
        self.grid = defaultdict(list)
        a = g = 0
        for e in range(len(E) // 6):
            a += E[6 * e]
            b = a + E[6 * e + 1]
            px, py = qx[a], qy[a]
            shape = [self.xy[a]]
            for _ in range(E[6 * e + 5]):
                px += G[2 * g]
                py += G[2 * g + 1]
                g += 1
                shape.append(proj(lon0 + px / s, lat0 + py / s))
            shape.append(self.xy[b])
            self.a.append(a)
            self.b.append(b)
            self.cost.append(E[6 * e + 2] / 10)
            self.name.append(E[6 * e + 3])
            self.flags.append(E[6 * e + 4])
            self.shape.append(shape)
            cells = set()
            for p in densify(shape, 50):
                cells.add((int(p[0] // 100), int(p[1] // 100)))
            for c in cells:
                self.grid[c].append(e)

    def near(self, pts):
        """Edges with some part within ~100 m of any of the points."""
        cells = {(int(p[0] // 100) + i, int(p[1] // 100) + j) for p in pts for i in (-1, 0, 1) for j in (-1, 0, 1)}
        return {e for c in cells for e in self.grid.get(c, ())}


def match(ride, st):
    """The streets a ride follows, in order, as (edge, forwards) pairs."""
    trace = densify(ride, SAMPLE)
    tix = SegIndex(40)
    for i, (p, q) in enumerate(zip(trace, trace[1:])):
        tix.add(p, q, i)

    # The corridor: streets near the ride, priced by how far they stray from it.
    adj = defaultdict(list)
    prog, gap = {}, {}  # junction -> how far along the ride it is, and how far off it
    for e in st.near(trace[::5]):
        pts = densify(st.shape[e], 8)
        ds = []
        for p in pts:
            hit = tix.nearest(p, CORRIDOR)
            if not hit:
                break
            ds.append(hit[0])
        else:
            if st.cost[e] > 3.9:  # walk the bike: not something to send people along
                continue
            L = sum(math.dist(p, q) for p, q in zip(pts, pts[1:]))
            mean = sum(ds) / len(ds)
            w = L * (1 + (mean / OFF_TRACE) ** 2) + 1
            if st.flags[e] & FWD:
                adj[st.a[e]].append((st.b[e], e, True, w))
            if st.flags[e] & BACK:
                adj[st.b[e]].append((st.a[e], e, False, w))
            for v in (st.a[e], st.b[e]):
                if v not in prog:
                    hit = tix.nearest(st.xy[v], CORRIDOR)
                    prog[v], gap[v] = hit[1], hit[0]
    if not prog:
        return []

    def dijkstra(src, goal):
        dist, prev = {src: 0.0}, {}
        pq = [(0.0, src)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == goal:
                break
            if d > dist[u]:
                continue
            for v, e, fwd, w in adj[u]:
                nd = d + w
                if nd < dist.get(v, 1e18):
                    dist[v] = nd
                    prev[v] = (u, e, fwd)
                    heapq.heappush(pq, (nd, v))
        return dist, prev

    def walk(prev, v):
        path = []
        while v in prev:
            u, e, fwd = prev[v]
            path.append((e, fwd))
            v = u
        return path[::-1]

    last = len(trace) - 2
    ends = [v for v in prog if gap[v] < 25]
    if not ends:
        return []
    start = min(ends, key=lambda v: (prog[v], gap[v]))
    goal = max(ends, key=lambda v: (prog[v], -gap[v]))
    out = []
    # Where the ride leaves the street map (or rides a way the map says it
    # can't), carry on from the first junction past the gap.
    while True:
        dist, prev = dijkstra(start, goal)
        if goal in dist:
            out += walk(prev, goal)
            break
        far = max(dist, key=lambda v: prog[v])
        out += walk(prev, far)
        after = [v for v in ends if prog[v] > prog[far] + 3]
        if not after:
            break
        start = min(after, key=lambda v: (prog[v], gap[v]))
    return out


def quiet_lines(kml_bytes, mapped, st=None):
    """`mapped`: SafeCycleLDN's routable lines as lists of lon/lat points.
    Returns lines like build_data's ({cat, name, desc, lonlat, oneway}), and
    links: the short stretches of busy road a ride uses between quiet streets,
    as pairs of lon/lat ends, so the network knows the way carries on there."""
    st = st or Streets()
    used, links = {}, set()
    for ride in rides(kml_bytes):
        path = match(ride, st)
        for e, fwd in path:
            used[e] = used.get(e, 0) | (FWD if fwd else BACK)
        i = 0
        while i < len(path):
            if st.cost[path[i][0]] <= BUSY:
                i += 1
                continue
            j = i
            while j + 1 < len(path) and st.cost[path[j + 1][0]] > BUSY:
                j += 1
            if 0 < i and j < len(path) - 1:
                (e1, f1), (e2, f2) = path[i], path[j]
                a = st.a[e1] if f1 else st.b[e1]
                b = st.b[e2] if f2 else st.a[e2]
                length = sum(math.dist(p, q) for e, _ in path[i:j + 1] for p, q in zip(st.shape[e], st.shape[e][1:]))
                if length <= LINK_MAX:
                    links.add((unproj(*st.xy[a]), unproj(*st.xy[b])))
            i = j + 1

    scl = SegIndex(50)
    for line in mapped:
        pts = [proj(*p) for p in line]
        for a, b in zip(pts, pts[1:]):
            scl.add(a, b)

    # Cut each street into the parts SafeCycleLDN doesn't have.
    pieces = []  # {pts, name, oneway, ends: [node or None, node or None]}
    for e in used:
        if st.cost[e] > BUSY:
            continue
        pts = densify(st.shape[e], 5)
        free = []
        for i, p in enumerate(pts):
            q = pts[min(i + 1, len(pts) - 1)] if i < len(pts) - 1 else p
            r = pts[max(i - 1, 0)]
            free.append(scl.nearest(p, COVERED, (q[0] - r[0], q[1] - r[1])) is None)
        i = 0
        while i < len(pts):
            if not free[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(pts) and free[j + 1]:
                j += 1
            seg = pts[i:j + 1]
            ends = [st.a[e] if i == 0 else None, st.b[e] if j == len(pts) - 1 else None]
            if st.flags[e] & 3 == BACK:  # one-way streets run the way they can be ridden
                seg, ends = seg[::-1], ends[::-1]
            if sum(math.dist(p, q) for p, q in zip(seg, seg[1:])) >= MIN_PIECE:
                pieces.append({"pts": seg, "name": st.names[st.name[e]],
                               "oneway": st.flags[e] & 3 != 3, "ends": ends})
            i = j + 1

    lines = []
    for pc in merge(pieces):
        pts = pc["pts"]
        # Ends that stop short of a SafeCycleLDN line reach over to it.
        for k in (0, -1):
            hit = scl.nearest(pts[k], JOIN)
            if hit and hit[0] > 1:
                if k == 0:
                    pts.insert(0, hit[2])
                else:
                    pts.append(hit[2])
        lines.append({"cat": "quiet", "name": pc["name"], "desc": "", "oneway": pc["oneway"],
                      "lonlat": [unproj(*p) for p in pts]})
    return lines, sorted(links)


def merge(pieces):
    """Join pieces of the same street end to end, through the junctions along it,
    if they're one-way the same way (or both two-way). Unnamed ones only join
    where just the two of them meet."""
    at = defaultdict(list)
    for i, pc in enumerate(pieces):
        for k, v in enumerate(pc["ends"]):
            if v is not None:
                at[v].append((i, k))
    done = [False] * len(pieces)
    out = []

    def fits(pc, other):
        return pc["name"] == other["name"] and pc["oneway"] == other["oneway"]

    for i, pc in enumerate(pieces):
        if done[i]:
            continue
        done[i] = True
        pts, name, oneway = list(pc["pts"]), pc["name"], pc["oneway"]
        ends = list(pc["ends"])
        for side in (1, 0):  # grow forwards from the tail, then backwards from the head
            while True:
                v = ends[side]
                if v is None or (not name and len(at[v]) != 2):
                    break
                # One-way pieces only join head to tail, so the direction holds.
                rest = [(j, k) for j, k in at[v] if not done[j] and fits(pc, pieces[j])
                        and not (oneway and k != (0 if side == 1 else 1))]
                if len(rest) != 1:
                    break
                j, k = rest[0]
                other = pieces[j]
                seg = other["pts"] if k == (0 if side == 1 else 1) else other["pts"][::-1]
                far = other["ends"][1 - k]
                done[j] = True
                if side == 1:
                    pts += seg[1:]
                else:
                    pts = seg[:-1] + pts
                ends[side] = far
        out.append({"pts": pts, "name": name, "oneway": oneway})
    return out
